"use client";

import { useState } from "react";
import { apiRequest } from "@/lib/api";
import { accessToken } from "./workspace";
import { Button, formatMoney } from "./ui";

type Evidence = { limited?: boolean; vouchers: Array<{
  voucher_number: string | null; voucher_date: string; gross_amount: string | number;
  bills: Array<{ reference: string | null; amount: number | string }>;
}> };

export function BillReviewEvidence({ companyId, customerId, customerGuid, from, to, kind }: {
  companyId: string; customerId?: string; customerGuid?: string; from: string; to: string;
  kind: "receipt" | "credit_note";
}) {
  const [result, setResult] = useState<Evidence | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = kind === "receipt" ? "receipts" : "credit notes";
  async function load() {
    setBusy(true);
    setError("");
    try {
      const token = await accessToken();
      if (!token) throw new Error("Sign in to view saved vouchers.");
      const params = new URLSearchParams({ billReview: "1", voucherKind: kind, dateFrom: from, dateTo: to, limit: "50" });
      if (customerId) params.set("customerId", customerId);
      else if (customerGuid) params.set("customerGuid", customerGuid);
      setResult(await apiRequest<Evidence>(token, `/api/companies/${companyId}/vouchers?${params}`));
    } catch {
      setError("Could not load saved vouchers. Try again or check the customer ledger in Tally.");
    } finally { setBusy(false); }
  }
  return <div>
    {!result && <Button className="button-secondary" disabled={busy} onClick={() => void load()}>{busy ? "Loading vouchers..." : `View customer ${label} and bill references`}</Button>}
    {error && <p role="alert">{error}</p>}
    {result && <>
      <p>Synced {label} for this customer from {from} through {to}.</p>
      {result.vouchers.map((v, i) => <details key={i}>
        <summary>{kind === "receipt" ? "Receipt" : "CN"} {v.voucher_number} / {v.voucher_date} / {formatMoney(v.gross_amount)}</summary>
        {v.bills.length ? v.bills.map((bill, j) => <p key={j}>{bill.reference || "No bill reference"} / {formatMoney(bill.amount)}</p>) : <p>Bill allocation unavailable in saved evidence. Check this voucher in Tally.</p>}
      </details>)}
      {!result.vouchers.length && <p>No matching vouchers in saved evidence. Check the customer ledger in Tally.</p>}
      {result.limited && <p>Only part of the saved evidence is shown. Open Tally for the complete ledger.</p>}
    </>}
  </div>;
}
