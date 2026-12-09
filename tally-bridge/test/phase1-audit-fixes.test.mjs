import test from "node:test";
import assert from "node:assert/strict";
import { fetchLiveCdEvidence } from "../src/commands/live-cd-evidence.mjs";
import { evaluateCashDiscountSettlements } from "../src/local-cd-settlement-evaluator.mjs";
import { fetchLiveTodEvidence } from "../src/commands/live-tod-evidence.mjs";
import { evaluateLocalTurnoverDiscount } from "../src/local-tod-evaluator.mjs";
import { isTodCreditNote, narratedBillSerials, parseTodPeriod } from "../src/commands/credit-note-matching.mjs";
import { postTallyXml } from "../src/tally/xml.mjs";

const customer = { customerId: "cust-1", tallyLedgerGuid: "cust-1", ledgerName: "Test Customer" };
const rule = {
  id: "cd-rule-1",
  calendar: { activeHolidayDates: [], nonWorkingIsoWeekdays: [7] },
  segments: [{ label: "3 days", allowedWorkingDays: 3, amountPerTonne: "500" }],
  customerSegments: { "cust-1": 0 },
};
const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function ledger(name, amount, bills = [], guid = name === customer.ledgerName ? customer.customerId : "") {
  return `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${xml(name)}</LEDGERNAME><LEDGERGUID>${guid}</LEDGERGUID><AMOUNT>${amount}</AMOUNT>${bills.map(([ref, val, type = "Agst Ref"]) => `<BILLALLOCATIONS.LIST><NAME>${xml(ref)}</NAME><BILLTYPE>${type}</BILLTYPE><AMOUNT>${val}</AMOUNT></BILLALLOCATIONS.LIST>`).join("")}</ALLLEDGERENTRIES.LIST>`;
}
function voucher({ guid, type, number, amount, date, party = customer.ledgerName, narration = "", entries = "", inventory = "" }) {
  return `<VOUCHER><GUID>${guid}</GUID><DATE>${date}</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${xml(number)}</VOUCHERNUMBER><VOUCHERAMOUNT>${amount}</VOUCHERAMOUNT><PARTYLEDGERNAME>${xml(party)}</PARTYLEDGERNAME><NARRATION>${xml(narration)}</NARRATION><ISCANCELLED>No</ISCANCELLED>${entries}${inventory}</VOUCHER>`;
}
const invLine = (mt) => `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>TMT</STOCKITEMNAME><STOCKITEMGUID>steel</STOCKITEMGUID><BILLEDQTY>${mt} MT</BILLEDQTY><AMOUNT>100000</AMOUNT></ALLINVENTORYENTRIES.LIST>`;

async function runWithMockTally(vouchersByUrl, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    const body = String(request.body);
    const list = vouchersByUrl[String(url)] ?? [];
    const from = /<SVFROMDATE TYPE="Date">(\d{8})/.exec(body)?.[1];
    const to = /<SVTODATE TYPE="Date">(\d{8})/.exec(body)?.[1];
    const selected = list.filter((value) => {
      const date = /<DATE>(\d{8})/.exec(value)?.[1];
      return !from || (date >= from && date <= to);
    });
    return new Response(`<ENVELOPE>${body.includes("<TYPE>Ledger</TYPE>") ? "" : selected.join("")}</ENVELOPE>`);
  };
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

const baseScope = {
  purpose: "live_cd_evaluation",
  dateFrom: "2026-04-01",
  dateTo: "2026-12-08",
  cdDiscountBasis: "amount_per_tonne",
  customers: [customer],
  eligibleStockItemGuids: ["steel"],
  unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
};
const baseContext = { config: { tallyUrl: "https://current-tally.invalid" }, activeCompany: { name: "FY 26-27" } };

test("1A: New Ref CN with B.No. serial and 'Discount allowed' marks single invoice credited (BKP 8279 & Dhanalakshmi 0668)", async () => {
  const v = [
    voucher({ guid: "s1", type: "Sales", number: "MUI/26-27/0668", amount: "344226", date: "20260420",
      entries: ledger(customer.ledgerName, "-344226", [["MUI/26-27/0668", "-344226", "New Ref"]]), inventory: invLine("5.01") }),
    voucher({ guid: "r1", type: "Receipt", number: "517", amount: "341721", date: "20260421",
      entries: ledger(customer.ledgerName, "341721", [["MUI/26-27/0668", "341721"]]) }),
    voucher({ guid: "cn20", type: "Credit Note", number: "20", amount: "2505", date: "20260506",
      narration: "Being discount allowed vide B.No.668 (5.010 x 500/-)",
      entries: ledger(customer.ledgerName, "2505", [["20", "2505", "New Ref"]]) + ledger("Discount Allowed", "-2505") }),
  ];
  const res = await runWithMockTally({ "https://current-tally.invalid": v }, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseScope, dateFrom: "2026-04-20", dateTo: "2026-05-10" } } }, baseContext);
    return evaluateCashDiscountSettlements(rule, "2026-05-15", ev.invoices, ev.customerCredits);
  });
  assert.equal(res.results[0].status, "credited");
  assert.equal(res.results[0].alreadyCredited, "2505.00");
  assert.equal(res.candidates.length, 0);
});

test("1A: Multi-bill New Ref CN ('Discount allowed' + B.No.5185, 5604) blocks double credit (CM Ceramic 5185)", async () => {
  const v = [
    voucher({ guid: "s5185", type: "Sales", number: "MUI/26-27/5185", amount: "920255", date: "20260825",
      entries: ledger(customer.ledgerName, "-920255", [["MUI/26-27/5185", "-920255", "New Ref"]]), inventory: invLine("14.97") }),
    voucher({ guid: "r610", type: "Receipt", number: "610", amount: "912770", date: "20260827",
      entries: ledger(customer.ledgerName, "912770", [["MUI/26-27/5185", "912770"]]) }),
    voucher({ guid: "s5604", type: "Sales", number: "MUI/26-27/5604", amount: "492831", date: "20260904",
      entries: ledger(customer.ledgerName, "-492831", [["MUI/26-27/5604", "-492831", "New Ref"]]), inventory: invLine("7.65") }),
    voucher({ guid: "cn173", type: "Credit Note", number: "173", amount: "11310", date: "20260930",
      narration: "Being amount credited twds Discount allowed vide B.No.5185, 5604 (14.970 x 500/-)",
      entries: ledger(customer.ledgerName, "11310", [["173", "11310", "New Ref"]]) + ledger("Discount Allowed", "-11310") }),
  ];
  const res = await runWithMockTally({ "https://current-tally.invalid": v }, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseScope, dateFrom: "2026-08-25", dateTo: "2026-10-05" } } }, baseContext);
    return evaluateCashDiscountSettlements(rule, "2026-10-10", ev.invoices, ev.customerCredits);
  });
  const row5185 = res.results.find((r) => r.invoiceNumber === "MUI/26-27/5185");
  assert.equal(row5185.status, "credit_note_review");
  assert.equal(row5185.creditNoteReferences[0].voucherNumber, "173");
  assert.equal(res.candidates.length, 0);
});

test("1A: Leading-zero serial B.No.010 in multi-bill CN 4 holds MUI/25-26/0010 from double credit (Amr 0010)", async () => {
  const v = [
    voucher({ guid: "s0010", type: "Sales", number: "MUI/25-26/0010", amount: "627360", date: "20250401",
      entries: ledger(customer.ledgerName, "-627360", [["MUI/25-26/0010", "-627360", "New Ref"]]), inventory: invLine("10") }),
    voucher({ guid: "s0011", type: "Sales", number: "MUI/25-26/0011", amount: "349951", date: "20250401",
      entries: ledger(customer.ledgerName, "-349951", [["MUI/25-26/0011", "-349951", "New Ref"]]), inventory: invLine("5.39") }),
    voucher({ guid: "r43", type: "Receipt", number: "43", amount: "969616", date: "20250403",
      entries: ledger(customer.ledgerName, "969616", [["MUI/25-26/0010", "627360"], ["MUI/25-26/0011", "342256"]]) }),
    voucher({ guid: "cn4", type: "Credit Note", number: "4", amount: "7695", date: "20250616",
      narration: "Being Amount credited twds Discount allowed vide B.No.010, 011 (15.390 x 500/-)",
      entries: ledger(customer.ledgerName, "7695", [["MUI/25-26/0011", "7695"]]) + ledger("Discount Allowed", "-7695") }),
  ];
  const res = await runWithMockTally({ "https://current-tally.invalid": v }, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseScope, dateFrom: "2025-04-01", dateTo: "2025-06-20" } } }, baseContext);
    return evaluateCashDiscountSettlements(rule, "2025-07-01", ev.invoices, ev.customerCredits);
  });
  const row0010 = res.results.find((r) => r.invoiceNumber === "MUI/25-26/0010");
  assert.equal(row0010.status, "credit_note_review");
  assert.equal(row0010.creditNoteReferences[0].voucherNumber, "4");
  assert.equal(res.candidates.length, 0);
});

test("1A: Late ₹0 bill with 'difference size' adjustment stays not_eligible, not credit_note_review (Ramyaa 1838)", async () => {
  const v = [
    voucher({ guid: "s1838", type: "Sales", number: "MUI/26-27/1838", amount: "255052", date: "20260528",
      entries: ledger(customer.ledgerName, "-255052", [["MUI/26-27/1838", "-255052", "New Ref"]]), inventory: invLine("4.18") }),
    voucher({ guid: "cn88", type: "Credit Note", number: "88", amount: "33958", date: "20260717",
      narration: "Being amount credited twds difference size.",
      entries: ledger(customer.ledgerName, "33958", [["MUI/26-27/1838", "33958"]]) + ledger("Sales", "-33958") }),
  ];
  const res = await runWithMockTally({ "https://current-tally.invalid": v }, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseScope, dateFrom: "2026-05-28", dateTo: "2026-07-20" } } }, baseContext);
    return evaluateCashDiscountSettlements(rule, "2026-07-25", ev.invoices, ev.customerCredits);
  });
  assert.equal(res.results[0].status, "not_eligible");
  assert.equal(res.results[0].creditNoteReferences[0].purpose, "adjustment");
});

test("1B: Split New Ref inside ONE receipt + Credit Note advance draw + prior-FY advance all settle invoices (Shri Hari 0038/0068 & Dhanalakshmi 5716)", async () => {
  const priorFyVouchers = [
    voucher({ guid: "r360", type: "Receipt", number: "360", amount: "507752", date: "20260330",
      entries: ledger(customer.ledgerName, "507752", [["360", "507752", "New Ref"]]) }),
  ];
  const currentFyVouchers = [
    // 0038 draws prior-FY R360 (507752) + R5 (60000) + R16 (32096) = 599848
    voucher({ guid: "s0038", type: "Sales", number: "MUI/26-27/0038", amount: "599848", date: "20260401",
      entries: ledger(customer.ledgerName, "-599848", [["360", "-507752", "Agst Ref"], ["MUI/26-27/0038", "-92096", "New Ref"]]), inventory: invLine("9.02") }),
    voucher({ guid: "r5", type: "Receipt", number: "5", amount: "60000", date: "20260401",
      entries: ledger(customer.ledgerName, "60000", [["MUI/26-27/0038", "60000"]]) }),
    // R16 has TWO New Ref "16" lines inside ONE receipt (547218 + 20534 = 567752)
    voucher({ guid: "r16", type: "Receipt", number: "16", amount: "599848", date: "20260402",
      entries: ledger(customer.ledgerName, "599848", [["16", "547218", "New Ref"], ["MUI/26-27/0038", "32096"], ["16", "20534", "New Ref"]]) }),
    voucher({ guid: "s0068", type: "Sales", number: "MUI/26-27/0068", amount: "734319", date: "20260402",
      entries: ledger(customer.ledgerName, "-734319", [["16", "-567752", "Agst Ref"], ["MUI/26-27/0068", "-166567", "New Ref"]]), inventory: invLine("10.73") }),
    voucher({ guid: "r73", type: "Receipt", number: "73", amount: "166567", date: "20260404",
      entries: ledger(customer.ledgerName, "166567", [["MUI/26-27/0068", "166567"]]) }),
    // 5716 draws CN 20 New Ref (2505) + R243 (820676) = 823181
    voucher({ guid: "cn20", type: "Credit Note", number: "20", amount: "2505", date: "20260403",
      narration: "Earlier credit", entries: ledger(customer.ledgerName, "2505", [["20", "2505", "New Ref"]]) + ledger("Discount Allowed", "-2505") }),
    voucher({ guid: "s5716", type: "Sales", number: "MUI/26-27/5716", amount: "823181", date: "20260405",
      entries: ledger(customer.ledgerName, "-823181", [["20", "-2505", "Agst Ref"], ["MUI/26-27/5716", "-820676", "New Ref"]]), inventory: invLine("12.39") }),
    voucher({ guid: "r243", type: "Receipt", number: "243", amount: "820676", date: "20260406",
      entries: ledger(customer.ledgerName, "820676", [["MUI/26-27/5716", "820676"]]) }),
  ];
  const ctx = {
    ...baseContext,
    resolveTarget: async (comp) => comp.name === "FY 25-26"
      ? { config: { tallyUrl: "https://prior-tally.invalid" }, activeCompany: { name: "FY 25-26" } }
      : null,
  };
  const scope = {
    ...baseScope,
    dateFrom: "2026-04-01",
    dateTo: "2026-04-10",
    priorContinuation: { company: { name: "FY 25-26", guid: "g", booksFrom: "2025-04-01" }, dateFrom: "2026-03-25", dateTo: "2026-03-31" },
  };
  const res = await runWithMockTally({
    "https://current-tally.invalid": currentFyVouchers,
    "https://prior-tally.invalid": priorFyVouchers,
  }, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: scope } }, ctx);
    return evaluateCashDiscountSettlements(rule, "2026-04-15", ev.invoices, ev.customerCredits);
  });
  const byNo = new Map(res.results.map((r) => [r.invoiceNumber, r]));
  assert.equal(byNo.get("MUI/26-27/0038").paidByDeadline, "599848.00");
  assert.equal(byNo.get("MUI/26-27/0038").category, "full_payment");
  assert.equal(byNo.get("MUI/26-27/0068").paidByDeadline, "734319.00");
  assert.equal(byNo.get("MUI/26-27/0068").category, "full_payment");
  assert.equal(byNo.get("MUI/26-27/5716").paidByDeadline, "823181.00");
  assert.equal(byNo.get("MUI/26-27/5716").category, "full_payment");
});

test("1B: Negative Agst Ref offset on receipt records bank RTGS and credit offset (Mm Steel 10237)", async () => {
  const v = [
    voucher({ guid: "s10237", type: "Sales", number: "MUI/25-26/10237", amount: "682183", date: "20260123",
      entries: ledger(customer.ledgerName, "-682183", [["MUI/25-26/10237", "-682183", "New Ref"]]), inventory: invLine("11.05") }),
    voucher({ guid: "r433", type: "Receipt", number: "433", amount: "676658", date: "20260124",
      entries: ledger(customer.ledgerName, "676658", [["522", "-12610"], ["MUI/25-26/10237", "689268"]]) }),
  ];
  const res = await runWithMockTally({ "https://current-tally.invalid": v }, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseScope, dateFrom: "2026-01-23", dateTo: "2026-01-31" } } }, baseContext);
    return evaluateCashDiscountSettlements(rule, "2026-02-05", ev.invoices, ev.customerCredits);
  });
  assert.equal(res.results[0].payments[0].receiptBankAmount, "676658.00");
  assert.equal(res.results[0].payments[0].receiptCreditOffset, "12610.00");
});

test("1C: TOD counts upfront CD payments before CN is posted AND detects existing manual TOD CN in Tally", async () => {
  assert.deepEqual(parseTodPeriod("Being amount credited twds TOD for the month of Apr - Jun' 25 (137.550 x 400)"), { periodStart: "2025-04-01", periodEnd: "2025-06-30" });
  assert.deepEqual(parseTodPeriod("Being amount credited twds TOD for the month of July - Sep' 25 (98.820@350)"), { periodStart: "2025-07-01", periodEnd: "2025-09-30" });
  assert.deepEqual(parseTodPeriod("Being amount credited twds TOD for the month of Jan'26 to Mar'26(30.970@250)"), { periodStart: "2026-01-01", periodEnd: "2026-03-31" });
  assert.equal(isTodCreditNote({ voucherKind: "credit_note", narration: "Being amount credited twds TOD for the month of Jul - Sep' 25 (40.120@250)", sourcePayload: { ledgerEntries: [] } }), true);

  const v = [
    // Customer pays gross - ₹5,025 CD on Day 1 (NO CD CN posted yet!)
    voucher({ guid: "s5686", type: "Sales", number: "MUI/25-26/5686", amount: "571557", date: "20250828",
      entries: ledger(customer.ledgerName, "-571557", [["MUI/25-26/5686", "-571557", "New Ref"]]), inventory: invLine("30.00") }),
    voucher({ guid: "r743", type: "Receipt", number: "743", amount: "556557", date: "20250829",
      entries: ledger(customer.ledgerName, "556557", [["MUI/25-26/5686", "556557"]]) }),
    // Existing manual TOD Credit Note already posted in Tally for Jul-Sep '25: 30 MT x 250 = ₹7,500
    voucher({ guid: "cn115", type: "Credit Note", number: "115", amount: "7500", date: "20250930",
      narration: "Being amount credited twds TOD for the month of July - Sep' 25 (30.000@250)",
      entries: ledger(customer.ledgerName, "7500", [["115", "7500", "New Ref"]]) + ledger("Discount Allowed", "-7500") }),
  ];
  const todEvidence = await runWithMockTally({ "https://current-tally.invalid": v }, async () =>
    fetchLiveTodEvidence({
      payload: {
        voucherScope: {
          purpose: "live_tod_evaluation",
          dateFrom: "2025-07-01",
          dateTo: "2025-09-30",
          customers: [customer],
          eligibleStockItemGuids: ["steel"],
          unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
          paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2025-10-25" },
          cdPaymentContext: { calendar: { activeHolidayDates: [], nonWorkingIsoWeekdays: [7] }, customerRates: { "cust-1": { amountPerTonne: "500", allowedWorkingDays: 3 } } },
        },
      },
    }, baseContext),
  );
  const agg = todEvidence.customerAggregates[0];
  assert.equal(agg.paymentChecks[0].counted, true);
  assert.equal(agg.paymentChecks[0].expectedCashDiscountApplied, "15000.00");
  assert.equal(agg.eligibleTonnes, "30");
  assert.equal(agg.existingTodCreditNotes.length, 1);
  assert.equal(agg.existingTodCreditNotes[0].voucherNumber, "115");

  const todRule = {
    id: "tod-1", companyId: "co-1", todBenefitBasis: "amount_per_eligible_tonne",
    roundingScale: 2, roundingMethod: "half_up",
    reviewCalendar: { activeHolidayDates: [], nonWorkingIsoWeekdays: [7] },
    tiers: [{ id: "t1", minimumTonnes: "30", amountPerTonne: "250" }],
  };
  const evalResult = evaluateLocalTurnoverDiscount(todRule, "2025-10-15", "2025-07-01", "2025-09-30", [agg]);
  assert.equal(evalResult.rows[0].status, "already_credited");
  assert.ok(evalResult.rows[0].reasonCodes.includes("existing_tally_tod_credit_note"));
});

test("0.7.10 #1: TOD post-period Credit Note scan catches late Dec CD+Q1-TOD CNs AND next-FY Sep manual TOD CN", async () => {
  // Reproduces C.M. Ceramic Q2 (5581 settled by Dec CN 185 CD + Dec CN 222 Q1 TOD, and next-FY Sep CN 122 Q2 TOD)
  const fy2526 = [
    voucher({ guid: "s5581", type: "Sales", number: "MUI/25-26/5581", amount: "575532", date: "20250825",
      entries: ledger(customer.ledgerName, "-575532", [["MUI/25-26/5581", "-575532", "New Ref"]]), inventory: invLine("40.00") }),
    voucher({ guid: "r707", type: "Receipt", number: "707", amount: "558464", date: "20250828",
      entries: ledger(customer.ledgerName, "558464", [["MUI/25-26/5581", "558464"]]) }),
    // Booked in Dec 2025 (AFTER Q2 readTo = 2025-10-25!)
    voucher({ guid: "cn185", type: "Credit Note", number: "185", amount: "5060", date: "20251216",
      narration: "Being Cash Discount allowed vide B.No.5581",
      entries: ledger(customer.ledgerName, "5060", [["MUI/25-26/5581", "5060"]]) + ledger("Discount Allowed", "-5060") }),
    voucher({ guid: "cn222", type: "Credit Note", number: "222", amount: "12008", date: "20251217",
      narration: "Being amount credited twds TOD for the month of Apr - Jun' 25 (48.030 x 250)",
      entries: ledger(customer.ledgerName, "12008", [["MUI/25-26/5581", "12008"]]) + ledger("Discount Allowed", "-12008") }),
  ];
  const fy2627 = [
    // Booked in Sep 2026 in the NEXT FY company for FY 25-26 Q2!
    voucher({ guid: "cn122", type: "Credit Note", number: "122", amount: "10000", date: "20260922",
      narration: "Being amount credited twds TOD for the month of July - Sep' 25 (40.000@250)",
      entries: ledger(customer.ledgerName, "10000", [["122", "10000", "New Ref"]]) + ledger("Discount Allowed", "-10000") }),
  ];
  const nextFyContext = {
    ...baseContext,
    resolveTarget: async (company) => company.booksFrom === "2026-04-01"
      ? { config: { tallyUrl: "https://next-fy-tally.invalid" }, activeCompany: { name: company.name, guid: company.guid, booksFrom: company.booksFrom } }
      : null,
  };
  const todEvidence = await runWithMockTally({ "https://current-tally.invalid": fy2526, "https://next-fy-tally.invalid": fy2627 }, async () =>
    fetchLiveTodEvidence({
      payload: {
        voucherScope: {
          purpose: "live_tod_evaluation",
          dateFrom: "2025-07-01",
          dateTo: "2025-09-30",
          customers: [customer],
          eligibleStockItemGuids: ["steel"],
          unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
          paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2025-10-25" },
          creditNoteReadTo: "2026-03-31",
          creditNoteContinuation: {
            company: { name: "FY 26-27", guid: "co-guid", booksFrom: "2026-04-01" },
            dateFrom: "2026-04-01",
            dateTo: "2026-12-08",
          },
        },
      },
    }, nextFyContext),
  );
  const agg = todEvidence.customerAggregates[0];
  assert.equal(agg.paymentChecks[0].counted, true);
  assert.equal(agg.eligibleTonnes, "40");
  assert.equal(agg.existingTodCreditNotes.length, 1);
  assert.equal(agg.existingTodCreditNotes[0].voucherNumber, "122");
  const todRule = {
    id: "tod-1", companyId: "co-1", todBenefitBasis: "amount_per_eligible_tonne",
    roundingScale: 2, roundingMethod: "half_up",
    reviewCalendar: { activeHolidayDates: [], nonWorkingIsoWeekdays: [7] },
    tiers: [{ id: "t1", minimumTonnes: "30", amountPerTonne: "250" }],
  };
  const evalResult = evaluateLocalTurnoverDiscount(todRule, "2026-12-08", "2025-07-01", "2025-09-30", [agg]);
  assert.equal(evalResult.rows[0].status, "already_credited");
});

test("0.7.10 #2: Opening Advance bill allocation ('360') settles April invoice in both CD and TOD", async () => {
  const originalFetch = globalThis.fetch;
  const vouchers = [
    voucher({ guid: "s0038", type: "Sales", number: "MUI/26-27/0038", amount: "599848", date: "20260401",
      entries: ledger(customer.ledgerName, "-599848", [["360", "-507752", "Agst Ref"], ["MUI/26-27/0038", "-92096", "New Ref"]]), inventory: invLine("9.02") }),
    voucher({ guid: "r5", type: "Receipt", number: "5", amount: "92096", date: "20260402",
      entries: ledger(customer.ledgerName, "92096", [["MUI/26-27/0038", "92096"]]) }),
  ];
  const openingLedgerXml = `<LEDGER NAME="${xml(customer.ledgerName)}"><OPENINGBALANCE>507752.00</OPENINGBALANCE><BILLALLOCATIONS.LIST><NAME>360</NAME><OPENINGBALANCE>507752.00</OPENINGBALANCE></BILLALLOCATIONS.LIST></LEDGER>`;
  globalThis.fetch = async (_url, request) => {
    const body = String(request.body);
    if (body.includes("<TYPE>Ledger</TYPE>")) return new Response(`<ENVELOPE>${openingLedgerXml}</ENVELOPE>`);
    const from = /<SVFROMDATE TYPE="Date">(\d{8})/.exec(body)?.[1];
    const to = /<SVTODATE TYPE="Date">(\d{8})/.exec(body)?.[1];
    const selected = vouchers.filter((value) => {
      const date = /<DATE>(\d{8})/.exec(value)?.[1];
      return !from || (date >= from && date <= to);
    });
    return new Response(`<ENVELOPE>${selected.join("")}</ENVELOPE>`);
  };
  try {
    const cdEv = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseScope, dateFrom: "2026-04-01", dateTo: "2026-04-10" } } }, baseContext);
    const cdRes = evaluateCashDiscountSettlements(rule, "2026-04-15", cdEv.invoices, cdEv.customerCredits);
    assert.equal(cdRes.results[0].paidByDeadline, "599848.00");
    assert.equal(cdRes.results[0].category, "full_payment");

    const todEv = await fetchLiveTodEvidence({
      payload: {
        voucherScope: {
          purpose: "live_tod_evaluation",
          dateFrom: "2026-04-01",
          dateTo: "2026-04-10",
          customers: [customer],
          eligibleStockItemGuids: ["steel"],
          unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
          paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2026-05-05" },
        },
      },
    }, baseContext);
    assert.equal(todEv.customerAggregates[0].paymentChecks[0].counted, true);
    assert.equal(todEv.customerAggregates[0].eligibleTonnes, "9.02");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("0.7.10 #3: postTallyXml retries transient socket failure on Export but never retries Import", async () => {
  const originalFetch = globalThis.fetch;
  let exportAttempts = 0;
  let importAttempts = 0;
  globalThis.fetch = async (_url, request) => {
    const body = String(request.body);
    if (body.includes("<TALLYREQUEST>Export</TALLYREQUEST>")) {
      exportAttempts += 1;
      if (exportAttempts === 1) throw new TypeError("fetch failed");
      return new Response("<ENVELOPE><RESPONSE>ok</RESPONSE></ENVELOPE>");
    }
    importAttempts += 1;
    throw new TypeError("fetch failed");
  };
  try {
    const ok = await postTallyXml("http://tally.invalid", "<ENVELOPE><HEADER><TALLYREQUEST>Export</TALLYREQUEST></HEADER></ENVELOPE>", { retries: 2, retryDelayMs: 5 });
    assert.ok(ok.includes("ok"));
    assert.equal(exportAttempts, 2);

    await assert.rejects(
      postTallyXml("http://tally.invalid", "<ENVELOPE><HEADER><TALLYREQUEST>Import</TALLYREQUEST></HEADER></ENVELOPE>", { retries: 2, retryDelayMs: 5 }),
      /fetch failed/,
    );
    assert.equal(importAttempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("0.7.11 #1 & #5 & #6: hyphenated bill ranges, narration typos, Quality Discount, and TOD period formats", async () => {
  // #1: G.R.Steels CN #70 hyphenated range 254-256 must expand and keep parsing subsequent serials
  const serials = narratedBillSerials("Being amount credited twds Cash Discount vide B.No.133,151, 188, 216,252, 254-256, 267, 320,327,467 (109.480 x 500/-)");
  for (const s of ["133", "151", "188", "216", "252", "254", "255", "256", "267", "320", "327", "467"]) {
    assert.equal(serials.has(s), true, `Expected serial ${s} to be parsed`);
  }
  // #6: parseTodPeriod handles July'-Sep' 25 AND app-generated Oct-25 to Dec-25 / Jan-26 to Mar-26
  assert.deepEqual(parseTodPeriod("Being amount credited twds TOD for the month of July'-Sep' 25 (41.360@250)"), { periodStart: "2025-07-01", periodEnd: "2025-09-30" });
  assert.deepEqual(parseTodPeriod("Being amount credited twds Turnover Discount for Oct-25 to Dec-25 - Slab 200 MT"), { periodStart: "2025-10-01", periodEnd: "2025-12-31" });
  assert.deepEqual(parseTodPeriod("Being amount credited twds Turnover Discount for Jan-26 to Mar-26 - Slab 200 MT"), { periodStart: "2026-01-01", periodEnd: "2026-03-31" });

  // #5: "Discount alllowed", "rate differnece", and "Quality Discount"
  const v = [
    voucher({ guid: "s3483", type: "Sales", number: "MUI/26-27/3483", amount: "594233", date: "20260710",
      entries: ledger(customer.ledgerName, "-594233", [["MUI/26-27/3483", "-594233", "New Ref"]]), inventory: invLine("10.14") }),
    voucher({ guid: "r3483", type: "Receipt", number: "10", amount: "589163", date: "20260711",
      entries: ledger(customer.ledgerName, "589163", [["MUI/26-27/3483", "589163"]]) }),
    voucher({ guid: "cn67", type: "Credit Note", number: "67", amount: "5070", date: "20260713",
      narration: "Being Discount alllowed vide B.No.3483 (10.140 x 500/-)",
      entries: ledger(customer.ledgerName, "5070", [["MUI/26-27/3483", "5070"]]) + ledger("Discount Allowed", "-5070") }),
    voucher({ guid: "s2420", type: "Sales", number: "MUI/26-27/2420", amount: "1380108", date: "20260614",
      entries: ledger(customer.ledgerName, "-1380108", [["MUI/26-27/2420", "-1380108", "New Ref"]]), inventory: invLine("22.66") }),
    voucher({ guid: "r2420", type: "Receipt", number: "11", amount: "1341586", date: "20260615",
      entries: ledger(customer.ledgerName, "1341586", [["MUI/26-27/2420", "1341586"]]) }),
    voucher({ guid: "cn86", type: "Credit Note", number: "86", amount: "27192", date: "20260717",
      narration: "Being Amount credit twds rate differnece 22.660x1200 Vide B.No.2420 dt.14.06.2026",
      entries: ledger(customer.ledgerName, "27192", [["MUI/26-27/2420", "27192"]]) + ledger("Rate Difference", "-27192") }),
    voucher({ guid: "cn87", type: "Credit Note", number: "87", amount: "11330", date: "20260717",
      narration: "Being amount credited twds Cash Discount vide B.No.2420 dt.14.06.2026(22.660@500)",
      entries: ledger(customer.ledgerName, "11330", [["MUI/26-27/2420", "11330"]]) + ledger("Discount Allowed", "-11330") }),
  ];
  const ev = await runWithMockTally({ "https://current-tally.invalid": v }, () =>
    fetchLiveCdEvidence({ payload: { voucherScope: { purpose: "live_cd_evaluation", cdDiscountBasis: "amount_per_tonne", dateFrom: "2026-06-01", dateTo: "2026-07-31", customers: [customer], eligibleStockItemGuids: ["steel"], unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }] } } }, baseContext),
  );
  const res = evaluateCashDiscountSettlements(rule, "2026-07-31", ev.invoices, ev.customerCredits);
  const r3483 = res.results.find((r) => r.invoiceNumber === "MUI/26-27/3483");
  assert.equal(r3483.status, "credited");
  assert.equal(r3483.alreadyCredited, "5070.00");
  const r2420 = res.results.find((r) => r.invoiceNumber === "MUI/26-27/2420");
  assert.equal(r2420.creditNoteReferences.find((c) => c.voucherNumber === "86").purpose, "adjustment");
  assert.equal(r2420.creditNoteReferences.find((c) => c.voucherNumber === "87").purpose, "cash_discount");
});

test("0.7.11 #2: TOD Q2 resolves same-FY pre-quarter advances (BKP 4325 / Sree Dhanalakshmi 5716)", async () => {
  const v = [
    // Q1 Receipt + CN advances (before Q2 start 2026-07-01!)
    voucher({ guid: "r152", type: "Receipt", number: "152", amount: "17495", date: "20260606",
      entries: ledger(customer.ledgerName, "17495", [["152", "17495", "New Ref"]]) }),
    voucher({ guid: "cn30", type: "Credit Note", number: "30", amount: "11150", date: "20260615",
      narration: "Being discount allowed vide B.No.1296",
      entries: ledger(customer.ledgerName, "11150", [["30", "11150", "New Ref"]]) + ledger("Discount Allowed", "-11150") }),
    // Q2 Sales drawing both Q1 advances + Q2 Receipt + Q2 CN
    voucher({ guid: "s4325", type: "Sales", number: "MUI/26-27/4325", amount: "193854", date: "20260801",
      entries: ledger(customer.ledgerName, "-193854", [["152", "-17495", "Agst Ref"], ["30", "-11150", "Agst Ref"], ["MUI/26-27/4325", "-165209", "New Ref"]]),
      inventory: invLine("3.09") }),
    voucher({ guid: "r14", type: "Receipt", number: "14", amount: "157589", date: "20260801",
      entries: ledger(customer.ledgerName, "157589", [["MUI/26-27/4325", "157589"]]) }),
    voucher({ guid: "cn97", type: "Credit Note", number: "97", amount: "7665", date: "20260803",
      narration: "Being Discount allowed vide B.No.4325",
      entries: ledger(customer.ledgerName, "7665", [["MUI/26-27/4325", "7665"]]) + ledger("Discount Allowed", "-7665") }),
  ];
  const todEv = await runWithMockTally({ "https://current-tally.invalid": v }, () =>
    fetchLiveTodEvidence({
      payload: {
        voucherScope: {
          purpose: "live_tod_evaluation", dateFrom: "2026-07-01", dateTo: "2026-09-30",
          customers: [customer], eligibleStockItemGuids: ["steel"], unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
          paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2026-10-25" },
        },
      },
    }, baseContext),
  );
  assert.equal(todEv.customerAggregates[0].paymentChecks[0].counted, true);
  assert.equal(todEv.customerAggregates[0].eligibleTonnes, "3.09");
});

test("0.7.11 #3 & #4 & #7: CN bill transfers (Vetri 0492), topped-up/overdrawn advances (L&T 4337, Madharsha 4722), and next-FY CD Credit Notes", async () => {
  const fy2526 = [
    // #3: Vetri 0492 (CN #2 transfers ₹5,00,000 advance from Receipt #259 + ₹4,025 CD = ₹5,04,025)
    voucher({ guid: "r259", type: "Receipt", number: "259", amount: "500000", date: "20250410",
      entries: ledger(customer.ledgerName, "500000", [["259", "500000", "Advance"]]) }),
    voucher({ guid: "s0492", type: "Sales", number: "MUI/25-26/0492", amount: "564399", date: "20250414",
      entries: ledger(customer.ledgerName, "-564399", [["MUI/25-26/0492", "-564399", "New Ref"]]), inventory: invLine("8.05") }),
    voucher({ guid: "r399", type: "Receipt", number: "399", amount: "60374", date: "20250416",
      entries: ledger(customer.ledgerName, "60374", [["MUI/25-26/0492", "60374"]]) }),
    voucher({ guid: "cn2", type: "Credit Note", number: "2", amount: "4025", date: "20250417",
      narration: "Being discount issued agst. B.No.0492 (8.050 x 500/-)",
      entries: ledger(customer.ledgerName, "4025", [["259", "-500000", "Agst Ref"], ["MUI/25-26/0492", "504025", "Agst Ref"]]) + ledger("Discount Allowed", "-4025") }),
    // #4A: L&T 4337 topped-up advance ref ("7" New Ref 107738 + Receipt #9 Agst Ref "7" 200000)
    voucher({ guid: "r7", type: "Receipt", number: "7", amount: "107738", date: "20250801",
      entries: ledger(customer.ledgerName, "107738", [["7", "107738", "New Ref"]]) }),
    voucher({ guid: "r9", type: "Receipt", number: "9", amount: "200000", date: "20250801",
      entries: ledger(customer.ledgerName, "200000", [["7", "200000", "Agst Ref"]]) }),
    voucher({ guid: "s4337", type: "Sales", number: "MUI/25-26/4337", amount: "440970", date: "20250801",
      entries: ledger(customer.ledgerName, "-440970", [["7", "-307738", "Agst Ref"], ["MUI/25-26/4337", "-133232", "New Ref"]]), inventory: invLine("7.10") }),
    // #4B: Madharsha 4722 overdrawn advance ref (₹3,40,000 Day 0 + ₹521 cleared 42 days later)
    voucher({ guid: "r244", type: "Receipt", number: "244", amount: "340000", date: "20250812",
      entries: ledger(customer.ledgerName, "340000", [["244", "340000", "New Ref"]]) }),
    voucher({ guid: "s4722", type: "Sales", number: "MUI/25-26/4722", amount: "340521", date: "20250813",
      entries: ledger(customer.ledgerName, "-340521", [["244", "-340521", "Agst Ref"]]), inventory: invLine("5.55") }),
    voucher({ guid: "r577", type: "Receipt", number: "577", amount: "521", date: "20250924",
      entries: ledger(customer.ledgerName, "521", [["244", "521", "Agst Ref"]]) }),
    // #7: March FY 25-26 bill whose CD CN is posted in April 2026 inside FY 26-27 company!
    voucher({ guid: "s12105", type: "Sales", number: "MUI/25-26/12105", amount: "100000", date: "20260323",
      entries: ledger(customer.ledgerName, "-100000", [["MUI/25-26/12105", "-100000", "New Ref"]]), inventory: invLine("10.00") }),
    voucher({ guid: "r12105", type: "Receipt", number: "900", amount: "100000", date: "20260324",
      entries: ledger(customer.ledgerName, "100000", [["MUI/25-26/12105", "100000"]]) }),
  ];
  const fy2627 = [
    voucher({ guid: "cn7next", type: "Credit Note", number: "7", amount: "5000", date: "20260422",
      narration: "Being Discount allowed vide B.No.12105 (10.000 x 500/-)",
      entries: ledger(customer.ledgerName, "5000", [["7", "5000", "New Ref"]]) + ledger("Discount Allowed", "-5000") }),
  ];
  const nextFyContext = {
    ...baseContext,
    resolveTarget: async (company) => company.booksFrom === "2026-04-01"
      ? { config: { tallyUrl: "https://next-fy-tally.invalid" }, activeCompany: { name: company.name, guid: company.guid, booksFrom: company.booksFrom } }
      : null,
  };
  const ev = await runWithMockTally({ "https://current-tally.invalid": fy2526, "https://next-fy-tally.invalid": fy2627 }, () =>
    fetchLiveCdEvidence({
      payload: {
        voucherScope: {
          purpose: "live_cd_evaluation", cdDiscountBasis: "amount_per_tonne",
          dateFrom: "2025-04-01", dateTo: "2026-03-31",
          customers: [customer], eligibleStockItemGuids: ["steel"], unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
          creditNoteContinuation: { company: { name: "FY 26-27", guid: "co-guid", booksFrom: "2026-04-01" }, dateFrom: "2026-04-01", dateTo: "2026-09-24" },
        },
      },
    }, nextFyContext),
  );
  const res = evaluateCashDiscountSettlements(rule, "2026-09-24", ev.invoices, ev.customerCredits);
  const r0492 = res.results.find((r) => r.invoiceNumber === "MUI/25-26/0492");
  assert.equal(r0492.status, "credited");
  assert.equal(r0492.paidByDeadline, "560374.00");
  assert.equal(r0492.alreadyCredited, "4025.00");
  const r4337 = res.results.find((r) => r.invoiceNumber === "MUI/25-26/4337");
  assert.equal(r4337.status, "not_eligible");
  assert.equal(r4337.paidByDeadline, "307738.00");
  const r4722 = res.results.find((r) => r.invoiceNumber === "MUI/25-26/4722");
  assert.equal(r4722.status, "review");
  assert.equal(r4722.paidByDeadline, "340000.00");
  const r12105 = res.results.find((r) => r.invoiceNumber === "MUI/25-26/12105");
  assert.equal(r12105.status, "credited");
  assert.equal(r12105.alreadyCredited, "5000.00");
});
