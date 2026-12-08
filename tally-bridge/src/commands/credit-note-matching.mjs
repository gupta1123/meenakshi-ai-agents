import { createHash } from "node:crypto";
import Decimal from "decimal.js";

export const CREDIT_NOTE_MATCHING_VERSION = 2;
export const normalized = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const cashDiscount = /\bcash\s*discount\b|\bc\s*\.?\s*d\.?\b/i;
const todDiscount = /\bturnover\s*discount\b|\btod\b/i;
const otherDiscount = /\b(?:turnover|trade|quantity)\s*discount\b|\b(?:tod|rate\s*(?:diff(?:erence)?|adjustment)|price\s*(?:diff(?:erence)?|adjustment)|difference\s+size|size\s+diff(?:erence)?|shortage|damage|rebate)\b/i;
const implicitCashDiscount = /\bdiscount\s*(?:allowed|issued)\b|\btwds\.?\s*discount\b/i;
const perTonneRateFormula = /\(\s*\d+(?:\.\d+)?\s*(?:[x×@])\s*\d+/i;
const genericAdjustmentWord = /\badjustment\b/i;
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const identity = (guid, name, customer) => guid && customer.tallyLedgerGuid
  ? normalized(guid) === normalized(customer.tallyLedgerGuid)
  : Boolean(name && normalized(name) === normalized(customer.ledgerName));

export function isTodCreditNote(note) {
  if (note.voucherKind === "sales_return") return false;
  const words = [note.narration, ...(note.sourcePayload?.ledgerEntries ?? []).filter((entry) => new Decimal(entry.amount || 0).lt(0)).map((entry) => entry.ledgerName)].join(" ");
  return todDiscount.test(words) && !cashDiscount.test(words);
}

/** Parse a quarter/month range like "Apr - Jun' 25", "July - Sep' 25", or "Jan'26 to Mar'26" from a TOD Credit Note narration. */
export function parseTodPeriod(narration) {
  const text = String(narration ?? "");
  const match = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*(?:['’]?\s*(\d{2,4}))?\s*(?:-|–|—|to)\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*['’]?\s*(\d{2,4})\b/i.exec(text);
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
// "B.No." / "Bill No.". Read only the labelled list, never quantities or rates.
export function narratedBillSerials(text) {
  const serials = new Set();
  const lists = /\b(?:b(?:ill)?\.?\s*nos?\.?|invoices?(?:\s+nos?\.?)?|bills?)\s*[:#.-]?\s*(\d+(?![\w/-]|\.\d)(?:\s*(?:,|&|\band\b)\s*\d+(?![\w/-]|\.\d))*)/gi;
  for (const list of String(text ?? "").matchAll(lists)) {
    for (const number of list[1].match(/\d+/g)) serials.add(normalizeSerial(number));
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

/** Allocations establish amounts. Additional narrated invoices can require review. */
export function matchCreditNotes(invoices, notes, customers) {
  const matchInvoice = invoiceMatcher(invoices);
  const result = new Map(invoices.map((invoice) => [invoice.tallyGuid, []]));
  const byCustomer = new Map();
  for (const invoice of invoices) byCustomer.set(invoice.customerId, [...(byCustomer.get(invoice.customerId) ?? []), invoice]);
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
    for (const allocation of allocations) {
      const customer = allocationCustomer(allocation, note, customers);
      const matches = matchInvoice(allocation, customer);
      const amount = new Decimal(allocation.allocatedAmount || 0).abs();
      const negative = String(allocation.sourcePayload?.rawAmount ?? "").startsWith("-");
      for (const invoice of matches) {
        const early = note.voucherDate < invoice.voucherDate;
        add(invoice, matches.length === 1 && !negative && !early ? amount : 0, allocation.targetVoucherGuid ? "invoice_guid" : "bill_reference", early ? "Credit Note is dated before the linked invoice; review the adjustment." : matches.length > 1 ? "Bill reference identifies more than one invoice." : negative ? "Credit Note reverses a customer credit; review its allocation." : null);
      }
    }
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
      } else for (const invoice of matches.length ? matches : possible) add(invoice, 0, "unresolved", matches.length ? "Credit Note names more than one invoice without bill allocations." : "Cash Discount Credit Note has no clear invoice link.");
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
          if (named) add(invoice, 0, "narration", "Cash Discount Credit Note names this invoice but allocates its amount to other bills. Review before issuing another credit.");
        }
      }
    }
    const total = [...matched.values()].reduce((sum, item) => sum.plus(item.amount), new Decimal(0));
    const customerCredits = (note.sourcePayload?.ledgerEntries ?? []).reduce((sum, entry) => sum.plus(Decimal.max(new Decimal(entry.amount || 0), 0)), new Decimal(0));
    const excessive = total.gt(Decimal.max(new Decimal(note.grossAmount || 0).abs(), customerCredits).plus("0.01"));
    const allocationDetails = allocations.map(a => ({ bill: a.billReference || "", amount: String(a.sourcePayload?.rawAmount ?? a.allocatedAmount), target: a.targetVoucherGuid || "", ledger: a.ledgerName || "" }));
    const narration = note.narration || "";
    const evidenceKey = createHash("sha256").update(JSON.stringify([note.guid,note.voucherDate,note.voucherNumber,purpose,narration,allocationDetails,note.grossAmount])).digest("hex");
    for (const { invoice, amount, matchedBy, reviewReason } of matched.values()) result.get(invoice.tallyGuid).push({ evidenceKey, narration, allocationDetails, tallyGuid: note.guid, voucherNumber: note.voucherNumber || null, voucherDate: note.voucherDate, amount: excessive ? "0" : amount, noteAmount: Decimal.max(new Decimal(note.grossAmount || 0).abs(), customerCredits).toFixed(), purpose, matchedBy, reviewReason: reviewReason || (excessive ? "Credit Note allocations exceed its total." : purpose === "unclear" ? "Check whether this Credit Note is Cash Discount or another adjustment." : purpose === "sales_return" ? "Sales return affects this invoice; review the eligible quantity before giving Cash Discount." : null) });
  }
  return result;
}
