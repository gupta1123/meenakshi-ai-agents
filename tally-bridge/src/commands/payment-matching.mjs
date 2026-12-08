import Decimal from "decimal.js";
import { allocationCustomer, invoiceMatcher } from "./credit-note-matching.mjs";

export function paymentWindowStart(date) {
  const day = new Date(date + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

export function settlementAllocations(voucher, customers, includeJournals) {
  const journal = voucher.voucherKind === "other" && /journal|payment/i.test(voucher.voucherTypeName || "");
  const isCreditNote = voucher.voucherKind === "credit_note";
  if (voucher.status !== "posted" || !(["receipt", "payment"].includes(voucher.voucherKind) || isCreditNote || (includeJournals && journal))) return [];
  // Track negative (debit) Agst Ref offsets on the same receipt per customer so the UI
  // can distinguish actual bank RTGS received from an offset-inflated bill allocation.
  const offsetsByCustomer = new Map();
  if (["receipt", "payment"].includes(voucher.voucherKind)) {
    for (const allocation of voucher.billAllocations) {
      const owner = allocationCustomer(allocation, voucher, customers);
      if (!owner) continue;
      const isDebit = String(allocation.sourcePayload?.rawAmount || "").trim().startsWith("-");
      if (isDebit && allocation.allocationType === "agst_ref") {
        const prev = offsetsByCustomer.get(owner.customerId) ?? new Decimal(0);
        offsetsByCustomer.set(owner.customerId, prev.plus(new Decimal(allocation.allocatedAmount || 0).abs()));
      }
    }
  }
  return voucher.billAllocations.flatMap(allocation => {
    const owner = allocationCustomer(allocation, voucher, customers);
    if (!owner) return [];
    const isDebit = String(allocation.sourcePayload?.rawAmount || "").trim().startsWith("-");
    // Credit Notes only contribute positive New Ref / Advance balances that a later invoice
    // explicitly draws against (Agst Ref Credit Notes are handled by matchCreditNotes).
    if (isCreditNote) {
      if (isDebit || !["advance", "new_ref"].includes(allocation.allocationType) || !allocation.billReference) return [];
    } else if (isDebit && (journal || allocation.allocationType !== "agst_ref")) {
      return [];
    }
    const creditOffset = offsetsByCustomer.get(owner.customerId);
    const hasOffset = Boolean(!isDebit && creditOffset && creditOffset.gt(0));
    return [{ customerId: owner.customerId, allocationKey: allocation.allocationKey, receiptGuid: voucher.guid,
      receiptNumber: voucher.voucherNumber || null, receiptType: voucher.voucherTypeName || null, receiptDate: voucher.voucherDate,
      billReference: allocation.billReference || null, targetVoucherGuid: allocation.targetVoucherGuid || null,
      targetVoucherNumber: allocation.targetVoucherNumber || null, allocationType: allocation.allocationType, allocatedAmount: allocation.allocatedAmount,
      ...(hasOffset ? { receiptBankAmount: new Decimal(voucher.grossAmount || 0).abs().toFixed(2), receiptCreditOffset: creditOffset.toFixed(2) } : {}) }];
  });
}

export function advanceDraws(voucher, customerId, customers) {
  return voucher.billAllocations.filter(a => a.allocationType === "agst_ref" && a.billReference
    && String(a.sourcePayload?.rawAmount || "").trim().startsWith("-")
    && allocationCustomer(a, voucher, customers)?.customerId === customerId)
    .map(({ billReference, allocatedAmount, allocationKey }) => ({ billReference, allocatedAmount, allocationKey }));
}

export function matchPayments(invoices, allocations, unresolvedInvoices = new Set()) {
  const matchInvoice = invoiceMatcher(invoices);
  const payments = new Map();
  const advances = new Map();
  const refKey = (customer, ref) => JSON.stringify([customer, ref.trim().toLowerCase()]);
  function append(invoice, payment) {
    if (!payments.has(invoice.tallyGuid)) payments.set(invoice.tallyGuid, []);
    payments.get(invoice.tallyGuid).push(payment);
  }
  for (const payment of allocations) {
    if (payment.allocationType === "agst_ref") {
      const matches = matchInvoice(payment, { customerId: payment.customerId });
      if (matches.length === 1) append(matches[0], payment);
    } else if (["advance", "new_ref"].includes(payment.allocationType) && payment.billReference) {
      const key = refKey(payment.customerId, payment.billReference);
      const existing = advances.get(key);
      if (existing && existing.payment.receiptGuid === payment.receiptGuid) {
        // Multiple split New Ref / Advance lines inside the SAME voucher belong to one advance.
        existing.payment = {
          ...existing.payment,
          allocatedAmount: new Decimal(existing.payment.allocatedAmount).plus(payment.allocatedAmount).toFixed(),
        };
      } else {
        // Reused reference names across DIFFERENT vouchers cannot identify a single originating receipt.
        advances.set(key, advances.has(key) ? null : { payment, draws: [], total: new Decimal(0) });
      }
    }
  }
  for (const invoice of invoices) {
    for (const draw of invoice.advanceDraws || []) {
      const key = refKey(invoice.customerId, draw.billReference);
      const advance = advances.get(key);
      if (advance === null) unresolvedInvoices.add(invoice.tallyGuid);
      if (!advance || advance.payment.receiptDate > invoice.voucherDate) continue;
      advance.total = advance.total.plus(draw.allocatedAmount);
      advance.draws.push({ invoice, draw });
    }
  }
  for (const advance of advances.values()) {
    if (!advance) continue;
    if (advance.total.gt(advance.payment.allocatedAmount)) {
      // A sale can draw its full bill against a bank advance plus a separate
      // journal on the same bill. Only use the advance if both amounts reconcile.
      if (advance.draws.length !== 1) {
        for (const { invoice } of advance.draws) unresolvedInvoices.add(invoice.tallyGuid);
        continue;
      }
      const { invoice, draw } = advance.draws[0];
      // A receipt opened under the invoice's own number is evidence of the
      // amount actually received, even when the sale uses several references.
      const matches = matchInvoice(advance.payment, { customerId: invoice.customerId });
      if (matches.length === 1 && matches[0] === invoice &&
          advance.payment.billReference.trim().toLowerCase() === invoice.voucherNumber?.trim().toLowerCase()) {
        append(invoice, { ...advance.payment, allocationType: "agst_ref", targetVoucherGuid: invoice.tallyGuid });
        continue;
      }
      if (invoice.advanceDraws.length !== 1 || advance.payment.targetVoucherGuid && advance.payment.targetVoucherGuid !== invoice.tallyGuid) {
        unresolvedInvoices.add(invoice.tallyGuid);
        continue;
      }
      const reference = draw.billReference.trim().toLowerCase();
      const journals = (payments.get(invoice.tallyGuid) ?? []).filter(payment =>
        /journal/i.test(payment.receiptType ?? "") &&
        payment.billReference?.trim().toLowerCase() === reference);
      const settled = journals.reduce((sum, journal) => sum.plus(journal.allocatedAmount),
        new Decimal(advance.payment.allocatedAmount));
      if (!settled.equals(advance.total)) {
        unresolvedInvoices.add(invoice.tallyGuid);
        continue;
      }
      append(invoice, { ...advance.payment, allocationKey: draw.allocationKey,
        allocationType: "agst_ref", targetVoucherGuid: invoice.tallyGuid });
      continue;
    }
    for (const { invoice, draw } of advance.draws) {
      append(invoice, { ...advance.payment, allocationKey: draw.allocationKey, allocatedAmount: draw.allocatedAmount,
        allocationType: "agst_ref", targetVoucherGuid: invoice.tallyGuid });
    }
  }
  return payments;
}
