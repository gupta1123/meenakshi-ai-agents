import { advanceDraws, matchPayments, paymentWindowStart, salesOnAccountDebit, settlementAllocations } from "./payment-matching.mjs";
import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import {BRIDGE_VERSION} from "../version.mjs";

import { syncVouchers } from "./sync-vouchers.mjs";
import { readContinuationAllocations, readPostPeriodCreditNotes, readPriorContinuationAdvances, readSameFyPriorAdvances } from "./continuation.mjs";
import { readOpeningBalances } from "./opening-balances.mjs";
import { sourceSalesLedgerName } from "./voucher-ledgers.mjs";
import { allocationCustomer, creditNoteEvidence, customerForVoucher, isTodCreditNote, matchCreditNotes, parseTodPeriod } from "./credit-note-matching.mjs";
import { workingDayDeadline } from "../local-cd-settlement-evaluator.mjs";

const MAX_CHUNKS = 60;
const MAX_MATCHING_VOUCHERS = 50_000;
const PAYMENT_TOLERANCE = new Decimal(1);

function normalized(value) { return String(value ?? "").trim().toLowerCase(); }
function contributionSign(voucher) {
  if (voucher.voucherKind === "sales") return 1;
  if (voucher.voucherKind === "sales_return") return -1;
  if (voucher.voucherKind === "debit_note" && voucher.linkedSalesVoucherGuid) return 1;
  return 0;
}
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`).join(",")}}`;
  return JSON.stringify(value);
}
function emptyAggregate(customerId, customerLedgerName, tallyLedgerGuid = null) {
  return { customerId, tallyLedgerGuid, customerLedgerName, matchingVouchers: 0, excludedInvoices: 0, eligibleTaxableValue: new Decimal(0), eligibleTonnes: new Decimal(0), missingUnits: new Set(), contributions: [], productContributions: new Map(), existingTodCreditNotes: [] };
}
function addDays(date, days) { const value = new Date(`${date}T00:00:00.000Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); }
function isoWeekday(date) { const day = new Date(`${date}T00:00:00.000Z`).getUTCDay(); return day === 0 ? 7 : day; }
function daysBetween(from, to) { return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000); }

/** Day N after the invoice (holidays count as days); if that day is a non-working weekday or holiday, move to the next working day. */
export function todPaymentDueDate(invoiceDate, check) {
  const holidays = new Set(check.holidays ?? []);
  const nonWorking = new Set((check.nonWorkingIsoWeekdays?.length ? check.nonWorkingIsoWeekdays : [7]).map(Number));
  const nominalDueDate = addDays(invoiceDate, Number(check.dueDays ?? 25));
  let dueDate = nominalDueDate;
  const shiftedFor = [];
  for (let guard = 0; guard < 60 && (nonWorking.has(isoWeekday(dueDate)) || holidays.has(dueDate)); guard += 1) {
    shiftedFor.push({ date: dueDate, reason: holidays.has(dueDate) ? "holiday" : "non_working_day" });
    dueDate = addDays(dueDate, 1);
  }
  return { nominalDueDate, dueDate, shiftedFor };
}

function applyContribution({ aggregate, voucher, voucherTaxableValue, voucherTonnes, productDeltas }) {
  for (const { line, lineValue, lineQuantity, lineTonnes } of productDeltas) {
    const productKey = `${normalized(line.stockItemName)}:${normalized(line.stockGroupName)}:${normalized(line.uomCode)}`;
    const product = aggregate.productContributions.get(productKey) ?? {
      productName: line.stockItemName || "Tally item",
      productGroupName: line.stockGroupName || null,
      sourceUom: line.uomCode || null,
      sourceQuantity: new Decimal(0),
      eligibleTonnes: new Decimal(0),
      eligibleTaxableValue: new Decimal(0),
    };
    product.sourceQuantity = product.sourceQuantity.plus(lineQuantity);
    product.eligibleTonnes = product.eligibleTonnes.plus(lineTonnes);
    product.eligibleTaxableValue = product.eligibleTaxableValue.plus(lineValue);
    aggregate.productContributions.set(productKey, product);
  }
  aggregate.matchingVouchers += 1;
  aggregate.eligibleTaxableValue = aggregate.eligibleTaxableValue.plus(voucherTaxableValue);
  aggregate.eligibleTonnes = aggregate.eligibleTonnes.plus(voucherTonnes);
  aggregate.contributions.push({ tallyGuid: voucher.guid, voucherNumber: voucher.voucherNumber || null, voucherDate: voucher.voucherDate, voucherKind: voucher.voucherKind, tallyAlterId: voucher.alterId || null, linkedSalesVoucherGuid: voucher.linkedSalesVoucherGuid || null, sourceSalesLedgerName: sourceSalesLedgerName(voucher), taxableValueContribution: voucherTaxableValue.toFixed(), tonneContribution: voucherTonnes.toFixed() });
}

function cdRateForCustomer(cdPaymentContext, aggregate) {
  if (!cdPaymentContext || typeof cdPaymentContext !== "object") return null;
  const rates = cdPaymentContext.customerRates;
  if (!rates || typeof rates !== "object") return null;
  return rates[aggregate.customerId]
    ?? (aggregate.tallyLedgerGuid ? rates[aggregate.tallyLedgerGuid] : null)
    ?? rates[normalized(aggregate.customerLedgerName)]
    ?? null;
}

/**
 * Checks each period Sales invoice against its receipts; only invoices paid in full (GST-inclusive, ₹1 tolerance) by the due date count.
 * Credit Notes reduce what must be paid: our Cash Discount notes (by narration), and any other Credit Note
 * set against the bill in Tally (for example a manual discount note), for the amount set against it.
 * When cdPaymentContext is present and the customer paid (gross - expected CD) within their CD window,
 * that earned Cash Discount also counts toward TOD settlement even before Finance posts the CD Credit Note.
 */
function checkPayments(pendingSales, allocations, paymentCheck, notes, customers, cdPaymentContext = null) {
  const invoices = pendingSales.map(({ voucher, aggregate }) => ({ tallyGuid: voucher.guid, voucherNumber: voucher.voucherNumber, voucherDate: voucher.voucherDate, customerId: aggregate.customerId, advanceDraws: advanceDraws(voucher, aggregate.customerId, customers), onAccountDebit: salesOnAccountDebit(voucher, aggregate.customerId, customers), billReferences: (voucher.billAllocations ?? []).filter((allocation) => allocation.allocationType === "new_ref" && allocationCustomer(allocation, voucher, customers)?.customerId === aggregate.customerId).map((allocation) => allocation.billReference) }));
  const transferPayments = [];
  const notesByInvoice = matchCreditNotes(invoices, notes, customers, { transferPayments, allocations });
  const paymentsByInvoice = matchPayments(invoices, allocations);
  for (const transfer of transferPayments) {
    if (!paymentsByInvoice.has(transfer.invoiceGuid)) paymentsByInvoice.set(transfer.invoiceGuid, []);
    paymentsByInvoice.get(transfer.invoiceGuid).push(transfer);
  }
  const checks = [];
  for (const entry of pendingSales) {
    const { voucher } = entry;
    const payments = [...new Map((paymentsByInvoice.get(voucher.guid) ?? [])
      .map((payment) => [payment.allocationKey || `${payment.receiptGuid}:${payment.billReference}:${payment.allocatedAmount}`, payment])).values()]
      .sort((left, right) => left.receiptDate.localeCompare(right.receiptDate));
    // A discounted payment plus its Cash Discount Credit Note settles the
    // invoice (docs/CD_LOGIC.md §8): the Credit Note reduces what must be paid.
    // Share the same multi-bill CD Credit Note contract as CD (0.7.13+): when a
    // Cash Discount CN explicitly names this invoice (`note.named`), apply at least
    // this bill's expected per-MT CD share (capped at the CN total) even if Tally
    // allocated the voucher amount onto another bill or in an adjacent quarter/FY.
    const cdRate = cdRateForCustomer(cdPaymentContext, entry.aggregate);
    const expectedBillCd = cdRate && Number(cdRate.amountPerTonne) > 0 && entry.voucherTonnes.gt(0)
      ? entry.voucherTonnes.mul(new Decimal(String(cdRate.amountPerTonne))).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      : new Decimal(0);
    const creditNotes = (notesByInvoice.get(voucher.guid) ?? [])
      .filter((note) => note.purpose !== "sales_return")
      .map((note) => {
        if (note.purpose === "cash_discount" && note.named && expectedBillCd.gt(0)) {
          const direct = new Decimal(note.amount || 0).abs();
          const cap = new Decimal(note.noteAmount ?? note.amount ?? 0).abs();
          const share = cap.gt(0) ? Decimal.min(cap, Decimal.max(direct, expectedBillCd)) : Decimal.max(direct, expectedBillCd);
          if (share.gt(direct)) return { ...note, amount: share.toFixed() };
        }
        return note;
      })
      .filter((note) => new Decimal(note.amount).gt(0));
    const { nominalDueDate, dueDate, shiftedFor } = todPaymentDueDate(voucher.voucherDate, paymentCheck);
    // Cash Discount CNs and earlier-period TOD CNs represent already-earned discounts
    // even when Finance posts the Credit Note voucher months later; other adjustments
    // (shortage, damage, rate diff) settle on their own voucher date.
    const isPreEarnedDiscountNote = (note) => {
      if (note.purpose === "cash_discount") return true;
      if (isTodCreditNote(note)) {
        const parsed = parseTodPeriod(note.narration);
        return Boolean(parsed && parsed.periodEnd <= dueDate);
      }
      return false;
    };
    const preEarnedDiscountCredit = creditNotes.filter(isPreEarnedDiscountNote).reduce((total, note) => total.plus(note.amount), new Decimal(0));
    const cashDiscountCredit = creditNotes.filter((note) => note.purpose === "cash_discount").reduce((total, note) => total.plus(note.amount), new Decimal(0));
    const otherNotes = creditNotes.filter((note) => !isPreEarnedDiscountNote(note));
    const otherCredit = otherNotes.reduce((total, note) => total.plus(note.amount), new Decimal(0));
    const invoiceAmount = new Decimal(voucher.grossAmount || 0).abs().minus(preEarnedDiscountCredit).minus(otherCredit);
    let paidTotal = new Decimal(0);
    let paidByDueDate = new Decimal(0);
    let paidInFullOn = null;
    for (const payment of payments) {
      const amount = new Decimal(payment.allocatedAmount || 0).abs();
      paidTotal = paidTotal.plus(amount);
      if (payment.receiptDate <= dueDate) paidByDueDate = paidByDueDate.plus(amount);
    }
    // An earned CD or earlier-period TOD CN may be booked later; other adjustments settle on their own date.
    let settlementTarget = new Decimal(voucher.grossAmount || 0).abs().minus(preEarnedDiscountCredit);
    let expectedCashDiscountApplied = new Decimal(0);
    if (cashDiscountCredit.eq(0) && entry.voucherTonnes.gt(0)) {
      const cdRate = cdRateForCustomer(cdPaymentContext, entry.aggregate);
      if (cdRate && Number(cdRate.amountPerTonne) > 0 && Number.isInteger(Number(cdRate.allowedWorkingDays)) && Number(cdRate.allowedWorkingDays) > 0) {
        const expectedCd = entry.voucherTonnes.mul(new Decimal(String(cdRate.amountPerTonne))).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        const cdDeadline = workingDayDeadline(cdPaymentContext.calendar ?? null, voucher.voucherDate, Number(cdRate.allowedWorkingDays));
        const paidByCdDeadline = payments
          .filter((payment) => payment.receiptDate <= cdDeadline)
          .reduce((total, payment) => total.plus(new Decimal(payment.allocatedAmount || 0).abs()), new Decimal(0));
        if (expectedCd.gt(0) && paidByCdDeadline.gt(0) && paidByCdDeadline.plus(expectedCd).gte(settlementTarget.minus(PAYMENT_TOLERANCE))) {
          expectedCashDiscountApplied = expectedCd;
          settlementTarget = Decimal.max(settlementTarget.minus(expectedCd), 0);
        }
      }
    }
    let settled = new Decimal(0);
    const events = [...payments.map((payment) => ({ date: payment.receiptDate, amount: payment.allocatedAmount })), ...otherNotes.map((note) => ({ date: note.voucherDate, amount: note.amount }))].sort((a, b) => a.date.localeCompare(b.date));
    for (const event of events) {
      settled = settled.plus(new Decimal(event.amount).abs());
      if (!paidInFullOn && settled.gte(settlementTarget.minus(PAYMENT_TOLERANCE))) paidInFullOn = event.date;
    }
    if (!paidInFullOn && creditNotes.length && settlementTarget.lte(PAYMENT_TOLERANCE)) paidInFullOn = creditNotes.map((note) => note.voucherDate).sort().at(-1);
    const counted = Boolean(paidInFullOn && paidInFullOn <= dueDate);
    const reason = counted ? "paid_in_full_on_time" : paidInFullOn ? "paid_after_due_date" : paidTotal.gt(0) ? "partly_paid" : "not_paid";
    checks.push({
      customerId: entry.aggregate.customerId,
      customerLedgerName: entry.aggregate.customerLedgerName,
      tallyGuid: voucher.guid,
      voucherNumber: voucher.voucherNumber || null,
      invoiceDate: voucher.voucherDate,
      invoiceAmount: invoiceAmount.toFixed(),
      dueDays: Number(paymentCheck.dueDays ?? 25),
      nominalDueDate,
      dueDate,
      shiftedFor,
      paidInFullOn,
      daysTaken: paidInFullOn ? daysBetween(voucher.voucherDate, paidInFullOn) : null,
      paidByDueDate: paidByDueDate.toFixed(),
      paidTotal: paidTotal.toFixed(),
      payments: payments.map((payment) => ({ receiptNumber: payment.receiptNumber, receiptDate: payment.receiptDate, amount: new Decimal(payment.allocatedAmount || 0).abs().toFixed() })),
      ...(creditNotes.length ? { creditNotes: creditNotes.map((note) => ({ creditNoteNumber: note.voucherNumber, creditNoteDate: note.voucherDate, amount: note.amount })) } : {}),
      ...(expectedCashDiscountApplied.gt(0) ? { expectedCashDiscountApplied: expectedCashDiscountApplied.toFixed(2) } : {}),
      tonnes: entry.voucherTonnes.toFixed(),
      taxableValue: entry.voucherTaxableValue.toFixed(),
      counted,
      reason,
    });
    if (counted) applyContribution(entry);
    else entry.aggregate.excludedInvoices += 1;
  }
  return checks.sort((left, right) => `${left.customerLedgerName}:${left.invoiceDate}:${left.voucherNumber}`.localeCompare(`${right.customerLedgerName}:${right.invoiceDate}:${right.voucherNumber}`));
}

export async function fetchLiveTodEvidence(command, context) {
  const scope = command.payload?.voucherScope && typeof command.payload.voucherScope === "object" ? command.payload.voucherScope : {};
  const eligibleGuids = new Set((scope.eligibleStockItemGuids ?? []).map(normalized).filter(Boolean));
  const eligibleNames = new Set((scope.eligibleStockItemNames ?? []).map(normalized).filter(Boolean));
  const conversions = new Map((scope.unitConversions ?? []).map((item) => [normalized(item?.uomCode), new Decimal(String(item?.tonnesPerUnit ?? "0"))]));
  const requestedCustomers = Array.isArray(scope.customers) ? scope.customers : [{ customerId: scope.customerId, tallyLedgerGuid: scope.customerLedgerGuid, ledgerName: scope.customerLedgerName }];
  const aggregates = new Map(requestedCustomers.filter((item) => item?.customerId && item?.ledgerName).map((item) => [normalized(item.ledgerName), emptyAggregate(item.customerId, item.ledgerName, item.tallyLedgerGuid ?? null)]));
  if (!scope.dateFrom || !scope.dateTo || !aggregates.size) throw new Error("Live Turnover Discount evidence requires eligible customers and a bounded date range.");
  if (!eligibleGuids.size && !eligibleNames.size) throw new Error("The active Turnover Discount rule has no eligible Tally products.");
  // Without paymentCheck (older backends) every period Sales invoice counts, as before.
  const paymentCheck = scope.paymentCheck && typeof scope.paymentCheck === "object" ? scope.paymentCheck : null;
  const readTo = paymentCheck?.readTo && paymentCheck.readTo > scope.dateTo ? paymentCheck.readTo : scope.dateTo;

  const readFrom = paymentCheck ? paymentWindowStart(scope.dateFrom) : scope.dateFrom;
  let cursor = readFrom;
  let chunks = 0;
  let vouchersScanned = 0;
  let totalMatchingVouchers = 0;
  const pendingSales = [];
  const allocations = [];
  // Cash Discount Credit Notes by "<customer>|<invoice number>", read from our
  // narration "Being Cash Discount allowed against Inv No. <n> dt. …".
  const creditNotes = [];
  while (cursor) {
    await context.betweenWindows?.();
    if (context.isCancelled?.()) throw new Error("This Turnover Discount check was stopped.");
    if (chunks >= MAX_CHUNKS) throw new Error("The requested Tally period is too large for one live calculation.");
    const result = await syncVouchers({ ...command, payload: { ...command.payload, syncRunId: command.payload.voucherSyncRunId, requestedScope: { ...scope, dateFrom: readFrom, customerLedgerName: null, customers: scope.diagnosticTargeted ? requestedCustomers : null, dateTo: readTo, cursor } } }, context);
    chunks += 1;
    context.onProgress?.({ done: chunks, nextDate: result.cursorTo, vouchersScanned: vouchersScanned + result.vouchers.length });
    vouchersScanned += result.vouchers.length;
    for (const voucher of result.vouchers) {
      if (paymentCheck) allocations.push(...settlementAllocations(voucher, requestedCustomers, true));
      if (voucher.voucherDate < scope.dateFrom) continue;
      if (paymentCheck && voucher.voucherKind === "credit_note" && voucher.status === "posted") {
        creditNotes.push(creditNoteEvidence(voucher));
      }
      // Vouchers after the period are read only for their receipts and Cash Discount Credit Notes.
      if (voucher.voucherDate > scope.dateTo) continue;
      const customer = customerForVoucher(voucher, requestedCustomers);
      const aggregate = customer ? aggregates.get(normalized(customer.ledgerName)) : null;
      const sign = contributionSign(voucher);
      if (!aggregate || !sign || voucher.status !== "posted") continue;
      let voucherTaxableValue = new Decimal(0);
      let voucherTonnes = new Decimal(0);
      let matchedLineCount = 0;
      const productDeltas = [];
      for (const line of voucher.inventoryLines) {
        const selected = eligibleGuids.has(normalized(line.stockItemGuid)) || eligibleNames.has(normalized(line.stockItemName));
        if (!selected || line.lineCategory !== "inventory") continue;
        matchedLineCount += 1;
        const conversion = conversions.get(normalized(line.uomCode));
        if (!line.quantityIsReliable || !conversion || conversion.lte(0)) { aggregate.missingUnits.add(line.uomCode || "Unknown unit"); continue; }
        const lineValue = new Decimal(line.taxableProductValue).mul(sign);
        const lineQuantity = new Decimal(line.quantity).mul(sign);
        const lineTonnes = new Decimal(line.quantity).mul(conversion).mul(sign);
        voucherTaxableValue = voucherTaxableValue.plus(lineValue);
        voucherTonnes = voucherTonnes.plus(lineTonnes);
        productDeltas.push({ line, lineValue, lineQuantity, lineTonnes });
      }
      if (!matchedLineCount) continue;
      totalMatchingVouchers += 1;
      if (totalMatchingVouchers > MAX_MATCHING_VOUCHERS) throw new Error("The live calculation returned too many matching vouchers. Use a shorter rule period.");
      const entry = { aggregate, voucher, voucherTaxableValue, voucherTonnes, productDeltas };
      // Sales wait for the payment check; returns and linked debit notes always count.
      if (paymentCheck && voucher.voucherKind === "sales") pendingSales.push(entry);
      else applyContribution(entry);
    }
    cursor = result.cursorTo;
  }
  // Receipts posted in the next financial year's company for this year's invoices (see continuation.mjs).
  const continued = paymentCheck
    ? await readContinuationAllocations({
      command, scope, context, customers: requestedCustomers, includeJournals: true, includeCreditNotes: true,
      makeScope: ({ cursor: at, dateFrom, dateTo }) => ({ ...scope, dateFrom, customerLedgerName: null, customers: scope.diagnosticTargeted ? requestedCustomers : null, dateTo, cursor: at }),
    })
    : { allocations: [], creditNotes: [], status: "none" };
  allocations.push(...continued.allocations);
  creditNotes.push(...(continued.creditNotes ?? []));
  if (paymentCheck) {
    const postPeriodNotes = await readPostPeriodCreditNotes({
      command, scope, context, readTo,
      makeScope: ({ cursor: at, dateFrom, dateTo, chunkDays, creditNotesOnly }) => ({
        ...scope, dateFrom, dateTo, cursor: at, chunkDays, creditNotesOnly,
        customerLedgerName: null, customers: scope.diagnosticTargeted ? requestedCustomers : null,
      }),
    });
    const seenNoteGuids = new Set(creditNotes.map((note) => note?.guid).filter(Boolean));
    for (const note of postPeriodNotes.creditNotes) {
      if (note?.guid && !seenNoteGuids.has(note.guid)) {
        seenNoteGuids.add(note.guid);
        creditNotes.push(note);
      }
    }
    const pendingInvoices = pendingSales.map(({ voucher, aggregate }) => ({
      tallyGuid: voucher.guid, customerId: aggregate.customerId, voucherDate: voucher.voucherDate,
      advanceDraws: advanceDraws(voucher, aggregate.customerId, requestedCustomers),
    }));
    // Q2/Q3/Q4 invoices may draw against an advance/CN created in an earlier quarter of the SAME FY.
    const sameFyAdvances = await readSameFyPriorAdvances({
      command, scope, context, customers: requestedCustomers, readFrom,
      invoices: pendingInvoices, currentAllocations: allocations,
      makeScope: ({ cursor: at, dateFrom, dateTo, chunkDays, settlementsOnly, customers: targetCustomers }) => ({
        ...scope, dateFrom, dateTo, cursor: at, chunkDays, settlementsOnly,
        customerLedgerName: null, customers: targetCustomers,
      }),
    });
    allocations.push(...sameFyAdvances.allocations);
    // Check Opening Bill Allocations BEFORE prior-FY voucher continuation: Tally's Opening
    // Bills hold the exact net carried-forward advance balance (including prior-FY Agst Ref
    // top-ups such as Shri Hari Traders ref "360" ₹25,316 + ₹4,82,436 = ₹5,07,752).
    // Only an advance dated on or before the invoice date can satisfy a draw.
    const earliestAdvanceDate = new Map();
    for (const a of allocations) {
      if (!["advance", "new_ref"].includes(a.allocationType) || !a.billReference) continue;
      const key = `${a.customerId}|${normalized(a.billReference)}`;
      const prev = earliestAdvanceDate.get(key);
      if (!prev || a.receiptDate < prev) earliestAdvanceDate.set(key, a.receiptDate);
    }
    const unmatchedCustomerIds = new Set();
    for (const inv of pendingInvoices) {
      for (const draw of inv.advanceDraws) {
        if (!draw.billReference) continue;
        const earliest = earliestAdvanceDate.get(`${inv.customerId}|${normalized(draw.billReference)}`);
        if (!earliest || earliest > inv.voucherDate) unmatchedCustomerIds.add(inv.customerId);
      }
    }
    const openingDate = context.activeCompany?.booksFrom || scope.dateFrom;
    if (unmatchedCustomerIds.size > 0) {
      const neededCustomers = requestedCustomers.filter((c) => unmatchedCustomerIds.has(c.customerId));
      const { openingAdvanceAllocations } = await readOpeningBalances(neededCustomers, context, openingDate);
      for (const openingAdv of openingAdvanceAllocations) {
        const key = `${openingAdv.customerId}|${normalized(openingAdv.billReference)}`;
        const earliest = earliestAdvanceDate.get(key);
        if (!earliest || earliest > openingDate) {
          allocations.push(openingAdv);
          earliestAdvanceDate.set(key, openingAdv.receiptDate);
        }
      }
    }
    // Fallback: read prior-FY vouchers only for any advance draw still missing on or before its invoice date.
    const priorAdvances = await readPriorContinuationAdvances({
      command, scope, context, customers: requestedCustomers, includeJournals: true,
      invoices: pendingInvoices, currentAllocations: allocations,
      makeScope: ({ cursor: at, dateFrom, dateTo }) => ({ ...scope, dateFrom, customerLedgerName: null, customers: scope.diagnosticTargeted ? requestedCustomers : null, dateTo, cursor: at }),
    });
    for (const priorAdv of priorAdvances.allocations) {
      const key = `${priorAdv.customerId}|${normalized(priorAdv.billReference)}`;
      const earliest = earliestAdvanceDate.get(key);
      if (!earliest || earliest > openingDate) {
        allocations.push(priorAdv);
        earliestAdvanceDate.set(key, priorAdv.receiptDate);
      }
    }
  }
  // Detect manually posted TOD Credit Notes in Tally that already cover this period.
  const seenTodNoteGuids = new Set();
  for (const note of creditNotes) {
    if (!note?.guid || seenTodNoteGuids.has(note.guid) || !isTodCreditNote(note)) continue;
    seenTodNoteGuids.add(note.guid);
    const parsedPeriod = parseTodPeriod(note.narration);
    if (!parsedPeriod || parsedPeriod.periodStart !== scope.dateFrom || parsedPeriod.periodEnd !== scope.dateTo) continue;
    const customer = customerForVoucher(note, requestedCustomers);
    const aggregate = customer ? aggregates.get(normalized(customer.ledgerName)) : null;
    if (!aggregate) continue;
    aggregate.existingTodCreditNotes.push({
      tallyGuid: note.guid,
      voucherNumber: note.voucherNumber || null,
      voucherDate: note.voucherDate,
      amount: new Decimal(note.grossAmount || 0).abs().toFixed(2),
      narration: note.narration || "",
    });
  }
  const paymentChecks = paymentCheck ? checkPayments(pendingSales, allocations, paymentCheck, creditNotes, requestedCustomers, scope.cdPaymentContext ?? null) : null;

  const customerAggregates = [...aggregates.values()].map((aggregate) => {
    aggregate.contributions.sort((left, right) => `${left.voucherDate}:${left.tallyGuid}`.localeCompare(`${right.voucherDate}:${right.tallyGuid}`));
    const missingUnits = [...aggregate.missingUnits].sort();
    const productContributions = [...aggregate.productContributions.values()].map((product) => ({
      productName: product.productName,
      productGroupName: product.productGroupName,
      sourceUom: product.sourceUom,
      sourceQuantity: product.sourceQuantity.toFixed(),
      eligibleTonnes: product.eligibleTonnes.toFixed(),
      eligibleTaxableValue: product.eligibleTaxableValue.toFixed(),
    })).sort((left, right) => left.productName.localeCompare(right.productName));
    const customerChecks = paymentChecks ? paymentChecks.filter((check) => check.customerId === aggregate.customerId) : null;
    const existingTodCreditNotes = aggregate.existingTodCreditNotes.length ? aggregate.existingTodCreditNotes.sort((a, b) => a.voucherDate.localeCompare(b.voucherDate)) : null;
    const extra = {
      ...(customerChecks ? { paymentChecks: customerChecks, excludedInvoices: aggregate.excludedInvoices } : {}),
      ...(existingTodCreditNotes ? { existingTodCreditNotes } : {}),
    };
    const sourceFingerprint = createHash("sha256").update(canonicalJson({ customerLedgerName: aggregate.customerLedgerName, dateFrom: scope.dateFrom, dateTo: scope.dateTo, contributions: aggregate.contributions, productContributions, missingUnits, ...extra })).digest("hex");
    return { customerId: aggregate.customerId, customerLedgerName: aggregate.customerLedgerName, matchingVouchers: aggregate.matchingVouchers, eligibleTaxableValue: Decimal.max(aggregate.eligibleTaxableValue, 0).toFixed(), eligibleTonnes: Decimal.max(aggregate.eligibleTonnes, 0).toFixed(), missingUnits, contributions: aggregate.contributions, productContributions, ...extra, sourceFingerprint };
  });
  if (!Array.isArray(scope.customers)) {
    return { mode: "live_tod_aggregate", evaluationRunId: command.payload.evaluationRunId ?? null, periodStart: scope.dateFrom, periodEnd: scope.dateTo, chunks, vouchersScanned, ...customerAggregates[0] };
  }
  const sourceFingerprint = createHash("sha256").update(canonicalJson(customerAggregates.map(({ customerId, sourceFingerprint: fingerprint }) => ({ customerId, fingerprint })))).digest("hex");
  return { mode: "live_tod_batch_aggregate", connectorVersion:BRIDGE_VERSION, evaluationRunId: command.payload.evaluationRunId ?? null, periodStart: scope.dateFrom, periodEnd: scope.dateTo, chunks, vouchersScanned, ...(continued.status === "none" ? {} : { continuation: { status: continued.status, dateFrom: continued.dateFrom, dateTo: continued.dateTo, chunks: continued.chunks ?? 0, vouchersScanned: continued.vouchersScanned ?? 0 } }), matchingVouchers: totalMatchingVouchers, customerAggregates, sourceFingerprint };
}
