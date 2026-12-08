import type { CdSettlementRow } from "./cash-discount-settlements";

const businessDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});

export function cdWindowExpired(row: CdSettlementRow) {
  return row.category === "awaiting_payment" && row.windowDeadline.slice(0, 10) < businessDate.format(new Date());
}

export function cdResultAmount(row: CdSettlementRow) {
  if (row.reviewedCredit) return { label: "Remaining credit", amount: row.reviewedCredit.remaining };
  if (row.status === "credited") return { label: "Already credited", amount: Number(row.alreadyCredited) };
  const amount = Number(row.creditAmount || 0);
  if (row.category === "awaiting_payment") return { label: "Potential discount", amount: Number(row.discountAmount) };
  if (row.category === "needs_review" || row.category === "over_ninety_percent" || row.creditNoteReviewRequired) {
    return { label: amount > 0 ? "Proposed credit for review" : "Credit available now", amount };
  }
  return { label: "Discount earned", amount: row.category === "not_eligible" ? 0 : amount };
}

export function cdPaymentUnmatched(row: CdSettlementRow) {
  return /could not be matched uniquely/i.test(row.reviewMessage ?? "");
}
