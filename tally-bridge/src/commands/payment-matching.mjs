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
    // Credit Notes contribute positive New Ref / Advance balances that a later invoice
    // draws against, and positive non-invoice Agst Ref lines that top up an existing
    // advance ref (e.g. AKS Traders CN #38 Agst Ref "183"). Invoice-targeting Agst Ref
    // Credit Notes are ignored in matchPayments() and handled by matchCreditNotes().
    if (isCreditNote) {
      if (isDebit || !["advance", "new_ref", "agst_ref"].includes(allocation.allocationType) || !allocation.billReference) return [];
    } else if (isDebit && (journal || allocation.allocationType !== "agst_ref")) {
      return [];
    }
    const creditOffset = offsetsByCustomer.get(owner.customerId);
    const hasOffset = Boolean(!isDebit && creditOffset && creditOffset.gt(0));
    return [{ customerId: owner.customerId, allocationKey: allocation.allocationKey, receiptGuid: voucher.guid,
      receiptNumber: voucher.voucherNumber || null, receiptType: voucher.voucherTypeName || null, receiptDate: voucher.voucherDate,
      billReference: allocation.billReference || null, targetVoucherGuid: allocation.targetVoucherGuid || null,
      targetVoucherNumber: allocation.targetVoucherNumber || null, allocationType: allocation.allocationType, allocatedAmount: allocation.allocatedAmount,
      ...(isCreditNote ? { isCreditNote: true } : {}),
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
      if (payment.isCreditNote) {
        // Only non-invoice Agst Ref Credit Notes top up an advance ref; invoice-linked
        // Credit Notes are matched separately by matchCreditNotes().
        if (matches.length === 0 && !payment.isDebit && payment.billReference) {
          const key = refKey(payment.customerId, payment.billReference);
          if (!advanceTopUps.has(key)) advanceTopUps.set(key, []);
          advanceTopUps.get(key).push(payment);
        }
      } else if (matches.length === 1) {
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
  // Allocate a chronological list of funding legs FIFO across one or more draws.
  const allocateFifo = (draws, legs) => {
    const queue = legs.map((leg) => ({ leg, left: new Decimal(leg.allocatedAmount || 0).abs() }));
    let legIdx = 0;
    for (const { invoice, draw } of draws) {
      let remaining = new Decimal(draw.allocatedAmount || 0).abs();
      let partIdx = 0;
      while (remaining.gt(0) && legIdx < queue.length) {
        const current = queue[legIdx];
        if (current.left.lte(0)) { legIdx += 1; continue; }
        const take = Decimal.min(remaining, current.left);
        append(invoice, {
          ...current.leg,
          allocationKey: partIdx === 0 ? draw.allocationKey : `${draw.allocationKey}:topup:${partIdx}`,
          allocatedAmount: take.toFixed(),
          allocationType: "agst_ref",
          targetVoucherGuid: invoice.tallyGuid,
        });
        current.left = current.left.minus(take);
        remaining = remaining.minus(take);
        partIdx += 1;
        if (current.left.lte(0)) legIdx += 1;
      }
    }
  };
  for (const advance of advances.values()) {
    if (!advance) continue;
    const orderedDraws = [...advance.draws].sort((a, b) => a.invoice.voucherDate.localeCompare(b.invoice.voucherDate));
    if (advance.total.gt(advance.payment.allocatedAmount)) {
      // Check if this advance ref was opened under one invoice's own voucher number
      // (e.g. Phoenix & Co Receipt #731 New Ref "MUI/25-26/4591" ₹18L). That invoice
      // always receives its own originating receipt; if later bills also reuse that
      // reference, match any excess post-settlement Agst Ref receipts on that ref FIFO.
      const ownMatches = matchInvoice(advance.payment, { customerId: advance.payment.customerId });
      const ownInvoice = ownMatches.length === 1
        && advance.payment.billReference.trim().toLowerCase() === ownMatches[0].voucherNumber?.trim().toLowerCase()
        ? ownMatches[0] : null;
      const ownDraw = ownInvoice ? orderedDraws.find((d) => d.invoice === ownInvoice) : null;
      if (ownDraw) {
        const ownTake = Decimal.min(new Decimal(ownDraw.draw.allocatedAmount || 0).abs(), new Decimal(advance.payment.allocatedAmount || 0).abs());
        append(ownInvoice, {
          ...advance.payment,
          allocationKey: ownDraw.draw.allocationKey,
          allocatedAmount: ownTake.toFixed(),
          allocationType: "agst_ref",
          targetVoucherGuid: ownInvoice.tallyGuid,
        });
        const otherDraws = orderedDraws.filter((d) => d !== ownDraw);
        if (otherDraws.length > 0) {
          const otherTotal = otherDraws.reduce((sum, d) => sum.plus(new Decimal(d.draw.allocatedAmount || 0).abs()), new Decimal(0));
          const ownPayments = (payments.get(ownInvoice.tallyGuid) ?? []).slice();
          const directReceipts = ownPayments
            .filter((p) => p.receiptGuid !== advance.payment.receiptGuid && !p.isDebit)
            .sort((a, b) => a.receiptDate.localeCompare(b.receiptDate));
          let running = ownTake;
          const reusedReceipts = [];
          for (const rec of directReceipts) {
            const amt = new Decimal(rec.allocatedAmount || 0).abs();
            if (running.plus(amt).gt(new Decimal(ownDraw.draw.allocatedAmount || 0).abs().plus("0.01"))) {
              reusedReceipts.push(rec);
            } else {
              running = running.plus(amt);
            }
          }
          const reusedTotal = reusedReceipts.reduce((sum, r) => sum.plus(new Decimal(r.allocatedAmount || 0).abs()), new Decimal(0));
          if (reusedTotal.gt(0) && reusedTotal.minus(otherTotal).abs().lte("1")) {
            const reusedSet = new Set(reusedReceipts);
            payments.set(ownInvoice.tallyGuid, ownPayments.filter((p) => !reusedSet.has(p)));
            allocateFifo(otherDraws, reusedReceipts);
          } else {
            for (const { invoice } of otherDraws) unresolvedInvoices.add(invoice.tallyGuid);
          }
        }
        continue;
      }
      // General bill-reference credit pool: combine originating advance + all non-invoice
      // Agst Ref top-ups (Receipts & Credit Notes like AKS CN #38) chronologically FIFO.
      const topUps = (advanceTopUps.get(advance.key) ?? []).filter((t) => t.receiptGuid !== advance.payment.receiptGuid);
      const allLegs = [advance.payment, ...topUps].sort((a, b) => a.receiptDate.localeCompare(b.receiptDate));
      const poolTotal = allLegs.reduce((sum, leg) => sum.plus(new Decimal(leg.allocatedAmount || 0).abs()), new Decimal(0));
      if (poolTotal.gte(advance.total)) {
        allocateFifo(orderedDraws, allLegs);
        continue;
      }
      if (orderedDraws.length !== 1) {
        for (const { invoice } of orderedDraws) unresolvedInvoices.add(invoice.tallyGuid);
        continue;
      }
      const { invoice, draw } = orderedDraws[0];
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
    for (const { invoice, draw } of orderedDraws) {
      append(invoice, { ...advance.payment, allocationKey: draw.allocationKey, allocatedAmount: draw.allocatedAmount,
        allocationType: "agst_ref", targetVoucherGuid: invoice.tallyGuid });
    }
  }
  return payments;
}
