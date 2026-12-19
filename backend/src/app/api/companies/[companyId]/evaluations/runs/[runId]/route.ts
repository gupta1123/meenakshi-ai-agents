import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { createMemoryCache } from "@/lib/api/memory-cache";
import { MeenakshiAccessError, requireMeenakshiCompanyAccess } from "@/lib/authorization";
import { isUuid } from "@/lib/security";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { collapseEvaluationRuns } from "@/lib/evaluation/run-batches";

type RouteContext = { params: Promise<{ companyId: string; runId: string }> };
export function OPTIONS(request: Request) { return optionsWithCors(request); }

const terminalStatuses = new Set(["completed", "completed_with_issues", "failed", "cancelled"]);
const completedRunCache = createMemoryCache<Record<string, unknown>>(300_000, 150);

export async function GET(request: Request, context: RouteContext) {
  try {
    const { companyId, runId } = await context.params;
    if (!isUuid(companyId) || !isUuid(runId)) return jsonWithCors(request, { error: "Invalid company or evaluation run id." }, { status: 400 });
    const { company } = await requireMeenakshiCompanyAccess(request, companyId, ["administrator", "finance_approver"]);
    const fresh = new URL(request.url).searchParams.get("fresh") === "1";
    const cacheKey = `${company.id}:${runId}`;
    const cached = !fresh ? completedRunCache.store.get(cacheKey) : undefined;
    if (cached && cached.expiresAt > Date.now()) {
      return jsonWithCors(request, await cached.promise, { headers: { "Cache-Control": "private, max-age=60", "X-Cache": "HIT" } });
    }
    const supabase = createSupabaseAdminClient();
    const [rootRes, snapshotRes, childrenRes] = await Promise.all([
      supabase
        .from("evaluation_runs")
        .select("id, idempotency_key, company_id, scheme_version_id, evaluation_date, period_start, period_end, status, requested_by, source_fingerprint, summary, error_summary, started_at, completed_at, created_at, updated_at, request_context, tally_master_refresh_run_id, tally_voucher_refresh_run_id, attempts, max_attempts")
        .eq("id", runId).eq("company_id", company.id).maybeSingle(),
      supabase
        .from("proposal_evaluations")
        .select("proposal_id, id")
        .eq("evaluation_run_id", runId).eq("company_id", company.id)
        .order("evaluation_number", { ascending: false }).limit(1).maybeSingle(),
      supabase.from("evaluation_runs")
        .select("id, idempotency_key, status, created_at, updated_at, completed_at, started_at, request_context, period_start, period_end, scheme_version_id, error_summary, calculatedDiscountAmount:summary->calculatedDiscountAmount")
        .eq("company_id", company.id).like("idempotency_key", `${runId}:%`),
    ]);
    if (rootRes.error) throw rootRes.error;
    if (!rootRes.data) return jsonWithCors(request, { error: "Evaluation run not found." }, { status: 404 });
    if (snapshotRes.error) throw snapshotRes.error;
    if (childrenRes.error) throw childrenRes.error;
    const data = rootRes.data;
    const snapshot = snapshotRes.data;
    const slimChildren = (childrenRes.data ?? []).map((child) => {
      const { calculatedDiscountAmount, ...rest } = child as typeof child & { calculatedDiscountAmount?: unknown };
      return { ...rest, summary: { calculatedDiscountAmount: calculatedDiscountAmount ?? null } };
    });
    const evaluationRun = slimChildren.length ? collapseEvaluationRuns([data, ...slimChildren])[0] : data;
    const payload = { evaluationRun, proposalId: snapshot?.proposal_id ?? null, proposalEvaluationId: snapshot?.id ?? null };
    const isTerminal = terminalStatuses.has(String(evaluationRun.status ?? ""));
    if (isTerminal) {
      completedRunCache.store.set(cacheKey, { expiresAt: Date.now() + 300_000, promise: Promise.resolve(payload) });
    }
    return jsonWithCors(request, payload, { headers: { "Cache-Control": isTerminal ? "private, max-age=60" : "no-store", "X-Cache": "MISS" } });
  } catch (error) {
    if (error instanceof MeenakshiAccessError) return jsonWithCors(request, { error: error.message }, { status: error.status });
    console.error("Could not read evaluation run:", error);
    return jsonWithCors(request, { error: "Could not read evaluation run." }, { status: 500 });
  }
}
