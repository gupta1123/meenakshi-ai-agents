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
      ...(isDebit ? { isDebit: true } : {}),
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
  const advanceTopUps = new Map();
  const refKey = (customer, ref) => JSON.stringify([customer, ref.trim().toLowerCase()]);
  function append(invoice, payment) {
    if (!payments.has(invoice.tallyGuid)) payments.set(invoice.tallyGuid, []);
    payments.get(invoice.tallyGuid).push(payment);
  }
  for (const payment of allocations) {
    if (payment.allocationType === "agst_ref") {
      const matches = matchInvoice(payment, { customerId: payment.customerId });
      if (matches.length === 1) {
        append(matches[0], payment);
      } else if (matches.length === 0 && !payment.isDebit && payment.billReference) {
        // Positive Agst Ref against a non-invoice ref (e.g., topping up an existing Advance ref
        // like Receipt #9 Agst Ref "7", or clearing a slight overdraw like Receipt #577 Agst Ref "244").
        const key = refKey(payment.customerId, payment.billReference);
        if (!advanceTopUps.has(key)) advanceTopUps.set(key, []);
        advanceTopUps.get(key).push(payment);
      }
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
        advances.set(key, advances.has(key) ? null : { key, payment, draws: [], total: new Decimal(0) });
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
  const emitLegs = (invoice, draw, legs, neededAmount) => {
    let remaining = new Decimal(neededAmount);
    for (let i = 0; i < legs.length && remaining.gt(0); i += 1) {
      const leg = legs[i];
      const take = Decimal.min(remaining, new Decimal(leg.allocatedAmount || 0).abs());
      if (take.lte(0)) continue;
      append(invoice, {
        ...leg,
        allocationKey: i === 0 ? draw.allocationKey : `${draw.allocationKey}:topup:${i}`,
        allocatedAmount: take.toFixed(),
        allocationType: "agst_ref",
        targetVoucherGuid: invoice.tallyGuid,
      });
      remaining = remaining.minus(take);
    }
  };
  for (const advance of advances.values()) {
    if (!advance) continue;
    if (advance.total.gt(advance.payment.allocatedAmount)) {
      if (advance.draws.length !== 1) {
        for (const { invoice } of advance.draws) unresolvedInvoices.add(invoice.tallyGuid);
        continue;
      }
      const { invoice, draw } = advance.draws[0];
      // Check whether additional receipts topped up this advance ref (on or before invoiceDate)
      // or cleared a slight overdraw after invoiceDate (e.g. Receipt #244 ₹3,40,000 + Receipt #577 ₹521).
      const topUps = (advanceTopUps.get(advance.key) ?? []).filter((t) => t.receiptGuid !== advance.payment.receiptGuid);
      const preLegs = [advance.payment, ...topUps.filter((t) => t.receiptDate <= invoice.voucherDate)]
        .sort((a, b) => a.receiptDate.localeCompare(b.receiptDate));
      const postLegs = topUps.filter((t) => t.receiptDate > invoice.voucherDate)
        .sort((a, b) => a.receiptDate.localeCompare(b.receiptDate));
      const preTotal = preLegs.reduce((sum, leg) => sum.plus(new Decimal(leg.allocatedAmount || 0).abs()), new Decimal(0));
      if (preTotal.gte(advance.total)) {
        emitLegs(invoice, draw, preLegs, advance.total);
        continue;
      }
      const postTotal = postLegs.reduce((sum, leg) => sum.plus(new Decimal(leg.allocatedAmount || 0).abs()), new Decimal(0));
      if (postTotal.gt(0) && preTotal.plus(postTotal).gte(advance.total)) {
        emitLegs(invoice, draw, [...preLegs, ...postLegs], advance.total);
        continue;
      }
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
