import Decimal from "decimal.js";
import { buildCollectionExportXml, extractBlocks, getAttribute, getTagText, postTallyXml } from "../tally/xml.mjs";

const OPENING_LEDGER_BATCH = 25;

function normalized(value) { return String(value ?? "").trim().toLowerCase(); }
function tallyString(value) { return `"${String(value ?? "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`; }

/**
 * Reads each customer's Tally Ledger opening balance and opening bill allocations
 * (BillAllocations.Name + BillAllocations.OpeningBalance) on the first day of the
 * financial year (e.g. 1 April).
 *
 * Returns:
 * - onAccountBalances: Map<normalizedLedgerName, Decimal>
 *     Credit (+) / Debit (−) not tied to any opening bill.
 * - openingAdvanceAllocations: Array<SettlementAllocation>
 *     Every positive (credit) opening bill allocation emitted as an "advance"
 *     allocation dated `openingDate` (e.g. FY start), so invoices drawing a
 *     prior-FY advance reference (even >60 days old, like Ref "360") resolve
 *     cleanly in both Cash Discount and Turnover Discount.
 */
export async function readOpeningBalances(customers, context, openingDate) {
  const onAccountBalances = new Map();
  const openingAdvanceAllocations = [];
  if (!Array.isArray(customers) || !customers.length) return { onAccountBalances, openingAdvanceAllocations };
  const byName = new Map(customers.map((customer) => [normalized(customer.ledgerName), customer]));
  for (let index = 0; index < customers.length; index += OPENING_LEDGER_BATCH) {
    if (context.isCancelled?.()) throw new Error("This Tally check was stopped.");
    const batch = customers.slice(index, index + OPENING_LEDGER_BATCH);
    const xml = buildCollectionExportXml({
      collectionName: "Meenakshi Opening Bills",
      tallyType: "Ledger",
      fetchFields: "Name,OpeningBalance,BillAllocations.Name,BillAllocations.OpeningBalance",
      companyName: context.activeCompany?.name,
      formulae: [{ name: "MeenakshiOpeningLedger", formula: batch.map((customer) => `($$IsEqual:$Name:${tallyString(customer.ledgerName)})`).join(" OR ") }],
      filterNames: ["MeenakshiOpeningLedger"],
    });
    const response = await postTallyXml(context.config.tallyUrl, xml, { timeoutMs: 45_000, retries: 2, operation: "Read customer opening balances" });
    for (const ledgerXml of extractBlocks(response, "LEDGER")) {
      const name = getAttribute(ledgerXml.slice(0, ledgerXml.indexOf(">") + 1), "NAME") || getTagText(extractBlocks(ledgerXml, "NAME.LIST")[0] ?? "", "NAME");
      const amountOf = (block) => new Decimal(String(getTagText(block, "OPENINGBALANCE") ?? "").replace(/[^0-9.-]/g, "") || 0);
      const bills = extractBlocks(ledgerXml, "BILLALLOCATIONS.LIST");
      let withoutBills = ledgerXml;
      for (const bill of bills) withoutBills = withoutBills.replace(bill, "");
      const opening = amountOf(withoutBills);
      const billTotal = bills.reduce((total, bill) => total.plus(amountOf(bill)), new Decimal(0));
      const key = normalized(name);
      onAccountBalances.set(key, opening.minus(billTotal));

      const customer = byName.get(key);
      if (customer && openingDate) {
        const totalsByRef = new Map();
        for (const bill of bills) {
          const billName = getTagText(bill, "NAME");
          const billAmount = amountOf(bill);
          // Positive OPENINGBALANCE on a Sundry Debtor ledger is a credit/advance carried forward.
          if (!billName || billAmount.lte(0)) continue;
          const refKey = billName.trim();
          totalsByRef.set(refKey, (totalsByRef.get(refKey) ?? new Decimal(0)).plus(billAmount));
        }
        for (const [billReference, amount] of totalsByRef.entries()) {
          openingAdvanceAllocations.push({
            customerId: customer.customerId,
            customerLedgerName: customer.ledgerName,
            receiptGuid: `opening:${customer.customerId}:${billReference.toLowerCase()}`,
            receiptNumber: "Opening",
            receiptType: "Opening Advance",
            receiptDate: openingDate,
            billReference,
            targetVoucherGuid: null,
            allocationType: "advance",
            allocatedAmount: amount.toFixed(2),
            allocationKey: `opening:${customer.customerId}:${billReference.toLowerCase()}`,
          });
        }
      }
    }
    if (index + OPENING_LEDGER_BATCH < customers.length) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  return { onAccountBalances, openingAdvanceAllocations };
}
