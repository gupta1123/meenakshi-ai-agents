import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { createMemoryCache } from "@/lib/api/memory-cache";
import { MeenakshiAccessError, requireMeenakshiCompanyAccess } from "@/lib/authorization";
import { isUuid } from "@/lib/security";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { collapseEvaluationRuns } from "@/lib/evaluation/run-batches";
import { loadCompanyGroup, periodBookMatches } from "@/lib/company-group";

type RouteContext = { params: Promise<{ companyId: string }> };
type SchemeType = "cd" | "tod";

function schemeTypeFromRequestContext(value: unknown): SchemeType | null {
  if (!value || typeof value !== "object") return null;
  const schemeType = (value as Record<string, unknown>).schemeType;
  return schemeType === "cd" || schemeType === "tod" ? schemeType : null;
}

export function OPTIONS(request: Request) { return optionsWithCors(request); }

const RUNS_CACHE_TTL_MS = 60_000;
const settledStatuses = new Set(["completed", "completed_with_issues", "failed", "cancelled"]);
const settledChildren = new Map<string, never[]>();
const childColumns = "id, scheme_version_id, period_start, period_end, status, error_summary, created_at, updated_at, completed_at, idempotency_key";
const runsCache = createMemoryCache<unknown>(RUNS_CACHE_TTL_MS, 250);

export async function GET(request: Request, context: RouteContext) {
  try {
    const { companyId } = await context.params;
    if (!isUuid(companyId)) return jsonWithCors(request, { error: "Invalid company id." }, { status: 400 });

    const { company, organization } = await requireMeenakshiCompanyAccess(request, companyId, ["administrator", "finance_approver"]);
    const searchParams = new URL(request.url).searchParams;
    const requestedScheme = searchParams.get("schemeType");
    if (requestedScheme && requestedScheme !== "cd" && requestedScheme !== "tod") {
      return jsonWithCors(request, { error: "schemeType must be cd or tod." }, { status: 400 });
    }

    const requestedLimit = Number(searchParams.get("limit") ?? 100);
    const limit = Number.isFinite(requestedLimit) ? Math.min(500, Math.max(1, Math.floor(requestedLimit))) : 100;
    const compact = searchParams.get("detail") === "compact";
    const fresh = searchParams.get("fresh") === "1";
    const allYears = searchParams.get("allYears") === "1";
    const cacheKey = `${company.id}:${requestedScheme ?? "all"}:${limit}:${compact}:${allYears}`;
    const { value: payload, hit } = await runsCache.getOrLoad(cacheKey, async () => {
    const supabase = createSupabaseAdminClient();
    const loadYear = async (memberId: string) => {
    const columns = "id, scheme_version_id, evaluation_date, period_start, period_end, status, error_summary, request_context, started_at, completed_at, created_at, updated_at, attempts, max_attempts, idempotency_key";
    // A TOD calculation stores one child run per customer (hundreds), keyed
    // "<calculationId>:<uuid>". Limiting raw rows therefore showed only the
    // latest one or two calculations. Load calculations first, then the
    // children of TOD calculations with only the fields the totals need.
    const childKey = "________-____-____-____-____________:________-____-____-____-____________";
    const rootSelect = requestedScheme === "tod"
      ? `${columns}, summaryMessage:summary->>message, summaryOutcome:summary->>outcome, summaryDiscount:summary->calculatedDiscountAmount`
      : `${columns}, summary`;
    let runsQuery = supabase
      .from("evaluation_runs")
      .select(rootSelect)
      .eq("company_id", memberId)
      .not("idempotency_key", "like", childKey)
      .order("created_at", { ascending: false });
    if (requestedScheme) runsQuery = runsQuery.eq("request_context->>schemeType", requestedScheme);
    const { data: rawRootRuns, error } = await runsQuery.limit(limit);
    if (error) throw error;
    type RunRow = Record<string, unknown> & { id: string; scheme_version_id?: string | null; status: string; created_at: string; request_context?: Record<string, unknown> | null; summary?: Record<string, unknown> | null };
    const rootRuns: RunRow[] = ((rawRootRuns ?? []) as unknown as Array<Record<string, unknown>>).map((row) => {
      if (requestedScheme !== "tod") return row as RunRow;
      const { summaryMessage, summaryOutcome, summaryDiscount, ...rest } = row;
      return { ...rest, summary: { message: summaryMessage ?? null, outcome: summaryOutcome ?? null, calculatedDiscountAmount: summaryDiscount ?? null } } as unknown as RunRow;
    });
    const runs: RunRow[] = [...rootRuns];
    const todRoots = rootRuns.filter((run) => schemeTypeFromRequestContext(run.request_context) === "tod");
    // A finished calculation never changes, so its per-customer rows are kept in
    // memory; only unfinished or newly created calculations are read again.
    const loadChildren = async (root: RunRow) => {
      const settled = settledChildren.get(root.id);
      if (settled) return settled;
      const rows: RunRow[] = [];
      for (let from = 0; ; from += 1000) {
        const { data: children, error: childError } = await supabase.from("evaluation_runs")
          .select(`${childColumns}, calculatedDiscountAmount:summary->calculatedDiscountAmount`)
          .eq("company_id", memberId).like("idempotency_key", `${root.id}:%`)
          .order("id").range(from, from + 999);
        if (childError) throw childError;
        for (const child of children ?? []) {
          const { calculatedDiscountAmount, ...rest } = child as typeof child & { calculatedDiscountAmount?: unknown };
          rows.push({ ...rest, summary: { calculatedDiscountAmount } } as unknown as RunRow);
        }
        if ((children ?? []).length < 1000) break;
      }
      if (rows.length && rows.every((row) => settledStatuses.has(row.status))) {
        settledChildren.set(root.id, rows as never[]);
        if (settledChildren.size > 400) settledChildren.delete(settledChildren.keys().next().value as string);
      }
      return rows;
    };
    // Only load per-customer children for active (in-progress) runs and the
    // newest run of each period (history collapses older superseded runs into
    // the period's single row and displays only the latest run's counts).
    const seenPeriods = new Set<string>();
    const todRootsNeedingChildren = todRoots.filter((root) => {
      if (!settledStatuses.has(root.status)) return true;
      const periodKey = root.period_start && root.period_end ? `${root.period_start}:${root.period_end}` : null;
      if (!periodKey) return seenPeriods.size < 4;
      if (seenPeriods.has(periodKey)) return false;
      seenPeriods.add(periodKey);
      return true;
    });
    for (let index = 0; index < todRootsNeedingChildren.length; index += 16) {
      const loaded = await Promise.all(todRootsNeedingChildren.slice(index, index + 16).map(loadChildren));
      for (const rows of loaded) runs.push(...rows);
    }

    const versionIds = requestedScheme
      ? []
      : [...new Set((runs ?? [])
          .filter((run) => !schemeTypeFromRequestContext(run.request_context))
          .map((run) => run.scheme_version_id)
          .filter((id): id is string => Boolean(id)))];
    const { data: versions, error: versionsError } = versionIds.length
      ? await supabase.from("scheme_versions").select("id, scheme_type").eq("company_id", memberId).in("id", versionIds)
      : { data: [], error: null };
    if (versionsError) throw versionsError;

    const schemeByVersion = new Map((versions ?? []).map((version) => [version.id, version.scheme_type as SchemeType]));
    const schemeType = requestedScheme as SchemeType | null;
    const evaluationRuns = collapseEvaluationRuns((runs ?? [])
      .map((run) => {
        const summary = run.summary && typeof run.summary === "object" ? run.summary as Record<string, unknown> : {};
        const liveSummary = compact
          ? Object.fromEntries(["liveOnly", "invoicesChecked", "actionRequired", "reviewRequired", "recoveryAmount", "alreadyRecovered"].filter((key) => key in summary).map((key) => [key, summary[key]]))
          : Object.fromEntries(Object.entries(summary).filter(([key])=>key!=="excludedInvoices"));
        return {
          ...run,
          summary: {
            message: typeof summary.message === "string" ? summary.message : null,
            outcome: typeof summary.outcome === "string" ? summary.outcome : null,
            calculatedDiscountAmount: typeof summary.calculatedDiscountAmount === "string" || typeof summary.calculatedDiscountAmount === "number" ? summary.calculatedDiscountAmount : null,
            ...(run.request_context && (run.request_context as Record<string, unknown>).schemeType === "cd" && summary.liveOnly === true ? liveSummary : {}),
          },
          scheme_type: schemeType ?? schemeTypeFromRequestContext(run.request_context) ?? (run.scheme_version_id ? schemeByVersion.get(run.scheme_version_id) : null),
        };
      })
      .filter((run) => !schemeType || run.scheme_type === schemeType));

      return evaluationRuns;
    };
    // A split Tally company's years are one company on screen: with allYears=1 the runs of every year are listed together.
    const members = allYears ? await loadCompanyGroup(company.id, organization.id) : [];
    const targetIds = members.length > 1 ? members.map((member) => member.id) : [company.id];
    if (requestedScheme === "tod") {
      const rpc = await supabase.rpc("list_tod_run_history", { p_company_ids: targetIds, p_limit: limit });
      if (!rpc.error && Array.isArray(rpc.data)) {
        const memberById = new Map(members.map((member) => [member.id, member]));
        const rpcRows = rpc.data as Array<{
          id: string; company_id: string; scheme_version_id: string | null; evaluation_date: string | null;
          period_start: string | null; period_end: string | null; status: string; error_summary: string | null;
          request_context: Record<string, unknown> | null; started_at: string | null; completed_at: string | null;
          created_at: string; updated_at: string | null; attempts: number | null; max_attempts: number | null;
          idempotency_key: string | null; summary_message: string | null; summary_outcome: string | null;
          summary_discount: string | null; child_total: number; child_completed: number; child_failed: number;
          child_active: number; child_qualified: number; child_projected_discount: number | string;
          child_last_updated: string | null; child_last_completed: string | null;
          child_first_scheme_version_id: string | null; child_first_period_start: string | null;
          child_first_period_end: string | null; child_first_error: string | null;
          child_statuses: string[] | null; child_periods: Array<{ start: string; end: string }> | null;
        }>;
        const evaluationRuns = rpcRows.map((row) => {
          const hasChildren = row.child_total > 0;
          const coordinatorOnly = row.request_context?.batch === true && !row.request_context?.customerId;
          const useChildren = hasChildren && coordinatorOnly;
          const rootDiscount = Number(row.summary_discount ?? 0) || 0;
          const totalJobs = useChildren ? row.child_total : (hasChildren ? row.child_total + 1 : 1);
          const completedJobs = useChildren ? row.child_completed : (row.child_completed + (row.status === "completed" ? 1 : 0));
          const failedJobs = useChildren ? row.child_failed : (row.child_failed + (["failed", "completed_with_issues"].includes(row.status) ? 1 : 0));
          const activeJobs = useChildren ? row.child_active : (row.child_active + (settledStatuses.has(row.status) ? 0 : 1));
          const qualifiedJobs = useChildren ? row.child_qualified : (row.child_qualified + (rootDiscount > 0 ? 1 : 0));
          const projectedDiscountAmount = useChildren ? Number(row.child_projected_discount ?? 0) : (Number(row.child_projected_discount ?? 0) + rootDiscount);
          const statusSet = new Set(useChildren ? (row.child_statuses ?? []) : [...(row.child_statuses ?? []), row.status]);
          let aggStatus = row.status;
          if (statusSet.size > 0) {
            if ([...statusSet].some((st) => !settledStatuses.has(st))) aggStatus = statusSet.has("processing") ? "processing" : statusSet.has("queued") ? "queued" : "processing";
            else if (statusSet.has("cancelled")) aggStatus = "cancelled";
            else if (statusSet.size === 1 && statusSet.has("completed")) aggStatus = "completed";
            else if (statusSet.size === 1 && statusSet.has("failed")) aggStatus = "failed";
            else aggStatus = "completed_with_issues";
          }
          const created = new Date(row.created_at);
          const datePart = Number.isNaN(created.getTime()) ? "UNKNOWN" : `${created.getUTCFullYear()}${String(created.getUTCMonth() + 1).padStart(2, "0")}${String(created.getUTCDate()).padStart(2, "0")}`;
          const timePart = Number.isNaN(created.getTime()) ? "000000" : `${String(created.getUTCHours()).padStart(2, "0")}${String(created.getUTCMinutes()).padStart(2, "0")}${String(created.getUTCSeconds()).padStart(2, "0")}`;
          const periodStart = row.period_start ?? row.child_first_period_start ?? null;
          const periodEnd = row.period_end ?? row.child_first_period_end ?? null;
          const periods = (row.child_periods && row.child_periods.length > 0)
            ? row.child_periods
            : (periodStart && periodEnd ? [{ start: periodStart, end: periodEnd }] : []);
          const member = memberById.get(row.company_id);
          const lastUpdated = [row.updated_at ?? row.created_at, row.child_last_updated].filter(Boolean).sort().at(-1) ?? row.created_at;
          const completedAt = activeJobs ? null : ([row.completed_at, row.child_last_completed].filter(Boolean).sort().at(-1) ?? null);
          return {
            id: row.id,
            scheme_version_id: row.scheme_version_id ?? row.child_first_scheme_version_id ?? null,
            evaluation_date: row.evaluation_date,
            period_start: periodStart,
            period_end: periodEnd,
            status: aggStatus,
            error_summary: row.error_summary ?? row.child_first_error ?? null,
            request_context: row.request_context,
            started_at: row.started_at,
            completed_at: completedAt,
            created_at: row.created_at,
            updated_at: lastUpdated,
            attempts: row.attempts,
            max_attempts: row.max_attempts,
            idempotency_key: row.idempotency_key,
            summary: { message: row.summary_message, outcome: row.summary_outcome, calculatedDiscountAmount: row.summary_discount },
            scheme_type: "tod" as const,
            run_reference: `TOD-${datePart}-${timePart}-${row.id.slice(0, 4).toUpperCase()}`,
            total_jobs: totalJobs,
            completed_jobs: completedJobs,
            failed_jobs: failedJobs,
            active_jobs: activeJobs,
            qualified_jobs: qualifiedJobs,
            not_qualified_jobs: Math.max(0, completedJobs - qualifiedJobs),
            projected_discount_amount: projectedDiscountAmount,
            periods,
            companyId: row.company_id,
            ...(member ? { companyYear: member.booksFrom, periodBookMatches: periodBookMatches(members, member.id, String(periodStart ?? "")) } : {}),
          };
        });
        return { evaluationRuns };
      }
    }
    const evaluationRuns = members.length > 1
      ? (await Promise.all(members.map(async (member) => (await loadYear(member.id)).map((run) => ({ ...run, companyId: member.id, companyYear: member.booksFrom, periodBookMatches: periodBookMatches(members, member.id, String(run.period_start ?? "")) })))))
          .flat().sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))
      : (await loadYear(company.id)).map((run) => ({ ...run, companyId: company.id }));
    return { evaluationRuns };
    }, { fresh });
    return jsonWithCors(request, payload, { headers: { "Cache-Control": fresh ? "no-store" : "private, max-age=30, stale-while-revalidate=60", "X-Cache": hit ? "HIT" : "MISS" } });
  } catch (error) {
    if (error instanceof MeenakshiAccessError) return jsonWithCors(request, { error: error.message }, { status: error.status });
    console.error("Could not list evaluation runs:", error);
    return jsonWithCors(request, { error: "Could not list evaluation runs." }, { status: 500 });
  }
}
