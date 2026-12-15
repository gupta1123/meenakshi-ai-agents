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

export function salesOnAccountDebit(voucher, customerId, customers) {
  return (voucher.billAllocations ?? [])
    .filter(a => a.allocationType === "on_account"
      && String(a.sourcePayload?.rawAmount || "").trim().startsWith("-")
      && allocationCustomer(a, voucher, customers)?.customerId === customerId)
    .reduce((sum, a) => sum.plus(new Decimal(a.allocatedAmount || 0).abs()), new Decimal(0))
    .toFixed();
}

export function matchPayments(invoices, allocations, unresolvedInvoices = new Set()) {
  const matchInvoice = invoiceMatcher(invoices);
  const payments = new Map();
  // Map refKey -> Map<receiptGuid, mergedPayment> so monthly receipt-number collisions
  // across non-overlapping dates (e.g. Opening Advance "360" on Apr 1 vs Receipt #360 in Jun)
  // resolve cleanly in chronological epochs while simultaneously-live colliding refs stay ambiguous.
  const advanceSources = new Map();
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
      if (!advanceSources.has(key)) advanceSources.set(key, new Map());
      const byGuid = advanceSources.get(key);
      const existing = byGuid.get(payment.receiptGuid);
      if (existing) {
        // Multiple split New Ref / Advance lines inside the SAME voucher belong to one advance.
        byGuid.set(payment.receiptGuid, {
          ...existing,
          allocatedAmount: new Decimal(existing.allocatedAmount).plus(payment.allocatedAmount).toFixed(),
        });
      } else {
        byGuid.set(payment.receiptGuid, payment);
      }
    }
  }
  const drawsByKey = new Map();
  for (const invoice of invoices) {
    for (const draw of invoice.advanceDraws || []) {
      const key = refKey(invoice.customerId, draw.billReference);
      if (!drawsByKey.has(key)) drawsByKey.set(key, []);
      drawsByKey.get(key).push({ invoice, draw });
    }
  }
  const consumedBySource = new Map();
  const markConsumed = (receiptGuid, key, amount) => {
    const ck = `${receiptGuid}|${key}`;
    consumedBySource.set(ck, (consumedBySource.get(ck) ?? new Decimal(0)).plus(amount));
  };
  // Allocate a chronological list of funding legs FIFO across one or more draws.
  const allocateFifo = (draws, legs, key) => {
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
        markConsumed(current.leg.receiptGuid, key, take);
        current.left = current.left.minus(take);
        remaining = remaining.minus(take);
        partIdx += 1;
        if (current.left.lte(0)) legIdx += 1;
      }
    }
  };

  const resolveSingleSource = (key, sourcePayment, rawDraws, topUpCandidates) => {
    const orderedDraws = rawDraws
      .filter(({ invoice }) => sourcePayment.receiptDate <= invoice.voucherDate)
      .sort((a, b) => a.invoice.voucherDate.localeCompare(b.invoice.voucherDate));
    if (!orderedDraws.length) return;
    const drawTotal = orderedDraws.reduce((sum, d) => sum.plus(new Decimal(d.draw.allocatedAmount || 0).abs()), new Decimal(0));
    const sourceAmt = new Decimal(sourcePayment.allocatedAmount || 0).abs();
    if (drawTotal.gt(sourceAmt)) {
      // Check if this advance ref was opened under one invoice's own voucher number
      // (e.g. Phoenix & Co Receipt #731 New Ref "MUI/25-26/4591" ₹18L). That invoice
      // always receives its own originating receipt; if later bills also reuse that
      // reference, match any excess post-settlement Agst Ref receipts on that ref FIFO.
      const ownMatches = matchInvoice(sourcePayment, { customerId: sourcePayment.customerId });
      const ownInvoice = ownMatches.length === 1
        && sourcePayment.billReference.trim().toLowerCase() === ownMatches[0].voucherNumber?.trim().toLowerCase()
        ? ownMatches[0] : null;
      const ownDraw = ownInvoice ? orderedDraws.find((d) => d.invoice === ownInvoice) : null;
      if (ownDraw) {
        const ownTake = Decimal.min(new Decimal(ownDraw.draw.allocatedAmount || 0).abs(), sourceAmt);
        append(ownInvoice, {
          ...sourcePayment,
          allocationKey: ownDraw.draw.allocationKey,
          allocatedAmount: ownTake.toFixed(),
          allocationType: "agst_ref",
          targetVoucherGuid: ownInvoice.tallyGuid,
        });
        markConsumed(sourcePayment.receiptGuid, key, ownTake);
        const otherDraws = orderedDraws.filter((d) => d !== ownDraw);
        if (otherDraws.length > 0) {
          const otherTotal = otherDraws.reduce((sum, d) => sum.plus(new Decimal(d.draw.allocatedAmount || 0).abs()), new Decimal(0));
          const ownPayments = (payments.get(ownInvoice.tallyGuid) ?? []).slice();
          const directReceipts = ownPayments
            .filter((p) => p.receiptGuid !== sourcePayment.receiptGuid && !p.isDebit)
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
            allocateFifo(otherDraws, reusedReceipts, key);
          } else {
            for (const { invoice } of otherDraws) unresolvedInvoices.add(invoice.tallyGuid);
          }
        }
        return;
      }
      // General bill-reference credit pool: combine originating advance + all non-invoice
      // Agst Ref top-ups (Receipts & Credit Notes like AKS CN #38) chronologically FIFO.
      const topUps = topUpCandidates.filter((t) => t.receiptGuid !== sourcePayment.receiptGuid);
      const allLegs = [sourcePayment, ...topUps].sort((a, b) => a.receiptDate.localeCompare(b.receiptDate));
      const poolTotal = allLegs.reduce((sum, leg) => sum.plus(new Decimal(leg.allocatedAmount || 0).abs()), new Decimal(0));
      if (poolTotal.gte(drawTotal)) {
        allocateFifo(orderedDraws, allLegs, key);
        return;
      }
      if (orderedDraws.length !== 1) {
        for (const { invoice } of orderedDraws) unresolvedInvoices.add(invoice.tallyGuid);
        return;
      }
      const { invoice, draw } = orderedDraws[0];
      if (invoice.advanceDraws.length !== 1 || sourcePayment.targetVoucherGuid && sourcePayment.targetVoucherGuid !== invoice.tallyGuid) {
        unresolvedInvoices.add(invoice.tallyGuid);
        return;
      }
      const reference = draw.billReference.trim().toLowerCase();
      const journals = (payments.get(invoice.tallyGuid) ?? []).filter(payment =>
        /journal/i.test(payment.receiptType ?? "") &&
        payment.billReference?.trim().toLowerCase() === reference);
      const settled = journals.reduce((sum, journal) => sum.plus(journal.allocatedAmount), sourceAmt);
      if (!settled.equals(drawTotal)) {
        unresolvedInvoices.add(invoice.tallyGuid);
        return;
      }
      append(invoice, { ...sourcePayment, allocationKey: draw.allocationKey,
        allocationType: "agst_ref", targetVoucherGuid: invoice.tallyGuid });
      markConsumed(sourcePayment.receiptGuid, key, sourceAmt);
      return;
    }
    for (const { invoice, draw } of orderedDraws) {
      const amt = new Decimal(draw.allocatedAmount || 0).abs();
      append(invoice, { ...sourcePayment, allocationKey: draw.allocationKey, allocatedAmount: draw.allocatedAmount,
        allocationType: "agst_ref", targetVoucherGuid: invoice.tallyGuid });
      markConsumed(sourcePayment.receiptGuid, key, amt);
    }
  };

  for (const [key, byGuid] of advanceSources.entries()) {
    const sources = [...byGuid.values()].sort((a, b) => a.receiptDate.localeCompare(b.receiptDate) || String(a.receiptGuid).localeCompare(String(b.receiptGuid)));
    const allDraws = drawsByKey.get(key) ?? [];
    if (!allDraws.length) continue;
    const allTopUps = advanceTopUps.get(key) ?? [];
    if (sources.length === 1) {
      resolveSingleSource(key, sources[0], allDraws, allTopUps);
      continue;
    }
    // Multiple advance vouchers share the same short ref (e.g. Tally monthly receipt numbers).
    // Group chronologically by receiptDate into disjoint epochs: an epoch with a single live
    // source (and zero unconsumed carry-over from prior epochs) is unambiguous; whenever >= 2
    // sources are simultaneously live, mark those draws unresolved to prevent double-counting.
    const epochs = [];
    for (const src of sources) {
      const last = epochs.at(-1);
      if (last && last.date === src.receiptDate) last.items.push(src);
      else epochs.push({ date: src.receiptDate, items: [src] });
    }
    let carryOver = new Decimal(0);
    let poisoned = false;
    for (let i = 0; i < epochs.length; i += 1) {
      const epoch = epochs[i];
      const nextDate = epochs[i + 1]?.date ?? "9999-12-31";
      const epochDraws = allDraws
        .filter((d) => d.invoice.voucherDate >= epoch.date && d.invoice.voucherDate < nextDate)
        .sort((a, b) => a.invoice.voucherDate.localeCompare(b.invoice.voucherDate));
      if (poisoned || epoch.items.length > 1 || carryOver.gt("0.01")) {
        poisoned = true;
        for (const { invoice } of epochDraws) unresolvedInvoices.add(invoice.tallyGuid);
        continue;
      }
      const src = epoch.items[0];
      const epochTopUps = allTopUps.filter((t) => t.receiptGuid !== src.receiptGuid && t.receiptDate >= epoch.date && t.receiptDate < nextDate);
      const poolTotal = [src, ...epochTopUps].reduce((sum, leg) => sum.plus(new Decimal(leg.allocatedAmount || 0).abs()), new Decimal(0));
      const drawTotal = epochDraws.reduce((sum, d) => sum.plus(new Decimal(d.draw.allocatedAmount || 0).abs()), new Decimal(0));
      if (!epochDraws.length) {
        carryOver = poolTotal;
        continue;
      }
      resolveSingleSource(key, src, epochDraws, epochTopUps);
      carryOver = Decimal.max(poolTotal.minus(drawTotal), 0);
    }
  }

  // On Account split on Sales invoice: when a Sales voucher put part of its total into
  // On Account (reducing its New Ref amount), Tally caps the paying Receipt's Agst Ref at
  // the smaller New Ref and drops the remainder of the SAME Receipt into an unconsumed
  // New Ref / Advance. Apply that unconsumed same-receipt excess (up to salesOnAccountDebit)
  // so full next-day payments are not misclassified as partly_paid.
  const unconsumedByReceipt = new Map();
  for (const [key, byGuid] of advanceSources.entries()) {
    for (const src of byGuid.values()) {
      if (src.isCreditNote) continue;
      const used = consumedBySource.get(`${src.receiptGuid}|${key}`) ?? new Decimal(0);
      const left = new Decimal(src.allocatedAmount || 0).abs().minus(used);
      if (left.gt("0.01")) {
        if (!unconsumedByReceipt.has(src.receiptGuid)) unconsumedByReceipt.set(src.receiptGuid, []);
        unconsumedByReceipt.get(src.receiptGuid).push({ leg: src, left });
      }
    }
  }
  for (const invoice of invoices) {
    let remainingOnAccount = new Decimal(invoice.onAccountDebit || 0).abs();
    if (remainingOnAccount.lte("0.01")) continue;
    const directReceipts = [...new Set(
      (payments.get(invoice.tallyGuid) ?? [])
        .filter((p) => !p.isDebit && !p.isCreditNote && p.receiptGuid)
        .sort((a, b) => a.receiptDate.localeCompare(b.receiptDate))
        .map((p) => p.receiptGuid),
    )];
    for (const receiptGuid of directReceipts) {
      if (remainingOnAccount.lte("0.01")) break;
      const pool = (unconsumedByReceipt.get(receiptGuid) ?? []).filter((e) => e.leg.customerId === invoice.customerId);
      for (const entry of pool) {
        if (remainingOnAccount.lte("0.01")) break;
        if (entry.left.lte("0.01")) continue;
        const take = Decimal.min(remainingOnAccount, entry.left);
        append(invoice, {
          ...entry.leg,
          allocationKey: `${entry.leg.allocationKey}:onacct:${invoice.tallyGuid}`,
          allocatedAmount: take.toFixed(),
          allocationType: "agst_ref",
          targetVoucherGuid: invoice.tallyGuid,
        });
        entry.left = entry.left.minus(take);
        remainingOnAccount = remainingOnAccount.minus(take);
      }
    }
  }
  return payments;
}
