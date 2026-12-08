"use client";

import { useEffect, useState } from "react";
import { apiRequest } from "@/lib/api";
import { accessToken } from "./workspace";
import { Button, formatMoney } from "./ui";

type Evidence = { customerId?: string; limited?: boolean; vouchers: Array<{
  voucher_number: string | null; voucher_date: string; gross_amount: string | number;
  bills: Array<{ reference: string | null; amount: number | string }>;
}> };

type LedgerVoucher = { number: string; date: string; kind: string; narration?: string; amount: string;
  allocations?: Array<{ billReference?: string; allocatedAmount?: string }> };
type LedgerJob = { id: string; status: string; error?: string; result?: { rows?: LedgerVoucher[]; complete?: boolean } };

export function BillReviewEvidence({ companyId, customerId, customerGuid, from, to, kind, reviewDate }: {
  companyId: string; customerId?: string; customerGuid?: string; from: string; to: string;
  kind: "receipt" | "credit_note"; reviewDate: string;
}) {
  const [result, setResult] = useState<Evidence | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = kind === "receipt" ? "receipts" : "credit notes";
  const [date, setDate] = useState(reviewDate);
  const [job, setJob] = useState<LedgerJob | null>(null);
  const active = !!job && ["queued", "received", "running"].includes(job.status);
  const path = `/api/companies/${companyId}/connector-support`;
  const jobId = job?.id;
  useEffect(() => {
    if (!active || !jobId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const token = await accessToken();
        if (!token) throw new Error();
        const data = await apiRequest<{ job: LedgerJob }>(token, path + "/" + jobId, { cache: "no-store" });
        if (!disposed) { setJob(data.job); setError(""); }
      } catch {
        if (!disposed) setError("Waiting to reconnect to the Tally check.");
      }
      if (!disposed) timer = setTimeout(poll, 5000);
    }
    timer = setTimeout(poll, 1500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, jobId, path]);
  async function checkTally() {
    if (!date || busy || active) return;
    setBusy(true);
    setError("");
    setJob(null);
    try {
      const token = await accessToken();
      if (!token) throw new Error("Sign in to read Tally.");
      const data = await apiRequest<{ job: LedgerJob }>(token, path, { method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ operation: "diagnostic", type: "vouchers", customerId: result?.customerId ?? customerId, dateFrom: date, dateTo: date }) });
      setJob(data.job);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The Tally read could not start."); }
    finally { setBusy(false); }
  }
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
      {(result.customerId || customerId) && <div>
        <label>Voucher date in Tally <input type="date" value={date} onChange={e => { setDate(e.target.value); setJob(null); }} disabled={active || busy} /></label>
        <Button className="button-secondary" disabled={!date || active || busy} onClick={() => void checkTally()}>{active ? "Checking Tally..." : "Read customer vouchers for this date"}</Button>
        {job && !active && (job.status === "succeeded" ? <>
          {job.result?.rows?.map((v, i) => <details key={i}><summary>{v.kind} {v.number} / {v.date} / {formatMoney(v.amount)}</summary>
            {v.narration && <p>{v.narration}</p>}
            {v.allocations?.map((a, j) => <p key={j}>{a.billReference || "On account"} / {formatMoney(a.allocatedAmount ?? 0)}</p>)}
          </details>)}
          {!job.result?.rows?.length && <p>No customer vouchers returned for this date.</p>}
          {job.result?.complete === false && <p>The voucher limit was reached. Open the customer ledger for the remaining entries.</p>}
        </> : <p role="alert">{job.error || "The Tally read did not finish. Check the connection and retry."}</p>)}
      </div>}
      {result.limited && <p>Only part of the saved evidence is shown. Open Tally for the complete ledger.</p>}
    </>}
  </div>;
}
