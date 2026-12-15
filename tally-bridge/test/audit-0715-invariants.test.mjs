import assert from "node:assert/strict";
import test from "node:test";
import { matchPayments, salesOnAccountDebit } from "../src/commands/payment-matching.mjs";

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
