import { loadLiveCdLocalBootstrap, type EvaluationRunRecord } from "@/lib/evaluation/evidence";
import { continuationWindow, creditNoteContinuationWindow, creditNoteReadEnd, loadYearPredecessor, loadYearSuccessor, priorContinuationWindow } from "@/lib/year-continuation";

type CompanyIdentity = {
  id: string;
  organization_id?: string | null;
  tally_company_guid: string | null;
  tally_books_from?: string | null;
};

export async function loadTodScopeContext(company: CompanyIdentity, organizationId: string, today = new Date().toISOString().slice(0, 10)) {
  const cdSyntheticRun: EvaluationRunRecord = {
    id: "local-preview-cd",
    company_id: company.id,
    requested_by: null,
    request_context: { schemeType: "cd", batch: true, evaluatedOn: today },
    tally_master_refresh_run_id: null,
    tally_voucher_refresh_run_id: null,
  };
  const [successor, predecessor, cdPaymentContext] = await Promise.all([
    loadYearSuccessor(company, organizationId),
    loadYearPredecessor(company, organizationId),
    loadLiveCdLocalBootstrap(cdSyntheticRun).then((cdBoot) => {
      const rule = cdBoot.rule as { cdDiscountBasis?: string; calendar?: unknown; segments?: Array<{ allowedWorkingDays: number; amountPerTonne: string }>; customerSegments?: Record<string, number> };
      if (rule?.cdDiscountBasis !== "amount_per_tonne" || !Array.isArray(rule.segments) || !rule.customerSegments) return null;
      const customerRates: Record<string, { amountPerTonne: string; allowedWorkingDays: number }> = {};
      const cdCustomers = ((cdBoot.voucherScope as { customers?: Array<{ customerId: string; ledgerName: string }> })?.customers ?? []);
      for (const item of cdCustomers) {
        const segIdx = rule.customerSegments[item.customerId];
        const seg = segIdx === undefined ? null : rule.segments[segIdx];
        if (!seg) continue;
        const rate = { amountPerTonne: String(seg.amountPerTonne), allowedWorkingDays: Number(seg.allowedWorkingDays) };
        customerRates[item.customerId] = rate;
        if (item.ledgerName) customerRates[item.ledgerName.trim().toLowerCase()] = rate;
      }
      return Object.keys(customerRates).length ? { calendar: rule.calendar ?? null, customerRates } : null;
    }).catch(() => null),
  ]);
  return { successor, predecessor, cdPaymentContext };
}

export function enrichTodVoucherScope(
  scope: Record<string, unknown>,
  company: { tally_books_from?: string | null },
  context: Awaited<ReturnType<typeof loadTodScopeContext>>,
  today = new Date().toISOString().slice(0, 10),
) {
  const { successor, predecessor, cdPaymentContext } = context;
  const through = [scope.dateTo, (scope.paymentCheck as { readTo?: string } | undefined)?.readTo]
    .filter((v): v is string => typeof v === "string").sort().at(-1) ?? "";
  const window = successor ? continuationWindow(successor, through) : null;
  const priorWindow = predecessor && company.tally_books_from
    ? priorContinuationWindow(predecessor, company.tally_books_from, String(scope.dateFrom ?? ""))
    : null;
  const cnReadTo = creditNoteReadEnd(company.tally_books_from, today);
  const cnContinuation = successor ? creditNoteContinuationWindow(successor, today) : null;
  return {
    ...scope,
    ...(window ? { continuation: window } : {}),
    ...(priorWindow ? { priorContinuation: priorWindow } : {}),
    ...(cnReadTo ? { creditNoteReadTo: cnReadTo } : {}),
    ...(cnContinuation ? { creditNoteContinuation: cnContinuation } : {}),
    ...(cdPaymentContext ? { cdPaymentContext } : {}),
  };
}
