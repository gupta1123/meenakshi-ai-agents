import { createHash } from "node:crypto";
import Decimal from "decimal.js";

export const CREDIT_NOTE_MATCHING_VERSION = 2;
export const normalized = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const cashDiscount = /\bcash\s*discount\b|\bc\s*\.?\s*d\.?\b/i;
const todDiscount = /\bturnover\s*discount\b|\btod\b/i;
const otherDiscount = /\b(?:turnover|trade|quantity|quality)\s*discount\b|\b(?:tod|rate\s*(?:diff(?:erence|ernece|rence)?|adjustment)|price\s*(?:diff(?:erence|ernece|rence)?|adjustment)|difference\s+size|size\s+diff(?:erence|ernece|rence)?|shortage|damage|rebate)\b/i;
const implicitCashDiscount = /\bdiscount\s*(?:al+owed|issued)\b|\btwds\.?\s*discount\b/i;
const perTonneRateFormula = /\(\s*\d+(?:\.\d+)?\s*(?:mts?|tons?|t)?\s*[x×@*]\s*(?:rs\.?\s*)?\d+/i;
const genericAdjustmentWord = /\badjustment\b/i;

export function narratedRateFormula(text) {
  const match = /\(\s*(\d+(?:\.\d+)?)\s*(?:mts?|tons?|t)?\s*[x×@*]\s*(?:rs\.?\s*)?(\d[\d,]*(?:\.\d+)?)/i.exec(String(text ?? ""));
  if (!match) return null;
  return { tonnes: new Decimal(match[1]), rate: new Decimal(match[2].replaceAll(",", "")) };
}

function indianFyYear(isoDate) {
  const [year, month] = String(isoDate ?? "").split("-").map(Number);
  if (!Number.isInteger(year) || !Number.isInteger(month)) return null;
  return month >= 4 ? year : year - 1;
}
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const identity = (guid, name, customer) => guid && customer.tallyLedgerGuid
  ? normalized(guid) === normalized(customer.tallyLedgerGuid)
  : Boolean(name && normalized(name) === normalized(customer.ledgerName));

export function isTodCreditNote(note) {
  if (note.voucherKind === "sales_return") return false;
  const words = [note.narration, ...(note.sourcePayload?.ledgerEntries ?? []).filter((entry) => new Decimal(entry.amount || 0).lt(0)).map((entry) => entry.ledgerName)].join(" ");
  return todDiscount.test(words) && !cashDiscount.test(words);
}

/** Parse a quarter/month range like "Apr - Jun' 25", "July'-Sep' 25", "Oct-25 to Dec-25", or "Jan'26 to Mar'26" from a TOD Credit Note narration. */
export function parseTodPeriod(narration) {
  const text = String(narration ?? "");
  const match = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*(?:['’-]?\s*(\d{2,4})|['’])?\s*(?:-|–|—|\bto\b)\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*['’-]?\s*(\d{2,4})\b/i.exec(text);
  if (!match) return null;
  const startMonth = MONTH_NUM[match[1].toLowerCase().slice(0, 3)];
  const endMonth = MONTH_NUM[match[3].toLowerCase().slice(0, 3)];
  if (!startMonth || !endMonth) return null;
  const toFullYear = (raw) => {
    const n = Number(raw);
    return raw.length === 2 ? 2000 + n : n;
  };
  const endYear = toFullYear(match[4]);
  const startYear = match[2] ? toFullYear(match[2]) : (startMonth <= endMonth ? endYear : endYear - 1);
  const lastDay = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
  const pad = (n) => String(n).padStart(2, "0");
  return {
    periodStart: `${startYear}-${pad(startMonth)}-01`,
    periodEnd: `${endYear}-${pad(endMonth)}-${pad(lastDay)}`,
  };
}

export function customerForVoucher(voucher, customers) {
  const direct = customers.filter((customer) => identity(voucher.partyLedgerGuid, voucher.partyLedgerName, customer));
  if (direct.length === 1) return direct[0];
  // A known party header must not be replaced by a different ledger in the voucher.
  if (voucher.partyLedgerName || voucher.partyLedgerGuid) return null;
  const found = customers.filter((customer) => (voucher.sourcePayload?.ledgerEntries ?? []).some((entry) => identity(entry.ledgerGuid, entry.ledgerName, customer)));
  return found.length === 1 ? found[0] : null;
}

export function allocationCustomer(allocation, voucher, customers) {
  if (allocation.ledgerGuid || allocation.ledgerName) {
    const found = customers.filter((customer) => identity(allocation.ledgerGuid, allocation.ledgerName, customer));
    return found.length === 1 ? found[0] : null;
  }
  return customerForVoucher(voucher, customers);
}

/** Keep only the fields needed to resume/link a note, not raw XML or inventory. */
export function creditNoteEvidence(voucher) {
  return { guid: voucher.guid, voucherNumber: voucher.voucherNumber, voucherDate: voucher.voucherDate, voucherKind: voucher.voucherKind, status: voucher.status, partyLedgerName: voucher.partyLedgerName, partyLedgerGuid: voucher.partyLedgerGuid, grossAmount: voucher.grossAmount, narration: voucher.narration, billAllocations: voucher.billAllocations, sourcePayload: { ledgerEntries: voucher.sourcePayload?.ledgerEntries ?? [] } };
}

export function creditNotePurpose(note) {
  if (note.voucherKind === "sales_return") return "sales_return";
  // Only the debit/expense side identifies the discount purpose. A customer's
  // name (for example "CD Traders") is not evidence of Cash Discount.
  const words = [note.narration, ...(note.sourcePayload?.ledgerEntries ?? []).filter((entry) => new Decimal(entry.amount || 0).lt(0)).map((entry) => entry.ledgerName)].join(" ");
  const cd = cashDiscount.test(words), other = otherDiscount.test(words);
  if (cd && !other) return "cash_discount";
  if (other && !cd) return "adjustment";
  // Meenakshi routinely narrates Cash Discount Credit Notes as "Discount allowed" /
  // "discount issued" / "twds Discount" alongside explicit bill serials (B.No. ...)
  // or a per-MT formula like "(10.020 x 500)". Generic "Discount adjustment" stays unclear.
  const narration = String(note.narration ?? "");
  if (!other && !genericAdjustmentWord.test(narration) && implicitCashDiscount.test(narration)
      && (narratedBillSerials(narration).size > 0 || perTonneRateFormula.test(narration))) {
    return "cash_discount";
  }
  return "unclear";
}

function containsReference(text, reference) {
  const escaped = String(reference).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A complete identifier, never INV/1 matching INV/10 or INV/1/2027.
  return reference && new RegExp(`(^|[^a-z0-9/\\-])${escaped}(?=$|[^a-z0-9/\\-])`, "i").test(text);
}

/** Customer-scoped bill references; a target GUID is authoritative if present. */
export function invoiceMatcher(invoices) {
  const guids = new Map(invoices.map((invoice) => [normalized(invoice.tallyGuid), invoice]));
  const byReference = new Map();
  for (const invoice of invoices) for (const reference of new Set([invoice.voucherNumber, ...(invoice.billReferences ?? [])].map(normalized).filter(Boolean))) {
    const key = `${invoice.customerId}|${reference}`;
    byReference.set(key, [...(byReference.get(key) ?? []), invoice]);
  }
  return (allocation, customer) => {
    if (!customer) return [];
    if (allocation.targetVoucherGuid) {
      const invoice = guids.get(normalized(allocation.targetVoucherGuid));
      return invoice?.customerId === customer.customerId ? [invoice] : [];
    }
    // Tally's BillAllocations.VoucherNumber can be the *source* receipt/note
    // number. Only NAME (the bill reference) identifies the target invoice.
    return byReference.get(`${customer.customerId}|${normalized(allocation.billReference)}`) ?? [];
  };
}

// Strip leading zeros on numeric bill serials so "B.No.010" matches "MUI/25-26/0010"
// and "B.No.668" matches "MUI/26-27/0668" without ever matching "10" to "100".
const normalizeSerial = (value) => String(value ?? "").trim().replace(/^0+(?=\d)/, "");

// Tally users sometimes name full invoice numbers by just their serial after
// "B.No." / "Bill No.", including short hyphenated ranges like "254-256".
// Read only the labelled list, never quantities, rates, or FY pairs like "25-26".
export function narratedBillSerials(text) {
  const serials = new Set();
  // Bill lists are sometimes typed with dots ("3585.3787"); dates and tonnages are not.
  const typed = String(text ?? "").replace(/(\d{3,5})\.(?=\d{3,5}(?!\d|\.\d|\s*(?:mt|[x×@*])))/gi, "$1, ");
  const item = "\\d+(?:\\s*-\\s*\\d+)?(?![\\w/-]|\\.\\d)";
  const lists = new RegExp(`\\b(?:b(?:ill)?\\.?\\s*nos?\\.?|invoices?(?:\\s+nos?\\.?)?|bills?)\\s*[:#.-]?\\s*(${item}(?:\\s*(?:,|&|\\band\\b)\\s*${item})*)`, "gi");
  for (const list of typed.matchAll(lists)) {
    for (const part of list[1].split(/\s*(?:,|&|\band\b)\s*/i)) {
      const range = /^(\d+)\s*-\s*(\d+)$/.exec(part.trim());
      if (range) {
        const [, rawStart, rawEnd] = range;
        const start = Number(rawStart);
        const end = Number(rawEnd);
        const looksLikeFy = rawStart.length === 2 && rawEnd.length === 2 && start >= 20 && start <= 35 && end === start + 1;
        if (!looksLikeFy && start < end && end - start <= 25) {
          for (let n = start; n <= end; n += 1) serials.add(normalizeSerial(String(n)));
        } else {
          serials.add(normalizeSerial(rawStart));
          serials.add(normalizeSerial(rawEnd));
        }
      } else {
        const digits = part.match(/\d+/);
        if (digits) serials.add(normalizeSerial(digits[0]));
      }
    }
  }
  return serials;
}

function invoiceMatchesNarration(invoice, narration, serials) {
  const refs = [invoice.tallyGuid, invoice.voucherNumber, ...(invoice.billReferences ?? [])].filter(Boolean);
  return refs.some((ref) => {
    const tail = String(ref).split("/").pop();
    if (/^\d+$/.test(tail) && serials.has(normalizeSerial(tail))) return true;
    return !/^\d+$/.test(ref) && containsReference(narration, ref);
  });
}

const NARRATED_ONLY = "Cash Discount Credit Note names this invoice but allocates its amount to other bills. Review before issuing another credit.";
const SEVERAL_NAMED = "Credit Note names more than one invoice without bill allocations.";
const NO_CLEAR_LINK = "Cash Discount Credit Note has no clear invoice link.";

/**
 * The invoices a Cash Discount narration lists. The evaluator compares their
 * combined discount with the note total; an ambiguous serial rules that out.
 */
function narratedInvoices(note, customers, byCustomer) {
  const customer = customerForVoucher(note, customers);
  const serials = narratedBillSerials(note.narration);
  const named = (byCustomer.get(customer?.customerId) ?? []).filter((invoice) => invoice.voucherDate <= note.voucherDate && invoiceMatchesNarration(invoice, note.narration ?? "", serials));
  const tails = named.map((invoice) => normalizeSerial(String(invoice.voucherNumber ?? invoice.tallyGuid).split("/").pop()));
  return new Set(new Set(tails).size === tails.length ? named.map((invoice) => invoice.tallyGuid) : []);
}

/** Allocations establish amounts. Additional narrated invoices can require review. */
export function matchCreditNotes(invoices, notes, customers, options = {}) {
  const matchInvoice = invoiceMatcher(invoices);
  const result = new Map(invoices.map((invoice) => [invoice.tallyGuid, []]));
  const byCustomer = new Map();
  for (const invoice of invoices) byCustomer.set(invoice.customerId, [...(byCustomer.get(invoice.customerId) ?? []), invoice]);
  // Optional index of originating advance dates (for CNs that transfer a prior advance onto a bill).
  const advanceDateByKey = new Map();
  for (const alloc of options.allocations ?? []) {
    if (["advance", "new_ref"].includes(alloc?.allocationType) && alloc.billReference && alloc.receiptDate) {
      const key = `${alloc.customerId}|${normalized(alloc.billReference)}`;
      if (!advanceDateByKey.has(key) || alloc.receiptDate < advanceDateByKey.get(key)) {
        advanceDateByKey.set(key, alloc.receiptDate);
      }
    }
  }
  const transferPayments = Array.isArray(options.transferPayments) ? options.transferPayments : null;
  const seen = new Set();
  for (const note of notes) {
    if (!note.guid || seen.has(note.guid) || note.status !== "posted") continue;
    seen.add(note.guid);
    const purpose = creditNotePurpose(note);
    const matched = new Map();
    const add = (invoice, amount, matchedBy, reviewReason = null) => {
      const current = matched.get(invoice.tallyGuid);
      matched.set(invoice.tallyGuid, { invoice, amount: new Decimal(current?.amount ?? 0).plus(amount).toFixed(), matchedBy, reviewReason: reviewReason || current?.reviewReason || null });
    };
    const allocations = (note.billAllocations ?? []).filter((allocation) => allocation.allocationType === "agst_ref");
    const customerCredits = (note.sourcePayload?.ledgerEntries ?? []).reduce((sum, entry) => sum.plus(Decimal.max(new Decimal(entry.amount || 0), 0)), new Decimal(0));
    const noteLimit = Decimal.max(new Decimal(note.grossAmount || 0).abs(), customerCredits);
    let transferOutTotal = new Decimal(0);
    let signedAllocTotal = new Decimal(0);
    const negativeRefs = [];
    for (const allocation of allocations) {
      const amount = new Decimal(allocation.allocatedAmount || 0).abs();
      const negative = String(allocation.sourcePayload?.rawAmount ?? "").startsWith("-");
      if (negative) {
        transferOutTotal = transferOutTotal.plus(amount);
        signedAllocTotal = signedAllocTotal.minus(amount);
        const owner = allocationCustomer(allocation, note, customers);
        if (owner && allocation.billReference) negativeRefs.push({ customerId: owner.customerId, billReference: allocation.billReference, amount });
      } else {
        signedAllocTotal = signedAllocTotal.plus(amount);
      }
    }
    // Accountants frequently use a Credit Note voucher to also transfer an earlier advance,
    // excess bill credit, or On Account offset (-X on an old ref or On Account, +(X+CN) on bills,
    // net = CN total — e.g. Vetri CN #2, Sri Muthammal CN #209, Sri Arumuga CN #229).
    let nonAgstSignedTotal = new Decimal(0);
    let negativeOnAccountTotal = new Decimal(0);
    for (const allocation of note.billAllocations ?? []) {
      if (allocation.allocationType === "agst_ref") continue;
      const amount = new Decimal(allocation.allocatedAmount || 0).abs();
      const negative = String(allocation.sourcePayload?.rawAmount ?? "").startsWith("-");
      if (negative) {
        nonAgstSignedTotal = nonAgstSignedTotal.minus(amount);
        if (allocation.allocationType === "on_account") negativeOnAccountTotal = negativeOnAccountTotal.plus(amount);
      } else {
        nonAgstSignedTotal = nonAgstSignedTotal.plus(amount);
      }
    }
    const signedBillTotal = signedAllocTotal.plus(nonAgstSignedTotal);
    const hasReconciledTransfers = (transferOutTotal.gt(0) || negativeOnAccountTotal.gt(0))
      && signedBillTotal.lte(noteLimit.plus("0.01")) && signedBillTotal.gte(0);
    const noteNarration = note.narration ?? "";
    const noteSerials = narratedBillSerials(noteNarration);
    const positiveMatchedGuids = new Set();
    for (const allocation of allocations) {
      const customer = allocationCustomer(allocation, note, customers);
      const matches = matchInvoice(allocation, customer);
      const amount = new Decimal(allocation.allocatedAmount || 0).abs();
      const negative = String(allocation.sourcePayload?.rawAmount ?? "").startsWith("-");
      for (const invoice of matches) {
        const early = note.voucherDate < invoice.voucherDate;
        if (negative) {
          // On a reconciled transfer CN (e.g. shifting prior credit out of an old bill),
          // only flag the source bill if this is a Cash Discount CN that names it in narration.
          if (hasReconciledTransfers && (purpose !== "cash_discount" || !invoiceMatchesNarration(invoice, noteNarration, noteSerials))) {
            continue;
          }
          add(invoice, 0, allocation.targetVoucherGuid ? "invoice_guid" : "bill_reference", "Credit Note reverses a customer credit; review its allocation.");
          continue;
        }
        if (matches.length === 1 && !early) positiveMatchedGuids.add(invoice.tallyGuid);
        add(invoice, matches.length === 1 && !early ? amount : 0, allocation.targetVoucherGuid ? "invoice_guid" : "bill_reference", early ? "Credit Note is dated before the linked invoice; review the adjustment." : matches.length > 1 ? "Bill reference identifies more than one invoice." : null);
      }
    }
    // Single-invoice reconciled transfer CN (e.g. CN ₹4,025 + ₹5,00,000 advance transfer = ₹5,04,025 on bill):
    // cap the CN discount at noteLimit and emit the excess transfer as a payment settlement.
    if (hasReconciledTransfers && positiveMatchedGuids.size === 1) {
      const [onlyGuid] = positiveMatchedGuids;
      const entry = matched.get(onlyGuid);
      if (entry && new Decimal(entry.amount).gt(noteLimit.plus("0.01"))) {
        const transferAmount = new Decimal(entry.amount).minus(noteLimit);
        entry.amount = noteLimit.toFixed();
        if (transferPayments && transferAmount.gt(0)) {
          // Use originating advance date if every negative transfer ref resolves to a pre-invoice advance; else CN date.
          const resolvedDates = negativeRefs
            .map((ref) => advanceDateByKey.get(`${ref.customerId}|${normalized(ref.billReference)}`))
            .filter(Boolean);
          const allFromAdvances = negativeRefs.length > 0 && resolvedDates.length === negativeRefs.length
            && resolvedDates.every((d) => d <= entry.invoice.voucherDate);
          const transferDate = allFromAdvances ? resolvedDates.sort().at(-1) : note.voucherDate;
          transferPayments.push({
            invoiceGuid: onlyGuid,
            customerId: entry.invoice.customerId,
            allocationKey: `${note.guid}:cn-transfer:${onlyGuid}`,
            receiptGuid: note.guid,
            receiptNumber: note.voucherNumber || null,
            receiptType: allFromAdvances ? "Advance Transfer" : "Credit Note Transfer",
            receiptDate: transferDate,
            billReference: entry.invoice.voucherNumber || null,
            targetVoucherGuid: onlyGuid,
            targetVoucherNumber: entry.invoice.voucherNumber || null,
            allocationType: "agst_ref",
            allocatedAmount: transferAmount.toFixed(),
          });
        }
      }
    }
    // The note lists bill numbers and none is this customer's: usually last or
    // next year's bills. The evaluator then holds only an invoice it could be.
    let otherBills = false;
    if (!allocations.length && purpose === "cash_discount") {
      const customer = customerForVoucher(note, customers);
      const narration = note.narration ?? "";
      const serials = narratedBillSerials(narration);
      const possible = (byCustomer.get(customer?.customerId) ?? []).filter((invoice) => invoice.voucherDate <= note.voucherDate);
      const matches = possible.filter((invoice) => invoiceMatchesNarration(invoice, narration, serials));
      if (matches.length === 1) {
        const entries = (note.sourcePayload?.ledgerEntries ?? []).filter((entry) => identity(entry.ledgerGuid, entry.ledgerName, customer));
        const amount = entries.length ? entries.reduce((total, entry) => total.plus(entry.amount || 0), new Decimal(0)) : new Decimal(note.grossAmount || 0).abs();
        add(matches[0], amount.gt(0) ? amount : 0, "narration", amount.gt(0) ? null : "Credit Note has no customer credit amount.");
      } else for (const invoice of matches.length ? matches : possible) add(invoice, 0, "unresolved", matches.length ? SEVERAL_NAMED : NO_CLEAR_LINK);
      otherBills = serials.size > 0 && !(byCustomer.get(customer?.customerId) ?? []).some((invoice) => invoiceMatchesNarration(invoice, narration, serials));
    }
    if (purpose === "cash_discount" && allocations.length) {
      const customer = customerForVoucher(note, customers);
      const owned = allocations.filter(a => customer && allocationCustomer(a, note, customers)?.customerId === customer.customerId);
      if (owned.length) {
        const narration = note.narration ?? "";
        const serials = narratedBillSerials(narration);
        for (const invoice of byCustomer.get(customer.customerId) ?? []) {
          if (matched.has(invoice.tallyGuid) || invoice.voucherDate > note.voucherDate) continue;
          const refs = [invoice.voucherNumber, ...(invoice.billReferences ?? [])].filter(Boolean);
          // Do not override an authoritative target GUID on the same bill reference.
          if (owned.some(a => a.targetVoucherGuid && refs.some(ref => normalized(ref) === normalized(a.billReference)))) continue;
          const named = refs.some(ref => serials.has(normalizeSerial(String(ref).split("/").pop())) ||
            (!/^\d+$/.test(ref) && containsReference(narration, ref)));
          if (named) add(invoice, 0, "narration", NARRATED_ONLY);
        }
      }
    }
    const total = [...matched.values()].reduce((sum, item) => sum.plus(item.amount), new Decimal(0));
    const excessive = !hasReconciledTransfers && total.gt(noteLimit.plus("0.01"));
    const allocationDetails = allocations.map(a => ({ bill: a.billReference || "", amount: String(a.sourcePayload?.rawAmount ?? a.allocatedAmount), target: a.targetVoucherGuid || "", ledger: a.ledgerName || "" }));
    const narration = note.narration || "";
    const evidenceKey = createHash("sha256").update(JSON.stringify([note.guid,note.voucherDate,note.voucherNumber,purpose,narration,allocationDetails,note.grossAmount])).digest("hex");
    const listed = purpose === "cash_discount" && !excessive ? narratedInvoices(note, customers, byCustomer) : new Set();
    // Cross-FY multi-bill Cash Discount CN (e.g. G.R.Steels CN #7 covering March 25-26 + April 26-27 bills):
    // when narration states an explicit (tonnes x rate) matching noteLimit AND the missing serials belong
    // unambiguously to the adjacent FY (never a same-FY typo like 3949 vs 2949), flag crossFyNamed so
    // each FY's evaluator can credit its listed bills with their exact per-MT discount share.
    let crossFyNamed = false;
    if (listed.size > 0 && listed.size < noteSerials.size) {
      const formula = narratedRateFormula(narration);
      const formulaTolerance = formula ? new Decimal("0.05").mul(noteSerials.size).mul(formula.rate).plus(1) : null;
      const formulaMatchesNote = Boolean(formula && formula.tonnes.mul(formula.rate).minus(noteLimit).abs().lte(formulaTolerance));
      if (formulaMatchesNote) {
        const listedInvoices = [...listed].map((g) => matched.get(g)?.invoice).filter(Boolean);
        const matchedSerialSet = new Set(listedInvoices.map((inv) => normalizeSerial(String(inv.voucherNumber ?? "").split("/").pop())));
        const matchedNums = [...matchedSerialSet].map(Number).filter(Number.isFinite);
        const unmatchedNums = [...noteSerials].filter((s) => !matchedSerialSet.has(s)).map(Number).filter(Number.isFinite);
        const noteFy = indianFyYear(note.voucherDate);
        const invFy = listedInvoices.length ? indianFyYear(listedInvoices[0].voucherDate) : null;
        if (matchedNums.length && unmatchedNums.length && noteFy !== null && invFy !== null) {
          const minMatched = Math.min(...matchedNums);
          const maxMatched = Math.max(...matchedNums);
          const oldFyWithNextYearSerials = noteFy > invFy && unmatchedNums.every((u) => u < minMatched - 3000);
          const newFyWithPriorYearSerials = noteFy === invFy && unmatchedNums.every((u) => u > maxMatched + 3000);
          crossFyNamed = oldFyWithNextYearSerials || newFyWithPriorYearSerials;
        }
      }
    }
    for (const { invoice, amount, matchedBy, reviewReason } of matched.values()) {
      const isNamed = listed.has(invoice.tallyGuid) && [null, NARRATED_ONLY, SEVERAL_NAMED].includes(reviewReason);
      result.get(invoice.tallyGuid).push({ evidenceKey, narration, allocationDetails, tallyGuid: note.guid, voucherNumber: note.voucherNumber || null, voucherDate: note.voucherDate, amount: excessive ? "0" : amount, noteAmount: noteLimit.toFixed(), purpose, matchedBy, ...(isNamed ? { named: true } : {}), ...(isNamed && crossFyNamed ? { crossFyNamed: true } : {}), ...(otherBills && reviewReason === NO_CLEAR_LINK && !excessive ? { otherBills: true } : {}), reviewReason: reviewReason || (excessive ? "Credit Note allocations exceed its total." : purpose === "unclear" ? "Check whether this Credit Note is Cash Discount or another adjustment." : purpose === "sales_return" ? "Sales return affects this invoice; review the eligible quantity before giving Cash Discount." : null) });
    }
  }
  return result;
}
