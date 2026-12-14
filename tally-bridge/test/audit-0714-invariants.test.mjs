import test from "node:test";
import assert from "node:assert/strict";
import { fetchLiveCdEvidence } from "../src/commands/live-cd-evidence.mjs";
import { evaluateCashDiscountSettlements } from "../src/local-cd-settlement-evaluator.mjs";
import { fetchLiveTodEvidence } from "../src/commands/live-tod-evidence.mjs";

const customer = { customerId: "cust-1", tallyLedgerGuid: "cust-1", ledgerName: "Test Customer" };
const cdRule = {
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

async function runMock(vouchersByUrl, openingXml, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    const body = String(request.body);
    if (body.includes("<TYPE>Ledger</TYPE>")) {
      return new Response(`<ENVELOPE>${openingXml || ""}</ENVELOPE>`);
    }
    const list = vouchersByUrl[String(url)] ?? [];
    const from = /<SVFROMDATE TYPE="Date">(\d{8})/.exec(body)?.[1];
    const to = /<SVTODATE TYPE="Date">(\d{8})/.exec(body)?.[1];
    const selected = list.filter((value) => {
      const date = /<DATE>(\d{8})/.exec(value)?.[1];
      return !from || (date >= from && date <= to);
    });
    return new Response(`<ENVELOPE>${selected.join("")}</ENVELOPE>`);
  };
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

const baseContext = {
  config: { tallyUrl: "https://fy25.invalid" },
  activeCompany: { name: "FY 25-26", booksFrom: "2025-04-01" },
  resolveTarget: async (company) =>
    company?.name === "FY 26-27"
      ? { config: { tallyUrl: "https://fy26.invalid" }, activeCompany: { name: "FY 26-27", booksFrom: "2026-04-01" } }
      : null,
};

const baseCdScope = {
  purpose: "live_cd_evaluation",
  dateFrom: "2025-04-01",
  dateTo: "2026-03-31",
  cdDiscountBasis: "amount_per_tonne",
  customers: [customer],
  eligibleStockItemGuids: ["steel"],
  unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
};

const baseTodScope = (from, to, extra = {}) => ({
  purpose: "live_tod_evaluation",
  dateFrom: from,
  dateTo: to,
  customers: [customer],
  eligibleStockItemGuids: ["steel"],
  unitConversions: [{ uomCode: "MT", tonnesPerUnit: "1" }],
  paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: to },
  cdPaymentContext: {
    calendar: { activeHolidayDates: [], nonWorkingIsoWeekdays: [7] },
    customerRates: { "cust-1": { amountPerTonne: "500", allowedWorkingDays: 3 } },
  },
  ...extra,
});

test("0.7.14 Bug 1 (CD <-> TOD parity): multi-bill CD CN credited in CD also settles bill in TOD (Venkateswara 3867 & JK Steels 9383)", async () => {
  const fy25 = [
    voucher({ guid: "s3867", type: "Sales", number: "MUI/25-26/3867", amount: "638714", date: "20250707",
      entries: ledger(customer.ledgerName, "-638714", [["MUI/25-26/3867", "-638714", "New Ref"]]), inventory: invLine("11.04") }),
    voucher({ guid: "r3867", type: "Receipt", number: "220", amount: "633194", date: "20250712",
      entries: ledger(customer.ledgerName, "633194", [["MUI/25-26/3867", "633194"]]) }),
    voucher({ guid: "cn105", type: "Credit Note", number: "105", amount: "10520", date: "20250717",
      narration: "Being Cash Discount allowed agst. B.No. 3867 & 3500 (21.040 x 500)",
      entries: ledger(customer.ledgerName, "10520", [["MUI/25-26/3867", "283"], ["MUI/25-26/3500", "10237"]]) + ledger("Discount Allowed", "-10520") }),
    voucher({ guid: "s9383", type: "Sales", number: "MUI/25-26/9383", amount: "678332", date: "20251223",
      entries: ledger(customer.ledgerName, "-678332", [["MUI/25-26/9383", "-678332", "New Ref"]]), inventory: invLine("12.04") }),
    voucher({ guid: "r568", type: "Receipt", number: "568", amount: "672332", date: "20251227",
      entries: ledger(customer.ledgerName, "672332", [["MUI/25-26/9383", "672332"]]) }),
  ];
  const fy26 = [
    voucher({ guid: "cn89", type: "Credit Note", number: "89", amount: "12060", date: "20260721",
      narration: "Being Discount allowed vide B.No.9383 & 10479(24.120@500)",
      entries: ledger(customer.ledgerName, "12060", [["MUI/26-27/0100", "12060"]]) + ledger("Discount Allowed", "-12060") }),
  ];

  await runMock({ "https://fy25.invalid": fy25, "https://fy26.invalid": fy26 }, "", async () => {
    const q2 = await fetchLiveTodEvidence({ payload: { voucherScope: baseTodScope("2025-07-01", "2025-09-30", { paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2025-11-14" } }) } }, baseContext);
    const check3867 = q2.customerAggregates[0].paymentChecks.find((c) => c.voucherNumber === "MUI/25-26/3867");
    assert.equal(check3867.counted, true);
    assert.equal(check3867.reason, "paid_in_full_on_time");

    const q3 = await fetchLiveTodEvidence({
      payload: {
        voucherScope: baseTodScope("2025-10-01", "2025-12-31", {
          paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2026-02-14" },
          creditNoteReadTo: "2026-03-31",
          creditNoteContinuation: { company: { name: "FY 26-27" }, dateFrom: "2026-04-01", dateTo: "2026-11-30" },
        }),
      },
    }, baseContext);
    const check9383 = q3.customerAggregates[0].paymentChecks.find((c) => c.voucherNumber === "MUI/25-26/9383");
    assert.equal(check9383.counted, true);
    assert.equal(check9383.reason, "paid_in_full_on_time");
  });
});

test("0.7.14 Bug 2: Reused invoice-named advance ref allocates FIFO across Phoenix & Co 4591, 5346, and 10217 in both CD and TOD", async () => {
  const fy25 = [
    voucher({ guid: "r731", type: "Receipt", number: "731", amount: "1800000", date: "20250725",
      entries: ledger(customer.ledgerName, "1800000", [["MUI/25-26/4591", "1800000", "New Ref"]]) }),
    voucher({ guid: "s4591", type: "Sales", number: "MUI/25-26/4591", amount: "1857040", date: "20250725",
      entries: ledger(customer.ledgerName, "-1857040", [["MUI/25-26/4591", "-1857040", "Agst Ref"]]), inventory: invLine("32.06") }),
    voucher({ guid: "r786", type: "Receipt", number: "786", amount: "41010", date: "20250728",
      entries: ledger(customer.ledgerName, "41010", [["MUI/25-26/4591", "41010"]]) }),
    voucher({ guid: "s5346", type: "Sales", number: "MUI/25-26/5346", amount: "574327", date: "20250818",
      entries: ledger(customer.ledgerName, "-574327", [["MUI/25-26/4591", "-4580", "Agst Ref"], ["MUI/25-26/5346", "-569747", "New Ref"]]), inventory: invLine("10.02") }),
    voucher({ guid: "r609", type: "Receipt", number: "609", amount: "566317", date: "20250822",
      entries: ledger(customer.ledgerName, "566317", [["MUI/25-26/5346", "566317"]]) }),
    voucher({ guid: "cn163", type: "Credit Note", number: "163", amount: "16030", date: "20250823",
      narration: "Being amount credited twds Discount allowed agst. B.No. 4591 (32.060 x 500)",
      entries: ledger(customer.ledgerName, "16030", [["MUI/25-26/4591", "16030"]]) + ledger("Discount Allowed", "-16030") }),
    voucher({ guid: "r392", type: "Receipt", number: "392", amount: "377750", date: "20260122",
      entries: ledger(customer.ledgerName, "377750", [["MUI/25-26/4591", "377750"]]) }),
    voucher({ guid: "s10217", type: "Sales", number: "MUI/25-26/10217", amount: "373170", date: "20260123",
      entries: ledger(customer.ledgerName, "-373170", [["MUI/25-26/4591", "-373170", "Agst Ref"]]), inventory: invLine("6.91") }),
  ];

  await runMock({ "https://fy25.invalid": fy25 }, "", async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseCdScope, dateFrom: "2025-07-20", dateTo: "2026-01-30" } } }, baseContext);
    const cd = evaluateCashDiscountSettlements(cdRule, "2026-02-10", ev.invoices, ev.customerCredits);
    const r4591 = cd.results.find((r) => r.invoiceNumber === "MUI/25-26/4591");
    const r5346 = cd.results.find((r) => r.invoiceNumber === "MUI/25-26/5346");
    const r10217 = cd.results.find((r) => r.invoiceNumber === "MUI/25-26/10217");
    assert.equal(r4591.paidByDeadline, "1841010.00");
    assert.equal(r4591.status, "credited");
    assert.equal(r5346.status, "not_eligible"); // paid late, NOT unresolved needs_review
    assert.equal(r10217.paidByDeadline, "373170.00");
    assert.equal(r10217.category, "full_payment");
    assert.equal(r10217.status, "ready");

    const q2 = await fetchLiveTodEvidence({ payload: { voucherScope: baseTodScope("2025-07-01", "2025-09-30", { paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2025-11-14" } }) } }, baseContext);
    const c4591 = q2.customerAggregates[0].paymentChecks.find((c) => c.voucherNumber === "MUI/25-26/4591");
    assert.equal(c4591.counted, true);
    assert.equal(c4591.reason, "paid_in_full_on_time");
  });
});

test("0.7.14 Bug 3: Credit Note Agst Ref topping up an Opening Advance ref resolves cleanly (AKS Traders 4102) without double-counting invoice CNs", async () => {
  const openingXml = `<LEDGER NAME="${xml(customer.ledgerName)}"><OPENINGBALANCE>5705.00</OPENINGBALANCE><BILLALLOCATIONS.LIST><NAME>183</NAME><BILLDATE>20240908</BILLDATE><OPENINGBALANCE>5705.00</OPENINGBALANCE></BILLALLOCATIONS.LIST></LEDGER>`;
  const fy25 = [
    voucher({ guid: "cn38", type: "Credit Note", number: "38", amount: "5023", date: "20250709",
      narration: "Being amount credited twds TOD for the month of Oct - Dec' 24 (20.090 x250)",
      entries: ledger(customer.ledgerName, "5023", [["183", "5023"]]) + ledger("Discount Allowed", "-5023") }),
    voucher({ guid: "s4102", type: "Sales", number: "MUI/25-26/4102", amount: "677577", date: "20250711",
      entries: ledger(customer.ledgerName, "-677577", [["183", "-10728", "Agst Ref"], ["MUI/25-26/4102", "-666849", "New Ref"]]), inventory: invLine("11.45") }),
    voucher({ guid: "r410", type: "Receipt", number: "410", amount: "665583.89", date: "20250714",
      entries: ledger(customer.ledgerName, "665583.89", [["MUI/25-26/4102", "665583.89"]]) }),
    voucher({ guid: "j419", type: "Journal", number: "419", amount: "1265.11", date: "20250714",
      entries: ledger(customer.ledgerName, "1265.11", [["MUI/25-26/4102", "1265.11"]]) }),
  ];

  await runMock({ "https://fy25.invalid": fy25 }, openingXml, async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseCdScope, dateFrom: "2025-04-01", dateTo: "2025-07-20" } } }, baseContext);
    const cd = evaluateCashDiscountSettlements(cdRule, "2025-07-30", ev.invoices, ev.customerCredits);
    const row = cd.results.find((r) => r.invoiceNumber === "MUI/25-26/4102");
    assert.equal(row.paidByDeadline, "677577.00");
    assert.equal(row.category, "full_payment");
    assert.equal(row.status, "ready");

    const q2 = await fetchLiveTodEvidence({ payload: { voucherScope: baseTodScope("2025-07-01", "2025-09-30", { paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2025-11-14" } }) } }, baseContext);
    const c4102 = q2.customerAggregates[0].paymentChecks.find((c) => c.voucherNumber === "MUI/25-26/4102");
    assert.equal(c4102.counted, true);
    assert.equal(c4102.reason, "paid_in_full_on_time");
  });
});

test("0.7.14 Bug 4: Credit Notes reconciled by signed On Account line never fail excessive/reversal checks (Sri Muthammal CN #209 & Sri Arumuga CN #229)", async () => {
  const fy25 = [
    voucher({ guid: "s4701", type: "Sales", number: "MUI/25-26/4701", amount: "410029", date: "20250729",
      entries: ledger(customer.ledgerName, "-410029", [["MUI/25-26/4701", "-410029", "New Ref"]]), inventory: invLine("7.06") }),
    voucher({ guid: "s5378", type: "Sales", number: "MUI/25-26/5378", amount: "699536", date: "20250819",
      entries: ledger(customer.ledgerName, "-699536", [["MUI/25-26/5378", "-699536", "New Ref"]]), inventory: invLine("12.19") }),
    voucher({ guid: "cn171", type: "Credit Note", number: "171", amount: "9625", date: "20250823",
      narration: "Being amount credited twds Discount allowed agst. B.No. 4701 & 5378 (19.250 x 500)",
      entries: ledger(customer.ledgerName, "9625", [["MUI/25-26/4701", "9625"]]) + ledger("Discount Allowed", "-9625") }),
    voucher({ guid: "s6154", type: "Sales", number: "MUI/25-26/6154", amount: "920110", date: "20250911",
      entries: ledger(customer.ledgerName, "-920110", [["MUI/25-26/6154", "-920110", "New Ref"]]), inventory: invLine("16.16") }),
    voucher({ guid: "r319", type: "Receipt", number: "319", amount: "908515", date: "20250912",
      entries: ledger(customer.ledgerName, "908515", [["MUI/25-26/6154", "908515"]]) }),
    voucher({ guid: "s6789", type: "Sales", number: "MUI/25-26/6789", amount: "620785", date: "20250929",
      entries: ledger(customer.ledgerName, "-620785", [["MUI/25-26/6789", "-620785", "New Ref"]]), inventory: invLine("10.94") }),
    voucher({ guid: "r774", type: "Receipt", number: "774", amount: "615315", date: "20250930",
      entries: ledger(customer.ledgerName, "615315", [["MUI/25-26/6789", "615315"]]) }),
    voucher({ guid: "s7450", type: "Sales", number: "MUI/25-26/7450", amount: "686900", date: "20251027",
      entries: ledger(customer.ledgerName, "-686900", [["MUI/25-26/7450", "-686900", "New Ref"]]), inventory: invLine("12.15") }),
    voucher({ guid: "r524", type: "Receipt", number: "524", amount: "680825", date: "20251029",
      entries: ledger(customer.ledgerName, "680825", [["MUI/25-26/7450", "680825"]]) }),
    voucher({ guid: "cn209", type: "Credit Note", number: "209", amount: "19625", date: "20251217",
      narration: "Being Cash Discount allowed to party vide B.No.6154, 6789 & 7450 (39.250 x 500/-)",
      entries: ledger(customer.ledgerName, "19625", [
        ["MUI/25-26/5378", "6095"], ["MUI/25-26/6154", "11595"], ["MUI/25-26/4701", "607"],
        ["MUI/25-26/6789", "335"], ["MUI/25-26/7450", "6075"], ["", "-5082", "On Account"],
      ]) + ledger("Discount Allowed", "-19625") }),
    // Sri Arumuga CN #229 TOD reversal balanced by positive On Account
    voucher({ guid: "s3761", type: "Sales", number: "MUI/25-26/3761", amount: "419132", date: "20250704",
      entries: ledger(customer.ledgerName, "-419132", [["MUI/25-26/3761", "-419132", "New Ref"]]), inventory: invLine("7.23") }),
    voucher({ guid: "cn229", type: "Credit Note", number: "229", amount: "8315", date: "20251217",
      narration: "Being amount credited twds TOD for the month of Apr - Jun' 25 (33.260 x 250)",
      entries: ledger(customer.ledgerName, "8315", [["MUI/25-26/3761", "-763"], ["", "9078", "On Account"]]) + ledger("Discount Allowed", "-8315") }),
  ];

  await runMock({ "https://fy25.invalid": fy25 }, "", async () => {
    const ev = await fetchLiveCdEvidence({ payload: { voucherScope: { ...baseCdScope, dateFrom: "2025-07-01", dateTo: "2025-12-20" } } }, baseContext);
    const cd = evaluateCashDiscountSettlements(cdRule, "2025-12-30", ev.invoices, ev.customerCredits);
    for (const num of ["MUI/25-26/4701", "MUI/25-26/5378", "MUI/25-26/6154", "MUI/25-26/6789", "MUI/25-26/7450"]) {
      const row = cd.results.find((r) => r.invoiceNumber === num);
      assert.equal(row.status, "credited", `${num} should be credited`);
    }
    const row3761 = cd.results.find((r) => r.invoiceNumber === "MUI/25-26/3761");
    assert.equal(row3761.status, "not_eligible");

    const q2 = await fetchLiveTodEvidence({
      payload: {
        voucherScope: baseTodScope("2025-07-01", "2025-09-30", {
          paymentCheck: { dueDays: 25, holidays: [], nonWorkingIsoWeekdays: [7], readTo: "2025-11-14" },
          creditNoteReadTo: "2026-03-31",
        }),
      },
    }, baseContext);
    const c6789 = q2.customerAggregates[0].paymentChecks.find((c) => c.voucherNumber === "MUI/25-26/6789");
    assert.equal(c6789.counted, true);
    assert.equal(c6789.reason, "paid_in_full_on_time");
  });
});

test("0.7.14 Bug 5: Cross-FY multi-bill CN credits both years, same-FY typo stays in review, and otherBills never holds already-credited bill", async () => {
  const fy25 = [
    voucher({ guid: "s11954", type: "Sales", number: "MUI/25-26/11954", amount: "325951", date: "20260317",
      entries: ledger(customer.ledgerName, "-325951", [["MUI/25-26/11954", "-325951", "New Ref"]]), inventory: invLine("5.03") }),
    // Same-FY typo CN #96 (lists 3949 instead of 2949) MUST stay in credit_note_review
    voucher({ guid: "s3107", type: "Sales", number: "MUI/25-26/3107", amount: "409327", date: "20250620",
      entries: ledger(customer.ledgerName, "-409327", [["MUI/25-26/3107", "-409327", "New Ref"]]), inventory: invLine("7.02") }),
    voucher({ guid: "cn96", type: "Credit Note", number: "96", amount: "9425", date: "20250717",
      narration: "Being amount credited twds Discount allowed agst. B.No. 3949 & 3107 (18.850 x 500)",
      entries: ledger(customer.ledgerName, "9425", [["MUI/25-26/3107", "9425"]]) + ledger("Discount Allowed", "-9425") }),
    // Vivekh 5135 already credited by CN #177, must NOT be held by next-FY CN #230 (otherBills)
    voucher({ guid: "s5135", type: "Sales", number: "MUI/25-26/5135", amount: "588605", date: "20250812",
      entries: ledger(customer.ledgerName, "-588605", [["MUI/25-26/5135", "-588605", "New Ref"]]), inventory: invLine("10.17") }),
    voucher({ guid: "cn177", type: "Credit Note", number: "177", amount: "5085", date: "20250823",
      narration: "Being amount credited twds Discount allowed vide B.No.5135 (10.170 x 500)",
      entries: ledger(customer.ledgerName, "5085", [["MUI/25-26/5135", "5085"]]) + ledger("Discount Allowed", "-5085") }),
  ];
  const fy26 = [
    voucher({ guid: "s0038", type: "Sales", number: "MUI/26-27/0038", amount: "600000", date: "20260402",
      entries: ledger(customer.ledgerName, "-600000", [["MUI/26-27/0038", "-600000", "New Ref"]]), inventory: invLine("10.00") }),
    voucher({ guid: "s0068", type: "Sales", number: "MUI/26-27/0068", amount: "590000", date: "20260404",
      entries: ledger(customer.ledgerName, "-590000", [["MUI/26-27/0068", "-590000", "New Ref"]]), inventory: invLine("9.75") }),
    voucher({ guid: "cn3", type: "Credit Note", number: "3", amount: "12390", date: "20260417",
      narration: "Being discount issued agst. B.No.11954, 0038 & 0068 (24.780 x 500/-)",
      entries: ledger(customer.ledgerName, "12390", [["MUI/26-27/0038", "12390"]]) + ledger("Discount Allowed", "-12390") }),
    voucher({ guid: "cn230", type: "Credit Note", number: "230", amount: "5100", date: "20261124",
      narration: "Being cash Discount allowed vide B.No.7820 / 16.11.26 (10.200 x 500/-)",
      entries: ledger(customer.ledgerName, "5100", [["", "5100", "On Account"]]) + ledger("Discount Allowed", "-5100") }),
  ];

  await runMock({ "https://fy25.invalid": fy25, "https://fy26.invalid": fy26 }, "", async () => {
    const ev25 = await fetchLiveCdEvidence({
      payload: {
        voucherScope: {
          ...baseCdScope,
          dateFrom: "2025-06-01",
          dateTo: "2026-03-31",
          creditNoteContinuation: { company: { name: "FY 26-27" }, dateFrom: "2026-04-01", dateTo: "2026-11-30" },
        },
      },
    }, baseContext);
    const cd25 = evaluateCashDiscountSettlements(cdRule, "2026-12-10", ev25.invoices, ev25.customerCredits);
    assert.equal(cd25.results.find((r) => r.invoiceNumber === "MUI/25-26/11954").status, "credited");
    assert.equal(cd25.results.find((r) => r.invoiceNumber === "MUI/25-26/11954").alreadyCredited, "2515.00");
    assert.equal(cd25.results.find((r) => r.invoiceNumber === "MUI/25-26/3107").status, "credit_note_review");
    assert.equal(cd25.results.find((r) => r.invoiceNumber === "MUI/25-26/5135").status, "credited");

    const ev26 = await fetchLiveCdEvidence({
      payload: { voucherScope: { ...baseCdScope, dateFrom: "2026-04-01", dateTo: "2026-04-30" } },
    }, { config: { tallyUrl: "https://fy26.invalid" }, activeCompany: { name: "FY 26-27", booksFrom: "2026-04-01" } });
    const cd26 = evaluateCashDiscountSettlements(cdRule, "2026-05-01", ev26.invoices, ev26.customerCredits);
    assert.equal(cd26.results.find((r) => r.invoiceNumber === "MUI/26-27/0038").status, "credited");
    assert.equal(cd26.results.find((r) => r.invoiceNumber === "MUI/26-27/0038").alreadyCredited, "5000.00");
    assert.equal(cd26.results.find((r) => r.invoiceNumber === "MUI/26-27/0068").status, "credited");
    assert.equal(cd26.results.find((r) => r.invoiceNumber === "MUI/26-27/0068").alreadyCredited, "4875.00");
  });
});
