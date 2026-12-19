import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { createMemoryCache } from "@/lib/api/memory-cache";
import { MeenakshiAccessError, requireMeenakshiCompanyAccess } from "@/lib/authorization";
import { isUuid } from "@/lib/security";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { postingProgress } from "@/lib/notes/posting-progress.mjs";
import { currentCdEvidence, keepCdSettlementRow } from "@/lib/evaluation/cd-credit-note-safety";
import { loadCompanyGroup } from "@/lib/company-group";
import { mergeCdSettlements, type CdPart } from "@/lib/cd-group-merge";

type RouteContext = { params: Promise<{ companyId: string }> };
export function OPTIONS(request: Request) { return optionsWithCors(request); }

/**
 * Latest per-MT Cash Discount check (docs/CD_LOGIC.md): every checked invoice
 * with its category, plus the Credit Note status of each invoice.
 */
const SLIM_CD_ROW_SELECT = [
  "invoiceGuid:invoice_guid", "invoiceNumber:invoice_number", "invoiceDate:invoice_date",
  "customerId:customer_id", "customerName:customer_name", "customerGroup:customer_group",
  "segmentLabel:segment_label", "category", "status",
  "billReference:row_data->>billReference",
  "windowWorkingDays:row_data->windowWorkingDays",
  "windowDeadline:row_data->>windowDeadline",
  "windowOpen:row_data->windowOpen",
  "invoiceAmount:row_data->>invoiceAmount",
  "invoiceAmountDue:row_data->>invoiceAmountDue",
  "adjustmentByDeadline:row_data->>adjustmentByDeadline",
  "eligibleTonnes:row_data->>eligibleTonnes",
  "amountPerTonne:row_data->>amountPerTonne",
  "discountAmount:row_data->>discountAmount",
  "discountedTarget:row_data->>discountedTarget",
  "paidByDeadline:row_data->>paidByDeadline",
  "paidToDate:row_data->>paidToDate",
  "alreadyCredited:row_data->>alreadyCredited",
  "creditAmount:row_data->>creditAmount",
  "gstLastDate:row_data->>gstLastDate",
  "paymentCount:row_data->paymentCount",
  "latestPaymentDate:row_data->>latestPaymentDate",
  "reviewMessage:row_data->>reviewMessage",
  "creditNoteReviewRequired:row_data->creditNoteReviewRequired",
  "creditNoteReferences:row_data->creditNoteReferences",
].join(",");

function slimCdRow(row: Record<string, unknown>) {
  const { payments: _payments, productLines: _productLines, ...rest } = row;
  void _payments; void _productLines;
  return rest;
}

const indexedRunsCache = new Map<string, boolean>();
const latestCdRunIdCache = createMemoryCache<string | null>(60_000, 100);
const cdSingleCache = createMemoryCache<Record<string, unknown>>(60_000, 400);
const cdFullCache = createMemoryCache<ReturnType<typeof mergeCdSettlements>>(60_000, 60);

async function getLatestCdRunId(supabase: ReturnType<typeof createSupabaseAdminClient>, companyId: string) {
  const { value } = await latestCdRunIdCache.getOrLoad(companyId, async () => {
    const { data, error } = await supabase.from("evaluation_runs")
      .select("id")
      .eq("company_id", companyId).eq("status", "completed").eq("summary->>cdDiscountBasis", "amount_per_tonne")
      .order("completed_at", { ascending: false }).limit(1);
    if (error) throw error;
    return data?.[0]?.id ?? null;
  });
  return value;
}

async function runHasIndexedCdRows(supabase: ReturnType<typeof createSupabaseAdminClient>, companyId: string, runId: string) {
  const key = `${companyId}:${runId}`;
  const cached = indexedRunsCache.get(key);
  if (cached !== undefined) return cached;
  const { data, error } = await supabase.from("cd_settlement_rows")
    .select("run_id").eq("company_id", companyId).eq("run_id", runId).limit(1);
  if (error) return false;
  const hasRows = Boolean(data?.length);
  if (hasRows) {
    indexedRunsCache.set(key, true);
    if (indexedRunsCache.size > 200) indexedRunsCache.delete(indexedRunsCache.keys().next().value as string);
  }
  return hasRows;
}

/** One year-company's Cash Discount view (its latest saved check, invoices, Credit Notes). */
async function loadCompanyCd(company: { id: string }, invoiceGuid: string | null, slim = false) {
    const supabase = createSupabaseAdminClient();
    // Single-invoice fast path: 1-round-trip RPC first, then indexed cd_settlement_rows fallback.
    if (invoiceGuid) {
      let latestRunId: string | null = null;
      let row: Record<string, unknown> | null = null;
      let creditNote: Record<string, unknown> | null = null;
      const byInvoice = new Map<string, Record<string, { key: string; amount: number }>>();
      const rpc = await supabase.rpc("get_cd_invoice_detail", { p_company_id: company.id, p_invoice_guid: invoiceGuid });
      if (!rpc.error && rpc.data && typeof rpc.data === "object") {
        const d = rpc.data as {
          latestRunId?: string | null;
          rowRunId?: string | null;
          rowData?: Record<string, unknown> | null;
          decisions?: Record<string, { key: string; amount: number }> | null;
          creditNote?: Record<string, unknown> | null;
        };
        latestRunId = d.latestRunId ?? null;
        if (d.decisions) byInvoice.set(invoiceGuid, d.decisions);
        creditNote = d.creditNote ?? null;
        if (d.rowData && (!latestRunId || d.rowRunId === latestRunId)) {
          row = { ...d.rowData };
        }
      } else {
        const [indexedRowResult, runIdFallback, reviewResult, noteResult] = await Promise.all([
          supabase.from("cd_settlement_rows")
            .select("run_id, row_data")
            .eq("company_id", company.id).eq("invoice_guid", invoiceGuid)
            .order("created_at", { ascending: false }).limit(1),
          getLatestCdRunId(supabase, company.id),
          supabase.from("cd_invoice_credit_reviews")
            .select("invoice_guid,decisions").eq("company_id", company.id).eq("invoice_guid", invoiceGuid),
          supabase.from("cash_discount_debit_note_postings")
            .select("id, status, amount, verified_voucher_number, verified_at, failure_reason, created_at")
            .eq("company_id", company.id).eq("note_kind", "credit_note").eq("debit_note_snapshot->sourceInvoice->>guid", invoiceGuid)
            .order("created_at", { ascending: false }).limit(1),
        ]);
        if (reviewResult.error) throw reviewResult.error;
        if (noteResult.error) throw noteResult.error;
        latestRunId = runIdFallback;
        for (const review of reviewResult.data ?? []) byInvoice.set(review.invoice_guid, review.decisions as Record<string, { key: string; amount: number }>);
        const indexed = !indexedRowResult.error ? indexedRowResult.data?.[0] : null;
        if (indexed && (!latestRunId || indexed.run_id === latestRunId) && indexed.row_data && typeof indexed.row_data === "object") {
          row = { ...(indexed.row_data as Record<string, unknown>) };
        }
        creditNote = (noteResult.data?.[0] ?? null) as Record<string, unknown> | null;
        if (creditNote) {
          const { data: latest, error: latestError } = await supabase.from("notification_messages")
            .select("status, sent_at, created_at").eq("company_id", company.id).eq("cash_discount_debit_note_posting_id", String(creditNote.id))
            .order("created_at", { ascending: false }).limit(1);
          if (latestError) throw latestError;
          creditNote.whatsapp = latest?.[0] ? { status: String(latest[0].status), sentAt: latest[0].sent_at ?? null } : null;
        }
      }
      if (!row && latestRunId && !(await runHasIndexedCdRows(supabase, company.id, latestRunId))) {
        const { data: runWithSummary, error: summaryError } = await supabase.from("evaluation_runs")
          .select("id, summary")
          .eq("company_id", company.id).eq("id", latestRunId).maybeSingle();
        if (summaryError) throw summaryError;
        const source = (runWithSummary?.summary ?? {}) as { settlementResults?: Array<Record<string, unknown>>; excludedInvoices?: Array<Record<string, unknown>> };
        const allRows = [...(source.settlementResults ?? []), ...(source.excludedInvoices ?? [])];
        const found = allRows.find((item) => item.invoiceGuid === invoiceGuid) ?? null;
        if (found) row = { ...found };
      }
      const annotateSingle = (item: Record<string, unknown>) => {
        item.reviewRunId = latestRunId;
        item.gstDeadlinePassed = typeof item.gstLastDate === "string" && item.gstLastDate < new Date(Date.now() + 19800000).toISOString().slice(0, 10);
        const refs = Array.isArray(item.creditNoteReferences) ? item.creditNoteReferences.filter((ref) => ref.purpose !== "adjustment" || ref.reviewReason) : [];
        for (const ref of refs) {
          ref.canClassifyPurpose = ref.purpose === "unclear" && ["bill_reference", "invoice_guid"].includes(ref.matchedBy)
            && ref.reviewReason === "Check whether this Credit Note is Cash Discount or another adjustment."
            && Number(ref.amount) > 0 && Number(ref.amount) <= Number(ref.noteAmount)
            && typeof item.windowDeadline === "string" && typeof ref.voucherDate === "string" && Boolean(ref.evidenceKey);
          ref.requiresAdjustmentRecheck = ref.canClassifyPurpose && typeof item.windowDeadline === "string" && ref.voucherDate <= item.windowDeadline;
        }
        const decisions = byInvoice.get(String(item.invoiceGuid ?? ""));
        if (!refs.length || !decisions || Object.keys(decisions).length !== refs.length || !refs.every((ref) => ref.evidenceKey && decisions[ref.tallyGuid]?.key === ref.evidenceKey)) return item;
        const credited = refs.reduce((sum, ref) => sum + Math.round(Number(decisions[ref.tallyGuid].amount) * 100), 0) / 100;
        const eligible = Number(item.creditAmount || 0);
        const remaining = Math.max(0, Math.round((eligible - credited) * 100) / 100);
        const amountsByNote = Object.fromEntries(refs.map((ref) => [ref.tallyGuid, Number(decisions[ref.tallyGuid].amount)]));
        item.reviewedCredit = { credited, eligible, remaining, amountsByNote };
        item.alreadyCredited = credited.toFixed(2);
        item.reviewMessage = credited > eligible ? "Review excess credit." : remaining > 0 ? "Confirmed credit applied. Review the remaining balance." : eligible > 0 ? "Fully credited." : "No additional cash discount earned.";
        item.status = credited === eligible && credited > 0 ? "credited" : "reviewed_balance";
        return item;
      };
      if (row && row.customerGroup === undefined && row.customerId) {
        const { data: customer } = await supabase.from("customers").select("customer_groups(name)")
          .eq("company_id", company.id).eq("tally_ledger_guid", String(row.customerId)).maybeSingle();
        const group = customer?.customer_groups as { name?: string } | { name?: string }[] | null | undefined;
        row.customerGroup = (Array.isArray(group) ? group[0]?.name : group?.name) ?? null;
      }
      return { single: { row: row ? annotateSingle(row) : null, creditNote } } as const;
    }

    // The check, candidates, Credit Notes, WhatsApp messages and credit reviews do not depend on each other.
    // When slim=1, avoid downloading the multi-MB evaluation_runs.summary JSONB blob unless cd_settlement_rows has no rows for this run.
    const runSelect = slim
      ? "id, status, scheme_version_id, period_start, period_end, completed_at, created_at, creditNoteMatchingVersion:summary->creditNoteMatchingVersion, connectorVersion:summary->>connectorVersion, invoicesChecked:summary->invoicesChecked, notEligibleCount:summary->notEligibleCount, invoicePeriod:summary->invoicePeriod"
      : "id, status, scheme_version_id, period_start, period_end, completed_at, created_at, summary";
    const [runResult, candidates, notes, messageResult, reviewResult] = await Promise.all([
      supabase.from("evaluation_runs")
        .select(runSelect)
        .eq("company_id", company.id).eq("status", "completed").eq("summary->>cdDiscountBasis", "amount_per_tonne")
        .order("completed_at", { ascending: false }).limit(1),
      supabase.from("cash_discount_recovery_candidates").select("id, invoice_tally_guid, status, remaining_recovery, settlement_category")
        .eq("company_id", company.id).eq("current_snapshot", true).eq("candidate_kind", "settlement"),
      supabase.from("cash_discount_debit_note_postings").select("id, status, amount, verified_voucher_number, verified_at, failure_reason, created_at, invoice:debit_note_snapshot->sourceInvoice->>guid")
        .eq("company_id", company.id).eq("note_kind", "credit_note").order("created_at", { ascending: false }).limit(5000),
      supabase.from("notification_messages")
        .select("cash_discount_debit_note_posting_id, status, sent_at, created_at")
        .eq("company_id", company.id).not("cash_discount_debit_note_posting_id", "is", null)
        .order("created_at", { ascending: false }).limit(5000),
      supabase.from("cd_invoice_credit_reviews")
        .select("invoice_guid,decisions").eq("company_id", company.id),
    ]);
    if (runResult.error) throw runResult.error;
    if (reviewResult.error) throw reviewResult.error;
    const run = (runResult.data?.[0] ?? null) as unknown as Record<string, unknown> | null;
    const byInvoice = new Map((reviewResult.data ?? []).map(review => [review.invoice_guid, review.decisions]));
    function annotate(row: Record<string,unknown>) {
      row.reviewRunId = run?.id;
      row.gstDeadlinePassed = typeof row.gstLastDate === "string" && row.gstLastDate < new Date(Date.now()+19800000).toISOString().slice(0,10);
      const refs = Array.isArray(row.creditNoteReferences) ? row.creditNoteReferences.filter(ref => ref.purpose !== "adjustment" || ref.reviewReason) : [];
      // Earlier adjustments can change payment eligibility and the credit available to other bills.
      for (const ref of refs) {
        ref.canClassifyPurpose = ref.purpose === "unclear" && ["bill_reference", "invoice_guid"].includes(ref.matchedBy)
          && ref.reviewReason === "Check whether this Credit Note is Cash Discount or another adjustment."
          && Number(ref.amount) > 0 && Number(ref.amount) <= Number(ref.noteAmount)
          && typeof row.windowDeadline === "string" && typeof ref.voucherDate === "string" && Boolean(ref.evidenceKey);
        ref.requiresAdjustmentRecheck = ref.canClassifyPurpose && typeof row.windowDeadline === "string" && ref.voucherDate <= row.windowDeadline;
      }
      const decisions = byInvoice.get(row.invoiceGuid);
      if (!refs.length || !decisions || Object.keys(decisions).length !== refs.length || !refs.every(ref => ref.evidenceKey && decisions[ref.tallyGuid]?.key === ref.evidenceKey)) return row;
      const credited = refs.reduce((sum, ref) => sum + Math.round(Number(decisions[ref.tallyGuid].amount)*100),0)/100;
      const eligible = Number(row.creditAmount || 0);
      const remaining = Math.max(0,Math.round((eligible-credited)*100)/100);
      const amountsByNote = Object.fromEntries(refs.map(ref => [ref.tallyGuid, Number(decisions[ref.tallyGuid].amount)]));
      row.reviewedCredit = { credited, eligible, remaining, amountsByNote };
      row.alreadyCredited = credited.toFixed(2);
      row.reviewMessage = credited > eligible ? "Review excess credit." : remaining > 0 ? "Confirmed credit applied. Review the remaining balance." : eligible > 0 ? "Fully credited." : "No additional cash discount earned.";
      row.status = credited === eligible && credited > 0 ? "credited" : "reviewed_balance";
      return row;
    }

    if (!candidates || !notes || !messageResult) throw new Error("Cash Discount lists were not loaded.");
    if (candidates.error) throw candidates.error;
    if (notes.error) throw notes.error;

    let totals: Record<string, unknown> = {};
    let allResults: Array<Record<string, unknown>> = [];
    let loadedFromIndexed = false;
    if (slim && run?.id) {
      const expectedCount = Number(run.invoicesChecked ?? 0);
      const pageCount = expectedCount > 0 ? Math.min(25, Math.ceil(expectedCount / 1000)) : 1;
      const pageResponses = await Promise.all(
        Array.from({ length: pageCount }, (_, pageIdx) =>
          supabase.from("cd_settlement_rows")
            .select(SLIM_CD_ROW_SELECT)
            .eq("company_id", company.id)
            .eq("run_id", String(run.id))
            .order("invoice_date", { ascending: false })
            .range(pageIdx * 1000, pageIdx * 1000 + 999),
        ),
      );
      if (!pageResponses.some((r) => r.error)) {
        const indexedRows = pageResponses.flatMap((r) => (r.data ?? []) as unknown as Array<Record<string, unknown>>);
        if (indexedRows.length > 0 && (!expectedCount || indexedRows.length >= expectedCount)) {
          loadedFromIndexed = true;
          allResults = indexedRows;
          totals = {
            creditNoteMatchingVersion: run.creditNoteMatchingVersion ?? null,
            connectorVersion: run.connectorVersion ?? null,
            invoicesChecked: typeof run.invoicesChecked === "number" ? run.invoicesChecked : indexedRows.length,
            notEligibleCount: typeof run.notEligibleCount === "number" ? run.notEligibleCount : undefined,
            invoicePeriod: run.invoicePeriod ?? undefined,
          };
        }
      }
    }
    if (!loadedFromIndexed) {
      let summary = (run?.summary ?? null) as Record<string, unknown> | null;
      if (slim && run?.id && !summary) {
        const { data: fullRun, error: fullRunError } = await supabase.from("evaluation_runs")
          .select("summary").eq("company_id", company.id).eq("id", String(run.id)).maybeSingle();
        if (fullRunError) throw fullRunError;
        summary = (fullRun?.summary ?? {}) as Record<string, unknown>;
      }
      const { settlementResults, excludedInvoices, ...restTotals } = (summary ?? {}) as Record<string, unknown>;
      totals = restTotals;
      allResults = [
        ...(Array.isArray(settlementResults) ? settlementResults : []),
        ...(Array.isArray(excludedInvoices) ? excludedInvoices : []),
      ];
    }
    const results = allResults.map(annotate);
    if (typeof totals.notEligibleCount !== "number") totals.notEligibleCount = results.filter(row => !keepCdSettlementRow(row)).length;
    if (typeof totals.invoicesChecked !== "number") totals.invoicesChecked = results.length;
    if (!totals.invoicePeriod && typeof run?.period_start === "string" && typeof run.period_end === "string") {
      const { data: version } = await supabase.from("scheme_versions").select("effective_to").eq("id", String(run.scheme_version_id ?? "")).maybeSingle();
      const endDate = version?.effective_to && version.effective_to < run.period_end ? version.effective_to : run.period_end;
      totals.invoicePeriod = { from: run.period_start, to: endDate };
    }
    const missingGroups = [...new Set(results.filter((row) => row.customerGroup === undefined).map((row) => String(row.customerId ?? "")).filter(Boolean))];
    if (missingGroups.length) {
      const groupByCustomer = new Map<string, string>();
      for (let index = 0; index < missingGroups.length; index += 200) {
        const { data: customers, error: customerError } = await supabase.from("customers")
          .select("tally_ledger_guid, customer_groups(name)")
          .eq("company_id", company.id).in("tally_ledger_guid", missingGroups.slice(index, index + 200));
        if (customerError) throw customerError;
        for (const customer of customers ?? []) {
          const group = customer.customer_groups as { name?: string } | { name?: string }[] | null;
          const name = Array.isArray(group) ? group[0]?.name : group?.name;
          if (name) groupByCustomer.set(customer.tally_ledger_guid, name);
        }
      }
      for (const row of results) if (row.customerGroup === undefined) row.customerGroup = groupByCustomer.get(String(row.customerId ?? "")) ?? null;
    }
    // Newest Credit Note per invoice.
    const noteByInvoice: Record<string, Record<string, unknown>> = {};
    for (const note of (notes.data ?? []) as Array<Record<string, unknown>>) {
      const invoice = String(note.invoice ?? "");
      if (invoice && !noteByInvoice[invoice]) noteByInvoice[invoice] = note;
    }
    const pendingNotes = Object.values(noteByInvoice).filter((note) => ["queued", "sending"].includes(String(note.status)));
    if (pendingNotes.length) {
      const { data: commands, error: progressError } = await supabase.from("tally_commands")
        .select("status,command_type,payload,locked_at,created_at")
        .eq("company_id", company.id).eq("command_type", "create_debit_note")
        .in("payload->>debitNotePostingId", pendingNotes.map((note) => String(note.id)))
        .order("created_at", { ascending: false });
      if (progressError) throw progressError;
      const commandByNote = new Map<string, NonNullable<typeof commands>[number]>();
      for (const command of commands ?? []) {
        const id = String(command.payload?.debitNotePostingId ?? "");
        if (!commandByNote.has(id)) commandByNote.set(id, command);
      }
      for (const note of pendingNotes) note.progress = postingProgress(note, commandByNote.get(String(note.id)));
    }
    // Latest WhatsApp message for each created Credit Note (sent manually from Credit Notes).
    const { data: messages, error: messagesError } = messageResult;
    if (messagesError) throw messagesError;
    const messageByNote = new Map<string, { status: string; sentAt: string | null }>();
    for (const message of messages ?? []) {
      const noteId = String(message.cash_discount_debit_note_posting_id);
      if (!messageByNote.has(noteId)) messageByNote.set(noteId, { status: String(message.status), sentAt: message.sent_at ?? null });
    }
    for (const note of Object.values(noteByInvoice)) note.whatsapp = messageByNote.get(String(note.id)) ?? null;
    return { full: {
      run: run ? { id: run.id, status: run.status, ruleVersionId: run.scheme_version_id, periodStart: run.period_start, periodEnd: run.period_end, completedAt: run.completed_at } : null,
      totals,
      requiresRecheck: !currentCdEvidence(totals.creditNoteMatchingVersion, totals.connectorVersion),
      results: slim ? results.map(slimCdRow) : results,
      candidates: candidates.data ?? [],
      creditNotes: noteByInvoice,
    } } as const;
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const { companyId } = await context.params;
    if (!isUuid(companyId)) return jsonWithCors(request, { error: "Invalid company id." }, { status: 400 });
    const { company, organization } = await requireMeenakshiCompanyAccess(request, companyId, ["administrator", "finance_approver"]);
    const url = new URL(request.url);
    const invoiceGuid = url.searchParams.get("invoice");
    const slim = url.searchParams.get("slim") === "1";
    const fresh = url.searchParams.get("fresh") === "1";
    const cacheHeader = fresh ? "no-store" : "private, max-age=30, stale-while-revalidate=60";
    // The years of a split Tally company are one company to the user: read every year in parallel and merge.
    const members = await loadCompanyGroup(company.id, organization.id);
    const years = members.length ? members : [{ id: company.id, name: "", guid: "", booksFrom: null }];
    if (invoiceGuid) {
      const requestedYearId = url.searchParams.get("yearCompanyId");
      const targetYears = requestedYearId && years.some((year) => year.id === requestedYearId)
        ? years.filter((year) => year.id === requestedYearId)
        : [...years].reverse();
      const singleKey = `${targetYears.map((year) => year.id).join(",")}:${invoiceGuid}`;
      const { value: singlePayload, hit } = await cdSingleCache.getOrLoad(singleKey, async () => {
        const loadedAll = await Promise.all(targetYears.map((year) => loadCompanyCd({ id: year.id }, invoiceGuid)));
        for (let i = 0; i < targetYears.length; i += 1) {
          const loaded = loadedAll[i];
          const single = "single" in loaded ? loaded.single : null;
          if (single && (single.row || single.creditNote)) {
            return { ...single, companyId: targetYears[i].id };
          }
        }
        return { row: null, creditNote: null };
      }, { fresh });
      return jsonWithCors(request, singlePayload, { headers: { "Cache-Control": cacheHeader, "X-Cache": hit ? "HIT" : "MISS" } });
    }
    const cacheKey = `${years.map((year) => year.id).join(",")}:${slim ? "slim" : "full"}`;
    const { value: merged, hit } = await cdFullCache.getOrLoad(cacheKey, async () => {
      const loadedYears = await Promise.all(years.map((year) => loadCompanyCd({ id: year.id }, null, slim)));
      const parts: CdPart[] = [];
      for (let i = 0; i < years.length; i += 1) {
        const loaded = loadedYears[i];
        if ("full" in loaded) {
          parts.push({ companyId: years[i].id, companyName: years[i].name, booksFrom: years[i].booksFrom, data: loaded.full as unknown as CdPart["data"] });
        }
      }
      return mergeCdSettlements(parts);
    }, { fresh });
    return jsonWithCors(request, merged, { headers: { "Cache-Control": cacheHeader, "X-Cache": hit ? "HIT" : "MISS" } });
  } catch (error) {
    if (error instanceof MeenakshiAccessError) return jsonWithCors(request, { error: error.message }, { status: error.status });
    console.error("Could not load Cash Discount settlements:", error);
    return jsonWithCors(request, { error: "Could not load Cash Discount results." }, { status: 500 });
  }
}
