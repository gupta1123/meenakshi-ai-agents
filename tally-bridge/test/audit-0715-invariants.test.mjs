import assert from "node:assert/strict";
import test from "node:test";
import { matchPayments, salesOnAccountDebit } from "../src/commands/payment-matching.mjs";
import { fetchLiveCdEvidence } from "../src/commands/live-cd-evidence.mjs";
import { fetchLiveTodEvidence } from "../src/commands/live-tod-evidence.mjs";
import { evaluateCashDiscountSettlements } from "../src/local-cd-settlement-evaluator.mjs";

const customer = { customerId: "cust-1", ledgerName: "Shri Hari Traders" };
const customers = [customer];

test("0.7.15 Bug 1A: Disjoint chronological advance refs (Opening Advance '360' vs later Receipt #360) resolve cleanly", () => {
  const invoices = [
    {
      tallyGuid: "inv-0038",
      voucherNumber: "MUI/26-27/0038",
      voucherDate: "2026-04-01",
      customerId: "cust-1",
      billReferences: ["MUI/26-27/0038"],
      advanceDraws: [{ billReference: "360", allocatedAmount: "507752.00", allocationKey: "inv-0038:1:360" }],
      onAccountDebit: "0",
    },
    {
      tallyGuid: "inv-2500",
      voucherNumber: "MUI/26-27/2500",
      voucherDate: "2026-06-16",
      customerId: "cust-1",
      billReferences: ["MUI/26-27/2500"],
      advanceDraws: [{ billReference: "360", allocatedAmount: "200000.00", allocationKey: "inv-2500:1:360" }],
      onAccountDebit: "0",
    },
  ];
  const allocations = [
    {
      customerId: "cust-1",
      allocationKey: "opening:cust-1:360",
      receiptGuid: "opening:cust-1",
      receiptNumber: "Opening",
      receiptType: "Opening Advance",
      receiptDate: "2026-04-01",
      billReference: "360",
      allocationType: "advance",
      allocatedAmount: "507752.00",
    },
    {
      customerId: "cust-1",
      allocationKey: "rcpt-5:1",
      receiptGuid: "rcpt-5",
      receiptNumber: "5",
      receiptType: "Receipt",
      receiptDate: "2026-04-01",
      billReference: "MUI/26-27/0038",
      allocationType: "agst_ref",
      allocatedAmount: "60000.00",
    },
    {
      customerId: "cust-1",
      allocationKey: "rcpt-16:1",
      receiptGuid: "rcpt-16",
      receiptNumber: "16",
      receiptType: "Receipt",
      receiptDate: "2026-04-02",
      billReference: "MUI/26-27/0038",
      allocationType: "agst_ref",
      allocatedAmount: "32096.00",
    },
    {
      customerId: "cust-1",
      allocationKey: "rcpt-360-jun:1",
      receiptGuid: "rcpt-360-jun",
      receiptNumber: "360",
      receiptType: "Receipt",
      receiptDate: "2026-06-15",
      billReference: "360",
      allocationType: "new_ref",
      allocatedAmount: "200000.00",
    },
  ];
  const unresolved = new Set();
  const payments = matchPayments(invoices, allocations, unresolved);
  assert.equal(unresolved.size, 0);
  const sum0038 = (payments.get("inv-0038") ?? []).reduce((s, p) => s + Number(p.allocatedAmount), 0);
  const sum2500 = (payments.get("inv-2500") ?? []).reduce((s, p) => s + Number(p.allocatedAmount), 0);
  assert.equal(sum0038, 599848);
  assert.equal(sum2500, 200000);
});

test("0.7.15 Bug 1B Safety: Simultaneously live colliding advance refs remain ambiguous", () => {
  const invoices = [
    {
      tallyGuid: "inv-late",
      voucherNumber: "MUI/26-27/2500",
      voucherDate: "2026-06-16",
      customerId: "cust-1",
      billReferences: ["MUI/26-27/2500"],
      advanceDraws: [{ billReference: "360", allocatedAmount: "200000.00", allocationKey: "inv-late:1:360" }],
      onAccountDebit: "0",
    },
  ];
  // Opening Advance "360" was NOT exhausted before Receipt #360 opened on 2026-06-15 -> both are live on 2026-06-16!
  const allocations = [
    {
      customerId: "cust-1",
      allocationKey: "opening:cust-1:360",
      receiptGuid: "opening:cust-1",
      receiptNumber: "Opening",
      receiptType: "Opening Advance",
      receiptDate: "2026-04-01",
      billReference: "360",
      allocationType: "advance",
      allocatedAmount: "507752.00",
    },
    {
      customerId: "cust-1",
      allocationKey: "rcpt-360-jun:1",
      receiptGuid: "rcpt-360-jun",
      receiptNumber: "360",
      receiptType: "Receipt",
      receiptDate: "2026-06-15",
      billReference: "360",
      allocationType: "new_ref",
      allocatedAmount: "200000.00",
    },
  ];
  const unresolved = new Set();
  const payments = matchPayments(invoices, allocations, unresolved);
  assert.equal(unresolved.has("inv-late"), true);
  assert.equal((payments.get("inv-late") ?? []).length, 0);
});

test("0.7.15 Bug 2A: Sales invoice split partly to On Account matches unconsumed New Ref excess from the same Receipt", () => {
  const salesVoucher = {
    guid: "inv-5237",
    voucherNumber: "MUI/26-27/5237",
    voucherDate: "2026-08-26",
    billAllocations: [
      { allocationType: "new_ref", billReference: "MUI/26-27/5237", allocatedAmount: "315486.00", ledgerName: "Shri Hari Traders", sourcePayload: { rawAmount: "-315486.00" } },
      { allocationType: "on_account", billReference: "", allocatedAmount: "10965.00", ledgerName: "Shri Hari Traders", sourcePayload: { rawAmount: "-10965.00" } },
    ],
  };
  const onAcct = salesOnAccountDebit(salesVoucher, "cust-1", customers);
  assert.equal(onAcct, "10965");

  const invoices = [
    {
      tallyGuid: "inv-5237",
      voucherNumber: "MUI/26-27/5237",
      voucherDate: "2026-08-26",
      customerId: "cust-1",
      billReferences: ["MUI/26-27/5237"],
      advanceDraws: [],
      onAccountDebit: onAcct,
    },
  ];
  const allocations = [
    {
      customerId: "cust-1",
      allocationKey: "rcpt-768:1",
      receiptGuid: "rcpt-768",
      receiptNumber: "768",
      receiptType: "Receipt",
      receiptDate: "2026-08-27",
      billReference: "MUI/26-27/5237",
      allocationType: "agst_ref",
      allocatedAmount: "315486.00",
    },
    {
      customerId: "cust-1",
      allocationKey: "rcpt-768:2",
      receiptGuid: "rcpt-768",
      receiptNumber: "768",
      receiptType: "Receipt",
      receiptDate: "2026-08-27",
      billReference: "768",
      allocationType: "new_ref",
      allocatedAmount: "8395.00",
    },
  ];
  const payments = matchPayments(invoices, allocations);
  const total = (payments.get("inv-5237") ?? []).reduce((s, p) => s + Number(p.allocatedAmount), 0);
  assert.equal(total, 323881);
});

test("0.7.15 Bug 2B Safety: Receipt New Ref already consumed by another invoice is never double-counted for On Account split", () => {
  const invoices = [
    {
      tallyGuid: "inv-1",
      voucherNumber: "MUI/26-27/5237",
      voucherDate: "2026-08-26",
      customerId: "cust-1",
      billReferences: ["MUI/26-27/5237"],
      advanceDraws: [],
      onAccountDebit: "10965",
    },
    {
      tallyGuid: "inv-2",
      voucherNumber: "MUI/26-27/5400",
      voucherDate: "2026-08-29",
      customerId: "cust-1",
      billReferences: ["MUI/26-27/5400"],
      advanceDraws: [{ billReference: "768", allocatedAmount: "8395.00", allocationKey: "inv-2:1:768" }],
      onAccountDebit: "0",
    },
  ];
  const allocations = [
    {
      customerId: "cust-1",
      allocationKey: "rcpt-768:1",
      receiptGuid: "rcpt-768",
      receiptNumber: "768",
      receiptType: "Receipt",
      receiptDate: "2026-08-27",
      billReference: "MUI/26-27/5237",
      allocationType: "agst_ref",
      allocatedAmount: "315486.00",
    },
    {
      customerId: "cust-1",
      allocationKey: "rcpt-768:2",
      receiptGuid: "rcpt-768",
      receiptNumber: "768",
      receiptType: "Receipt",
      receiptDate: "2026-08-27",
      billReference: "768",
      allocationType: "new_ref",
      allocatedAmount: "8395.00",
    },
  ];
  const payments = matchPayments(invoices, allocations);
  const sum1 = (payments.get("inv-1") ?? []).reduce((s, p) => s + Number(p.allocatedAmount), 0);
  const sum2 = (payments.get("inv-2") ?? []).reduce((s, p) => s + Number(p.allocatedAmount), 0);
  assert.equal(sum1, 315486);
  assert.equal(sum2, 8395);
});

test("0.7.16 End-to-End: Opening Advance ('360' ₹5,07,752) wins over raw prior-FY New Ref ('360' ₹25,316) even when a later June Receipt #360 exists", async () => {
  const cust = { customerId: "cust-hari", tallyLedgerGuid: "g-hari", ledgerName: "Shri Hari Traders" };
  const billXml = (ref, amt, type = "Agst Ref") =>
    `<BILLALLOCATIONS.LIST><NAME>${ref}</NAME><BILLTYPE>${type}</BILLTYPE><AMOUNT>${amt}</AMOUNT></BILLALLOCATIONS.LIST>`;
  const ledXml = (name, amt, bills = "") =>
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${name}</LEDGERNAME><AMOUNT>${amt}</AMOUNT>${bills}</ALLLEDGERENTRIES.LIST>`;
  const vXml = ({ guid, type, number, date, amount, entries, inv = "" }) =>
    `<VOUCHER><GUID>${guid}</GUID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${number}</VOUCHERNUMBER><VOUCHERAMOUNT>${amount}</VOUCHERAMOUNT><DATE>${date}</DATE><PARTYLEDGERNAME>${cust.ledgerName}</PARTYLEDGERNAME><ISCANCELLED>No</ISCANCELLED>${entries}${inv}</VOUCHER>`;
  const invLine = `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>TMT BARS - 10 MM</STOCKITEMNAME><ACTUALQTY>9020 Kgs</ACTUALQTY><BILLEDQTY>9020 Kgs</BILLEDQTY><AMOUNT>506542</AMOUNT></ALLINVENTORYENTRIES.LIST>`;

  const currentVouchers = [
    vXml({
      guid: "s0038", type: "Sales", number: "MUI/26-27/0038", date: "20260401", amount: "599848",
      entries: ledXml(cust.ledgerName, "-599848", billXml("360", "-507752", "Agst Ref") + billXml("MUI/26-27/0038", "-92096", "New Ref")) + ledXml("Sale of TMT Bars (SGST)", "599848"),
      inv: invLine,
    }),
    vXml({ guid: "r5", type: "Receipt", number: "5", date: "20260401", amount: "60000", entries: ledXml(cust.ledgerName, "60000", billXml("MUI/26-27/0038", "60000")) + ledXml("Bank", "-60000") }),
    vXml({ guid: "r16", type: "Receipt", number: "16", date: "20260402", amount: "32096", entries: ledXml(cust.ledgerName, "32096", billXml("MUI/26-27/0038", "32096")) + ledXml("Bank", "-32096") }),
    vXml({ guid: "r360-jun", type: "Receipt", number: "360", date: "20260615", amount: "200000", entries: ledXml(cust.ledgerName, "200000", billXml("360", "200000", "New Ref")) + ledXml("Bank", "-200000") }),
  ];
  const priorVouchers = [
    vXml({ guid: "r360-mar", type: "Receipt", number: "360", date: "20260317", amount: "25316", entries: ledXml(cust.ledgerName, "25316", billXml("360", "25316", "New Ref")) + ledXml("Bank", "-25316") }),
    vXml({ guid: "r500-mar", type: "Receipt", number: "500", date: "20260327", amount: "482436", entries: ledXml(cust.ledgerName, "482436", billXml("360", "482436", "Agst Ref")) + ledXml("Bank", "-482436") }),
  ];
  const openingLedgerXml = `<ENVELOPE><BODY><DATA><COLLECTION><LEDGER NAME="${cust.ledgerName}"><OPENINGBALANCE>507752.00</OPENINGBALANCE><BILLALLOCATIONS.LIST><NAME>360</NAME><BILLDATE>20260317</BILLDATE><OPENINGBALANCE>507752.00</OPENINGBALANCE></BILLALLOCATIONS.LIST></LEDGER></COLLECTION></DATA></BODY></ENVELOPE>`;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = String(init?.body ?? "");
    if (body.includes("<TYPE>Ledger</TYPE>")) return new Response(openingLedgerXml, { status: 200 });
    const list = String(url).includes("prior") ? priorVouchers : currentVouchers;
    const from = /<SVFROMDATE[^>]*>(\d{8})<\/SVFROMDATE>/.exec(body)?.[1];
    const to = /<SVTODATE[^>]*>(\d{8})<\/SVTODATE>/.exec(body)?.[1];
    const filtered = list.filter((x) => {
      const d = /<DATE>(\d{8})<\/DATE>/.exec(x)?.[1] ?? "";
      return !from || (d >= from && d <= to);
    });
    return new Response(`<ENVELOPE><BODY><DATA><COLLECTION>${filtered.join("")}</COLLECTION></DATA></BODY></ENVELOPE>`, { status: 200 });
  };
  try {
    const ctx = {
      config: { tallyUrl: "https://curr-tally.invalid", tallyCompanyName: "FY 26-27" },
      activeCompany: { name: "FY 26-27", booksFrom: "2026-04-01" },
      resolveTarget: async () => ({ config: { tallyUrl: "https://prior-tally.invalid", tallyCompanyName: "FY 25-26" }, activeCompany: { name: "FY 25-26", booksFrom: "2025-04-01" } }),
    };
    const priorContinuation = { company: { name: "FY 25-26", guid: "g", booksFrom: "2025-04-01" }, dateFrom: "2026-03-15", dateTo: "2026-03-31" };
    const unitConversions = [{ uomCode: "Kgs", tonnesPerUnit: "0.001" }];
    // 1. TOD Q1
    const todEv = await fetchLiveTodEvidence({
      payload: {
        voucherSyncRunId: "sync-tod-1",
        voucherScope: {
          dateFrom: "2026-04-01", dateTo: "2026-06-30", chunkDays: 31,
          customers: [cust], eligibleStockItemNames: ["TMT BARS - 10 MM"], unitConversions,
          paymentCheck: { dueDays: 25, readTo: "2026-06-30", holidays: [], nonWorkingIsoWeekdays: [7] },
          priorContinuation,
        },
      },
    }, ctx);
    const agg = todEv.customerAggregates[0];
    assert.equal(agg.eligibleTonnes, "9.02");
    assert.equal(agg.paymentChecks[0].counted, true);
    assert.equal(agg.paymentChecks[0].paidByDueDate, "599848");

    // 2. CD FY 26-27
    const cdEv = await fetchLiveCdEvidence({
      payload: {
        voucherSyncRunId: "sync-cd-1",
        voucherScope: {
          dateFrom: "2026-04-01", dateTo: "2026-06-30", chunkDays: 31,
          cdDiscountBasis: "amount_per_tonne",
          customers: [cust], eligibleStockItemNames: ["TMT BARS - 10 MM"], unitConversions,
          priorContinuation,
        },
      },
    }, ctx);
    const rule = {
      id: "r1", versionNumber: 1, cdDiscountBasis: "amount_per_tonne",
      calendar: { activeHolidayDates: [], nonWorkingIsoWeekdays: [7] },
      segments: [{ id: "seg1", label: "3 working days", allowedWorkingDays: 3, amountPerTonne: "500" }],
      customerSegments: { [cust.customerId]: 0 },
    };
    const cdRes = evaluateCashDiscountSettlements(rule, "2026-06-30", cdEv.invoices, cdEv.customerCredits);
    assert.equal(cdRes.results[0].paidByDeadline, "599848.00");
    assert.equal(cdRes.results[0].category, "full_payment");
  } finally {
    globalThis.fetch = origFetch;
  }
});
