import { syncVouchers } from "./sync-vouchers.mjs";
import { settlementAllocations } from "./payment-matching.mjs";
import { creditNoteEvidence } from "./credit-note-matching.mjs";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CONTINUATION_CHUNKS = 12;
const CHUNK_DAYS = 10;

/**
 * Receipts for last year's invoices are posted in the NEXT year's Tally company
 * once the books are split per financial year: a bill raised in March and paid in
 * April is settled in the new company, under the old invoice number. A check of
 * the old company alone would call such invoices unpaid.
 *
 * When the backend names that next-year company (scope.continuation), read only
 * its receipts/settlements for a bounded window after the year boundary and hand
 * them back as extra allocations. The normal matcher then ties them to the old
 * invoices by bill reference, exactly as it does for same-company receipts.
 *
 * It never guesses: if the next-year company is named but not open on the server,
 * the check stops and says so, because carrying on would repeat the wrong answer.
 */
export async function readContinuationAllocations({ command, scope, context, customers, includeJournals, includeCreditNotes = false, makeScope, read = syncVouchers }) {
  const continuation = scope?.continuation;
  const emptyNotes = includeCreditNotes ? { creditNotes: [] } : {};
  if (!continuation || typeof continuation !== "object") return { allocations: [], ...emptyNotes, status: "none" };
  const { company, dateFrom, dateTo } = continuation;
  if (!company || !DATE.test(String(dateFrom)) || !DATE.test(String(dateTo)) || dateTo < dateFrom) return { allocations: [], ...emptyNotes, status: "none" };
  // A PC connector has one Tally program and no router: it cannot reach another company.
  if (!context.resolveTarget) return { allocations: [], ...emptyNotes, status: "unavailable_on_pc_connector", dateFrom, dateTo };
  const target = await context.resolveTarget(company).catch(() => null);
  if (!target) {
    throw Object.assign(new Error(`The next year's Tally company (${company.name || "unnamed"}) is not open on the server, so payments made after the year end cannot be checked. Open it in Tally, then check again.`), { failingStep: "tally_read" });
  }
  const source = { ...context, config: target.config, activeCompany: target.activeCompany };
  const allocations = [];
  const creditNotes = [];
  let cursor = dateFrom;
  let chunks = 0;
  let vouchersScanned = 0;
  while (cursor) {
    await context.betweenWindows?.();
    if (context.isCancelled?.()) throw new Error("This check was stopped.");
    if (chunks >= MAX_CONTINUATION_CHUNKS) throw new Error("The next-year payment window is too large for one check.");
    const result = await read({ ...command, payload: { ...command.payload, syncRunId: command.payload?.voucherSyncRunId, requestedScope: makeScope({ cursor, dateFrom, dateTo, chunkDays: CHUNK_DAYS }) } }, source);
    chunks += 1;
    vouchersScanned += result.vouchers.length;
    for (const voucher of result.vouchers) {
      allocations.push(...settlementAllocations(voucher, customers, includeJournals));
      if (includeCreditNotes && voucher.voucherKind === "credit_note" && voucher.status === "posted") {
        creditNotes.push(creditNoteEvidence(voucher));
      }
    }
    cursor = result.cursorTo;
  }
  return { allocations, ...(includeCreditNotes ? { creditNotes } : {}), status: "read", dateFrom, dateTo, chunks, vouchersScanned };
}

/**
 * Advances / New Ref credits created near the end of the PREVIOUS financial year
 * (e.g., March receipt drawn by an April invoice in the new FY company).
 * Only reads when at least one current-year invoice has an unmatched advanceDraw.
 */
export async function readPriorContinuationAdvances({ command, scope, context, customers, includeJournals, makeScope, invoices, currentAllocations, read = syncVouchers }) {
  const prior = scope?.priorContinuation;
  if (!prior || typeof prior !== "object") return { allocations: [], status: "none" };
  const { company, dateFrom, dateTo } = prior;
  if (!company || !DATE.test(String(dateFrom)) || !DATE.test(String(dateTo)) || dateTo < dateFrom) return { allocations: [], status: "none" };
  const refKey = (customerId, ref) => `${customerId}|${String(ref ?? "").trim().toLowerCase()}`;
  const knownAdvances = new Set(
    (currentAllocations ?? [])
      .filter((a) => ["advance", "new_ref"].includes(a.allocationType) && a.billReference)
      .map((a) => refKey(a.customerId, a.billReference)),
  );
  const needsPrior = (invoices ?? []).some((inv) =>
    (inv.advanceDraws ?? []).some((draw) => draw.billReference && !knownAdvances.has(refKey(inv.customerId, draw.billReference))),
  );
  if (!needsPrior) return { allocations: [], status: "not_needed" };
  if (!context.resolveTarget) return { allocations: [], status: "unavailable_on_pc_connector", dateFrom, dateTo };
  const target = await context.resolveTarget(company).catch(() => null);
  if (!target) return { allocations: [], status: "company_not_open", dateFrom, dateTo };
  const source = { ...context, config: target.config, activeCompany: target.activeCompany };
  const allocations = [];
  let cursor = dateFrom;
  let chunks = 0;
  let vouchersScanned = 0;
  while (cursor) {
    await context.betweenWindows?.();
    if (context.isCancelled?.()) throw new Error("This check was stopped.");
    if (chunks >= MAX_CONTINUATION_CHUNKS) break;
    const result = await read({ ...command, payload: { ...command.payload, syncRunId: command.payload?.voucherSyncRunId, requestedScope: makeScope({ cursor, dateFrom, dateTo, chunkDays: CHUNK_DAYS }) } }, source);
    chunks += 1;
    vouchersScanned += result.vouchers.length;
    for (const voucher of result.vouchers) {
      for (const allocation of settlementAllocations(voucher, customers, includeJournals)) {
        if (["advance", "new_ref"].includes(allocation.allocationType) && allocation.billReference) {
          allocations.push(allocation);
        }
      }
    }
    cursor = result.cursorTo;
  }
  return { allocations, status: "read", dateFrom, dateTo, chunks, vouchersScanned };
}

function nextDayIso(date) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

function previousDayIso(date) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function indianFyStart(date) {
  const [year, month] = String(date).split("-").map(Number);
  return `${month >= 4 ? year : year - 1}-04-01`;
}

/**
 * Same-FY pre-quarter advances for TOD Q2/Q3/Q4: when a Q2/Q3/Q4 Sales invoice
 * draws against an advance/CN created in an earlier quarter of the SAME FY
 * (e.g. an April/June Receipt #152 or CN #30 drawn by an August invoice), read
 * lightweight settlement vouchers (Receipts, Credit Notes, Journals — no inventory)
 * ONLY for the few customers that have unresolved advanceDraws.
 */
export async function readSameFyPriorAdvances({ command, scope, context, customers, readFrom, invoices, currentAllocations, makeScope, read = syncVouchers }) {
  if (!DATE.test(String(scope?.dateFrom)) || !DATE.test(String(readFrom))) return { allocations: [], status: "none" };
  const fyStart = indianFyStart(scope.dateFrom);
  const dateTo = previousDayIso(readFrom);
  if (dateTo < fyStart) return { allocations: [], status: "not_needed" };
  const refKey = (customerId, ref) => `${customerId}|${String(ref ?? "").trim().toLowerCase()}`;
  const knownAdvances = new Set(
    (currentAllocations ?? [])
      .filter((a) => ["advance", "new_ref"].includes(a.allocationType) && a.billReference)
      .map((a) => refKey(a.customerId, a.billReference)),
  );
  const unmatchedCustomerIds = new Set();
  for (const inv of invoices ?? []) {
    for (const draw of inv.advanceDraws ?? []) {
      if (draw.billReference && !knownAdvances.has(refKey(inv.customerId, draw.billReference))) {
        unmatchedCustomerIds.add(inv.customerId);
      }
    }
  }
  if (!unmatchedCustomerIds.size) return { allocations: [], status: "not_needed" };
  const neededCustomers = (customers ?? []).filter((c) => unmatchedCustomerIds.has(c.customerId));
  if (!neededCustomers.length) return { allocations: [], status: "not_needed" };
  const allocations = [];
  let cursor = fyStart;
  let chunks = 0;
  let vouchersScanned = 0;
  while (cursor && chunks < 12) {
    await context.betweenWindows?.();
    if (context.isCancelled?.()) throw new Error("This check was stopped.");
    const result = await read({
      ...command,
      payload: {
        ...command.payload,
        syncRunId: command.payload?.voucherSyncRunId,
        requestedScope: makeScope({ cursor, dateFrom: fyStart, dateTo, chunkDays: 92, settlementsOnly: true, customers: neededCustomers }),
      },
    }, context);
    chunks += 1;
    vouchersScanned += result.vouchers.length;
    for (const voucher of result.vouchers) {
      for (const allocation of settlementAllocations(voucher, neededCustomers, true)) {
        if ((["advance", "new_ref"].includes(allocation.allocationType) || (allocation.allocationType === "agst_ref" && !allocation.isDebit)) && allocation.billReference) {
          allocations.push(allocation);
        }
      }
    }
    cursor = result.cursorTo;
  }
  return { allocations, status: "read", dateFrom: fyStart, dateTo, chunks, vouchersScanned };
}

/**
 * Lightweight Credit-Note-only scan after a TOD quarter's paymentCheck.readTo:
 * Finance often books CD Credit Notes and quarterly TOD Credit Notes 2–12 months
 * after a quarter closes (in the same FY or next FY). Scanning only Credit Notes
 * (~200/year in 92-day chunks, no inventory fields) catches both late-booked CNs
 * allocated to period bills and manual TOD Credit Notes already issued for the quarter.
 */
export async function readPostPeriodCreditNotes({ command, scope, context, readTo, makeScope, read = syncVouchers }) {
  const creditNotes = [];
  let chunks = 0;
  let vouchersScanned = 0;

  const scanRange = async (source, dateFrom, dateTo) => {
    if (!DATE.test(String(dateFrom)) || !DATE.test(String(dateTo)) || dateTo < dateFrom) return;
    let cursor = dateFrom;
    let localChunks = 0;
    while (cursor && localChunks < 12) {
      await context.betweenWindows?.();
      if (context.isCancelled?.()) throw new Error("This check was stopped.");
      const result = await read({
        ...command,
        payload: {
          ...command.payload,
          syncRunId: command.payload?.voucherSyncRunId,
          requestedScope: makeScope({ cursor, dateFrom, dateTo, chunkDays: 92, creditNotesOnly: true }),
        },
      }, source);
      localChunks += 1;
      chunks += 1;
      vouchersScanned += result.vouchers.length;
      for (const voucher of result.vouchers) {
        if (voucher.voucherKind === "credit_note" && voucher.status === "posted") {
          creditNotes.push(creditNoteEvidence(voucher));
        }
      }
      cursor = result.cursorTo;
    }
  };

  if (DATE.test(String(readTo)) && DATE.test(String(scope?.creditNoteReadTo)) && scope.creditNoteReadTo > readTo) {
    await scanRange(context, nextDayIso(readTo), scope.creditNoteReadTo);
  }

  const nextFy = scope?.creditNoteContinuation;
  if (nextFy && typeof nextFy === "object" && nextFy.company && DATE.test(String(nextFy.dateFrom)) && DATE.test(String(nextFy.dateTo)) && nextFy.dateTo >= nextFy.dateFrom && context.resolveTarget) {
    const target = await context.resolveTarget(nextFy.company).catch(() => null);
    if (target) {
      const source = { ...context, config: target.config, activeCompany: target.activeCompany };
      await scanRange(source, nextFy.dateFrom, nextFy.dateTo);
    }
  }

  return { creditNotes, chunks, vouchersScanned };
}
