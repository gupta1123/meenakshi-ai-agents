"use client";

import { cdPaymentUnmatched, cdResultAmount, cdWindowExpired } from "./cd-result-display";

// Review one per-MT Cash Discount invoice without obscuring the decision with audit detail.
import { BillReviewEvidence } from "./bill-review-evidence";
import { useState } from "react";
import type { Calendar } from "./types";
import { Button, Drawer, StatusBadge, formatMoney, formatTonnes } from "./ui";
import type { CdSettlementRow } from "./cash-discount-settlements";
import styles from "./cd-invoice-panel.module.css";

export type CdPanelCreditNote = { status: string; amount?: string | null; verified_voucher_number: string | null; verified_at?: string | null; failure_reason: string | null; progress?: { stage: "queued" | "creating" | "verifying"; label: string }; whatsapp?: { status: string; sentAt: string | null } | null };

const CATEGORY_LABEL: Record<string, string> = {
  full_payment: "Paid in full on time",
  discounted_payment: "Discount earned",
  over_ninety_percent: "Needs review",
  awaiting_payment: "Payment window open",
  needs_review: "Needs review",
  not_eligible: "Not eligible",
};

const day = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00`);
const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const longDate = (value: string | null | undefined) => value ? day(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—";
const money = (value: number) => formatMoney(Math.round(value * 100) / 100);
const shortDay = (value: string) => day(value).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

// Exact amount for the day chips; paise only when there are any.
const exact = (value: number) => money(value).replace(/\.00$/, "");
const addDays = (value: string, count: number) => { const date = day(value); date.setDate(date.getDate() + count); return iso(date); };

/**
 * Every day from the invoice date to the deadline, continuing to the last
 * payment (at most 7 days past the deadline). All days count; Sundays and
 * holidays are marked, and days past N show the deadline moving.
 */
function windowDays(row: CdSettlementRow, calendar: Calendar | null, until: string) {
  const offDays = new Set(calendar?.nonWorkingWeekdays ?? [7]);
  const holidays = new Map((calendar?.holidays ?? []).filter((holiday) => holiday.is_active).map((holiday) => [holiday.holiday_date.slice(0, 10), holiday.name]));
  const days: Array<{ date: string; label: string; kind: "invoice" | "working" | "off"; count: number | null; note: string | null }> = [];
  const end = day(until);
  let count = 0;
  for (let cursor = day(row.invoiceDate); cursor <= end && days.length < 50; cursor.setDate(cursor.getDate() + 1)) {
    const date = iso(cursor);
    const weekday = cursor.getDay() || 7;
    const holiday = holidays.get(date) ?? null;
    const isInvoice = date === row.invoiceDate.slice(0, 10);
    const off = !isInvoice && (offDays.has(weekday) || Boolean(holiday));
    if (!isInvoice) count += 1;
    days.push({ date, label: cursor.toLocaleDateString("en-IN", { weekday: "short", day: "numeric" }), kind: isInvoice ? "invoice" : off ? "off" : "working", count: isInvoice ? 0 : count, note: holiday ?? (off ? cursor.toLocaleDateString("en-IN", { weekday: "long" }) : null) });
  }
  return days;
}

type BodyProps = {
  row: CdSettlementRow;
  note: CdPanelCreditNote | undefined;
  calendar: Calendar | null;
  canCreate: boolean;
  busy: boolean;
  companyName: string;
  onCreate: () => void;
  allowBalancePosting?: boolean;
  onRecheck?: () => void;
  checking?: boolean;
  loadingDetails?: boolean;
  reviewCompanyId?: string;
  onReview?: (action:"confirm"|"issue", decisions?:Record<string,{key:string;amount:string;reason:string}>, remaining?: number)=>Promise<void>;
};

export const cdInvoiceDescription = (row: CdSettlementRow) => `Invoice ${row.invoiceNumber ?? "—"} · ${longDate(row.invoiceDate)}${row.customerGroup ? ` · ${row.customerGroup}` : ""}`;

/** The invoice check itself, without a drawer around it, so another drawer can show it as a step. */
export function CdInvoiceBody({ row, note, calendar, canCreate, busy, companyName, onCreate, onReview, allowBalancePosting, onRecheck, checking, loadingDetails, reviewCompanyId }: BodyProps) {
  const [reviewBusy,setReviewBusy]=useState(false);
  const [reviewError,setReviewError]=useState("");
  const [amounts,setAmounts]=useState<Record<string,string>>({});

  const [choices,setChoices] = useState<Record<string,string>>({});
  const bill = Number(row.invoiceAmount);
  const paid = Number(row.paidByDeadline);
  const expired = cdWindowExpired(row);
  const display = cdResultAmount(row);
  const discount = Number(row.discountAmount);
  const target = Number(row.discountedTarget);
  const credit = Number(row.creditAmount);
  const amountDue = Number(row.invoiceAmountDue ?? row.invoiceAmount);
  const owed = Math.max(0, amountDue - paid);
  const invoiceDay = row.invoiceDate.slice(0, 10);
  const deadline = row.windowDeadline.slice(0, 10);
  const lateWeekEnd = addDays(deadline, 7);
  const payments = [...(row.payments ?? [])].sort((left, right) => left.date.localeCompare(right.date));
  const earlyPayments = payments.filter((payment) => payment.date.slice(0, 10) < invoiceDay);
  const lateInWeek = payments.filter((payment) => {
    const d = payment.date.slice(0, 10);
    return d > deadline && d <= lateWeekEnd;
  });
  // Only extend the calendar past the deadline when a payment actually arrived within 7 days after it.
  const timelineEnd = lateInWeek.length ? lateInWeek.map((payment) => payment.date.slice(0, 10)).sort().at(-1)! : deadline;
  const days = windowDays(row, calendar, timelineEnd);
  const laterPayments = payments.filter((payment) => payment.date.slice(0, 10) > timelineEnd);
  const paidLater = payments.filter(p=>!p.counted).reduce((sum,p)=>sum+Number(p.amount),0);
  // Why the deadline moved: off days from day N up to the deadline.
  const movedFor = days.slice(row.windowWorkingDays).filter((item) => item.kind === "off" && item.date <= deadline);
  const daysAfter = (value: string) => Math.round((day(value).getTime() - day(row.invoiceDate).getTime()) / 86_400_000);
  // The discount is GST-inclusive: taxable part = credit ÷ 1.18.
  const onAccount = payments.filter(payment => payment.voucherType?.toLowerCase() === "on-account credit").reduce((sum, payment) => sum + Number(payment.amount), 0);
  const taxable = Math.round((credit / 1.18) * 100) / 100;
  const gst = Math.round((credit - taxable) * 100) / 100;

  // One line of facts, then one line of meaning.
  const latePayments = payments.filter(payment => !payment.counted);
  const late = payments.filter(p=>!p.counted).reduce((sum,p)=>sum+Number(p.amount),0);
  const facts = `${exact(paid)} counted by ${shortDay(deadline)}${late ? ` · ${exact(late)} received after the deadline${latePayments.length === 1 ? ` on ${shortDay(latePayments[0].date)}` : ""}` : ""}`;
  const refs=(row.creditNoteReferences??[]).filter(ref=>ref.purpose!=="adjustment" || ref.reviewReason);
  const reviewable=row.creditNoteReviewRequired && refs.length>0 && refs.every(ref=>ref.purpose==="cash_discount" || ref.canClassifyPurpose);
  const classifying = refs.some(ref => ref.canClassifyPurpose);
  const resolved=row.reviewedCredit;
  const needsSourceReview = row.creditNoteReviewRequired && !resolved && !reviewable;
  const unmatched = cdPaymentUnmatched(row);
  const recheck = onRecheck && <Button className="button-secondary" disabled={checking} onClick={onRecheck}>Run updated Cash Discount calculation</Button>;
  const amountFor = (ref: typeof refs[number]) => amounts[ref.tallyGuid] ?? "";
  const validAmounts = refs.every(ref => {
    const value = amountFor(ref);
    if (ref.requiresAdjustmentRecheck && choices[ref.tallyGuid] !== "full") return false;
    if (ref.canClassifyPurpose && choices[ref.tallyGuid] === "part" && !(Number(value) > 0 && Number(value) < Number(ref.amount))) return false;
    return /^\d{1,13}(?:\.\d{1,2})?$/.test(value) && Number(value) <= Number(ref.noteAmount);
  });
  const entered = refs.reduce((sum, ref) => sum + Math.round(Number(amountFor(ref)) * 100), 0) / 100;
  const remaining = Math.max(0, Math.round((credit - entered) * 100) / 100);
  const canIssueWithReview = !classifying && !row.gstDeadlinePassed && allowBalancePosting && (!note || ["failed","cancelled"].includes(note.status)) && validAmounts && remaining > 0;
  async function act(action:"confirm"|"issue") {
    if(!onReview || reviewBusy)return;
    setReviewBusy(true);setReviewError("");
    try{
      const decisions=Object.fromEntries(refs.map(ref=>[ref.tallyGuid,{key:ref.evidenceKey??"",amount:amountFor(ref),reason:ref.canClassifyPurpose ? choices[ref.tallyGuid] : Number(amountFor(ref))===0 ? "Finance confirmed none of this note applies to this invoice." : ""}]));
      await onReview(action, resolved ? undefined : decisions, resolved?.remaining ?? remaining);
    }catch(e){setReviewError(e instanceof Error?e.message:"Review could not be saved.");}
    finally{setReviewBusy(false);}
  }
  // The badge already says "Discount earned" / "Paid in full", so those need no sentence.
  const result = expired ? "The deadline has passed since the saved check. An updated calculation will show the outcome." : row.status === "credited" ? "An existing Cash Discount Credit Note is recorded in Tally."
    : row.creditNoteReviewRequired ? row.reviewMessage ?? "Review the existing Credit Note before any further credit."
    : row.category === "full_payment"
    ? credit > 0 ? null : "Run the Cash Discount check again to work out its Credit Note."
    : row.category === "discounted_payment"
      ? null
      : row.category === "over_ninety_percent"
        ? `${money(owed)} short of the bill, within the ₹10,000 limit. Review before creating.`
        : row.category === "awaiting_payment"
          ? `Pay ${money(Math.max(0, target - paid))} more by ${shortDay(deadline)} to earn ${money(discount)}.`
          : row.category === "needs_review"
            ? row.reviewMessage ?? "Review this invoice before creating a Credit Note."
            : "Paid late, or short by more than ₹10,000. No discount applies.";
  const failed = note?.status === "failed";
  const created = note?.status === "created_verified";
  const pending = note && ["queued", "sending"].includes(note.status);
  const canIssueBalance = Boolean(!classifying && resolved && resolved.remaining > 0 && !row.gstDeadlinePassed && allowBalancePosting && onReview);
  const canRetry = canCreate || canIssueBalance;
  const failureHelp = /active Tally company does not match/i.test(note?.failure_reason ?? "")
    ? `Open the invoice’s financial-year books for ${companyName} in Tally.`
    : "Check Tally for an existing voucher before trying again.";
  const listedNotes = (row.creditNoteReferences ?? []).filter(ref => !reviewable || !refs.includes(ref));
  const covered = resolved?.remaining === 0 || row.status === "credited";
  const badge = failed ? "Posting failed" : created ? "Created in Tally" : pending ? "Posting" : covered ? "Already credited"
    : resolved ? "Review complete" : expired ? "Window ended" : CATEGORY_LABEL[row.category] ?? row.category;
  const tone = failed ? "failed" : created || covered ? "created_verified" : pending ? "posting" : resolved ? "ready"
    : row.creditNoteReviewRequired || ["needs_review","over_ninety_percent"].includes(row.category) ? "needs_review"
    : ["discounted_payment","full_payment"].includes(row.category) ? "ready" : "not_started";
  const showRemaining = resolved && resolved.remaining > 0 && !pending && !created;
  const whatsapp = note?.whatsapp ?? null;
  const whatsappLabel = !whatsapp ? "Not sent on WhatsApp yet"
    : ["sent", "delivered", "read"].includes(whatsapp.status) ? `Sent on WhatsApp${whatsapp.sentAt ? ` ${shortDay(whatsapp.sentAt)}` : ""}`
    : ["queued", "sending"].includes(whatsapp.status) ? "Sending on WhatsApp…"
    : "WhatsApp not delivered";

  return (
    <div className={`${styles.panel} cd-invoice-drawer`}>
      {/* The answer first: result, amount, the one payment fact, and the Credit Note. */}
      <header className={styles.hero}>
        <div className={styles.heroTop}>
          <StatusBadge status={tone}>{badge}</StatusBadge>
          <span className={styles.heroAmount}><small>{created ? "Credit issued" : display.label}</small><strong>{money(created ? Number(note?.amount ?? credit) : display.amount)}</strong></span>
        </div>
        <p className={styles.heroFacts}>{facts}</p>
        {onAccount > 0 && <p className={styles.heroContext}>Includes {money(onAccount)} of available on-account credit.</p>}
        {credit > 0 && credit < discount && Math.abs(owed - credit) < 0.01 && <p className={styles.heroContext}>Payment shortfall limits the proposed credit to {money(credit)}.</p>}
        {result && !reviewable && <p className={styles.heroContext}>{result}</p>}
        {credit > 0 && !failed && !(covered && !created && !canCreate) && <div className={styles.noteStatus}>
          {created ? <div className={styles.noteDone}>
              <strong>{listedNotes.some((ref) => ref.voucherNumber && ref.voucherNumber !== note!.verified_voucher_number) ? "App-created " : ""}CN {note!.verified_voucher_number ?? "created"} · {money(Number(note!.amount ?? credit))}</strong>
              <span>{note!.verified_at ? `Created in Tally ${shortDay(note!.verified_at)}` : "Created in Tally"} · <span data-sent={Boolean(whatsapp && ["sent", "delivered", "read"].includes(whatsapp.status))}>{whatsappLabel}</span></span>
            </div>
            : note && ["queued", "sending"].includes(note.status) ? <StatusBadge status={note.progress?.stage === "queued" || !note.progress ? "queued" : "posting"}>{note.progress?.label ?? "Waiting for Tally…"}</StatusBadge>
            : showRemaining && classifying && !row.gstDeadlinePassed ? <span className={styles.noteHint}>Balance confirmed. Check the classified note in Tally before issuing further credit.</span>
            : showRemaining && row.gstDeadlinePassed ? <span className={styles.noteHint}>Commercial posting pending verification.</span>
            : <span className={row.gstDeadlinePassed ? styles.warn : styles.noteHint}>{row.gstDeadlinePassed ? `GST deadline passed ${longDate(row.gstLastDate)}` : `Create by ${longDate(row.gstLastDate)}`}</span>}
          {canCreate && <Button disabled={busy} onClick={onCreate}>{busy ? "Queuing…" : row.category === "over_ninety_percent" ? "Approve and create " + money(credit) : "Create Credit Note"}</Button>}
        </div>}
        {failed && <section className={styles.failure} aria-label="Posting failure">
          <p>{failureHelp}</p>
          {canRetry && <Button disabled={busy || reviewBusy} onClick={canIssueBalance ? ()=>void act("issue") : onCreate}>Retry credit note</Button>}
          {showRemaining && row.gstDeadlinePassed && <p>Commercial posting pending verification.</p>}
          {note?.failure_reason && <details className={styles.details}><summary>Technical details</summary><p>{note.failure_reason}</p></details>}
        </section>}
      </header>
      {(expired || unmatched || needsSourceReview) && <section className={styles.section}>
        <h3>{unmatched ? "Review payment match" : needsSourceReview ? "Review credit in Tally" : "Update this result"}</h3>
        {unmatched && <p>Open {row.customerName} in Tally and check the receipt allocations against bill {row.billReference || row.invoiceNumber}. Correct any ambiguous bill reference before recalculating.</p>}
        {needsSourceReview && <>{refs.map(ref => <p key={ref.tallyGuid}>Check CN {ref.voucherNumber ?? "in Tally"} dated {longDate(ref.voucherDate)} for {money(Number(ref.noteAmount ?? ref.amount))}. Verify its discount ledger and the amount allocated to invoice {row.invoiceNumber}. Correct the voucher in Tally if either is wrong.</p>)}</>}
        {expired && <p>The payment window has closed. Refresh the saved result to include payments recorded through {longDate(deadline)}.</p>}
        {unmatched && reviewCompanyId && row.customerId && <BillReviewEvidence companyId={reviewCompanyId} customerGuid={row.customerId} from={addDays(row.invoiceDate, -90)} to={addDays(deadline, 30)} kind="receipt" reviewDate={row.invoiceDate} />}
        {recheck}
      </section>}
      {row.gstDeadlinePassed && !created && !pending && !covered && (!row.creditNoteReviewRequired || showRemaining) && credit > 0 && <section className={styles.section}>
        <h3>Commercial credit review</h3>
        <p>The GST posting window has closed. Finance must verify the commercial discount ledger and check existing credits before issuing any remaining amount.</p>
        {reviewCompanyId && row.customerId && <BillReviewEvidence companyId={reviewCompanyId} customerGuid={row.customerId} from={row.invoiceDate} to={addDays(row.invoiceDate, 365)} kind="credit_note" reviewDate={deadline} />}
      </section>}
        {reviewable && <section className={styles.review} aria-label="Review existing cash discount">
          <h3>{resolved ? "Confirmed credit notes" : "Existing credit review"}</h3>
          {!resolved && <p>{row.reviewMessage ?? (refs.some(ref => ref.purpose === "cash_discount" && Number(ref.amount) === 0) ? "The cash discount already given for this invoice is unclear. Check the bill allocations below." : "Confirm how much of the existing Credit Note applies to this invoice.")}</p>}
          {refs.map(ref=><div className={styles.reviewNote} key={ref.tallyGuid}>
            <details className={styles.details}><summary>CN {ref.voucherNumber}<span>{money(Number(ref.noteAmount))}</span></summary>
              <p>{longDate(ref.voucherDate)} · Note total {money(Number(ref.noteAmount))}</p>
              {(!ref.canClassifyPurpose || resolved) && <p>{ref.narration || ref.reviewReason}</p>}
              {ref.allocationDetails?.length ? <p>Applied in Tally to {ref.allocationDetails.map(a=>`${a.bill} (${money(Math.abs(Number(a.amount)))})`).join(", ")}</p> : null}
            </details>
            {resolved?.amountsByNote?.[ref.tallyGuid] !== undefined && <p>Confirmed for this invoice <strong>{money(resolved.amountsByNote[ref.tallyGuid])}</strong></p>}
            {ref.canClassifyPurpose && !resolved && <>
              <p>{money(Number(ref.amount))} linked to this invoice · Cash discount amount unconfirmed</p>
              <p>{ref.narration}</p>
              {Number(ref.amount) > discount && <p>{money(Number(ref.amount) - discount)} above the calculated discount</p>}
              {onReview && ref.evidenceKey && <label className={styles.reviewLabel}>Was CN {ref.voucherNumber} for cash discount?
                <select className={styles.treatment} value={choices[ref.tallyGuid] ?? ""} onChange={e=>{
                  const choice=e.target.value;
                  setChoices({...choices,[ref.tallyGuid]:choice});
                  setAmounts({...amounts,[ref.tallyGuid]:choice==="full" ? Number(ref.amount).toFixed(2) : choice==="other" ? "0" : ""});
                }}>
                  <option value="">Choose treatment</option><option value="full">Yes, full amount</option><option value="part">Only part</option><option value="other">Other adjustment</option>
                </select>
              </label>}
            </>}
            {!resolved && ref.requiresAdjustmentRecheck && ["part","other"].includes(choices[ref.tallyGuid]) && <div>
              <p>This note falls within the payment window. Check how much Tally records as cash discount and how much as another adjustment. A change to the adjustment can affect the payment target and the advance available to other bills.</p>
              {recheck}
            </div>}
            {!resolved && onReview && ref.evidenceKey && (!ref.canClassifyPurpose || (choices[ref.tallyGuid]==="part" && !ref.requiresAdjustmentRecheck)) && <label className={styles.reviewLabel}>How much of CN {ref.voucherNumber} was for this invoice?
              <span className={styles.reviewInput}><span aria-hidden="true">₹</span><input type="number" min="0" max={ref.noteAmount} step="0.01" value={amountFor(ref)} onChange={e=>setAmounts({...amounts,[ref.tallyGuid]:e.target.value})}/></span>
            </label>}
            {!resolved && onReview && ref.evidenceKey && !ref.canClassifyPurpose && <button className={styles.zeroCredit} type="button" onClick={()=>setAmounts({...amounts,[ref.tallyGuid]:"0"})}>Use ₹0 for this invoice</button>}
          </div>)}
          {resolved && resolved.credited > resolved.eligible && <p className={styles.warn}>Excess credit {money(resolved.credited - resolved.eligible)}</p>}
          {resolved ? <><p>Eligible {money(resolved.eligible)} · Confirmed credit {money(resolved.credited)} · Remaining {money(resolved.remaining)}</p>
            {resolved.remaining>0 && !classifying && !row.gstDeadlinePassed && allowBalancePosting && onReview && (!note||note.status==="cancelled") && <Button disabled={reviewBusy} onClick={()=>void act("issue")}>Create credit note for {money(resolved.remaining)}</Button>}
          </> : onReview && refs.every(ref=>ref.evidenceKey) ? <>
            {validAmounts && <p className={styles.remaining} aria-live="polite">{remaining > 0 ? `${money(remaining)} remaining` : credit > 0 ? "Discount already covered" : "No credit available from the payment check"}</p>}
            <Button disabled={reviewBusy || !validAmounts} onClick={()=>void act(canIssueWithReview ? "issue" : "confirm")}>{canIssueWithReview ? `Create credit note for ${money(remaining)}` : validAmounts && remaining === 0 && credit > 0 ? "Confirm already credited" : "Save confirmed amount"}</Button>
          </> : <p>{onReview?"Refresh the cash-discount check to load the Tally note details.":"Finance can confirm the amount already credited."}</p>}
          {reviewError && <p className={styles.error} role="alert">{reviewError}</p>}
        </section>}


      <section className={styles.section} aria-labelledby="cd-calculation">
        <h3 id="cd-calculation">Calculation</h3>
        <dl className={styles.ledger}>
          <div><dt>Invoice total</dt><dd>{money(bill)}</dd></div>
          {Number(row.adjustmentByDeadline) > 0 && <div><dt>Other Credit Notes by the deadline</dt><dd>− {money(Number(row.adjustmentByDeadline))}</dd></div>}
          <div><dt>Potential discount at the scheme rate <small>{formatTonnes(row.eligibleTonnes)} MT{row.amountPerTonne != null && ` × ₹${Number(row.amountPerTonne).toLocaleString("en-IN")}/MT`}</small></dt><dd>{money(discount)}</dd></div>
          <div className={styles.ledgerTotal}><dt>Payment target to earn the full discount</dt><dd>{money(target)}</dd></div>
        </dl>
        {(row.productLines?.length ?? 0) > 0 && <details className={styles.details}>
          <summary>Products counted <span>{row.productLines!.length} line{row.productLines!.length === 1 ? "" : "s"} · {formatTonnes(row.eligibleTonnes)} MT</span></summary>
          <ul className={styles.lines}>
            {row.productLines!.map((line, index) => <li key={`${line.name}-${index}`}>
              <span>{line.name}<small>{Number(line.quantity).toLocaleString("en-IN")} {line.unit}</small></span>
              <strong>{formatTonnes(line.tonnes)} MT</strong>
            </li>)}
          </ul>
        </details>}
        {credit > 0 && !row.gstDeadlinePassed && <details className={styles.details}>
          <summary>GST breakdown <span>Included in {money(credit)}</span></summary>
          <dl className={styles.taxRows}>
            <div><dt>Taxable value</dt><dd>{money(taxable)}</dd></div>
            <div><dt>GST 18%</dt><dd>{money(gst)}</dd></div>
            <div><dt>Total</dt><dd>{money(credit)}</dd></div>
          </dl>
        </details>}
      </section>

      {listedNotes.length > 0 && <section className={styles.section} aria-labelledby="cd-existing-notes">
        <h3 id="cd-existing-notes">Existing Credit Notes in Tally</h3>
        <p className={styles.paymentMeta}>
          <span>Cash Discount {resolved ? "confirmed for this invoice" : "directly linked to this invoice"}: {money(resolved?.credited ?? Number(row.alreadyCredited))}</span>
          {created && note?.verified_voucher_number && listedNotes.some((ref) => ref.voucherNumber && ref.voucherNumber !== note.verified_voucher_number) && <span>Matched from Tally vouchers (separate from app-created CN {note.verified_voucher_number} above).</span>}
        </p>
        <ul className={styles.payments} aria-label="Credit Notes linked to this invoice">
          {listedNotes.map((existing, index) => <li key={`${existing.tallyGuid}-${index}`}>
            <div><strong>CN {existing.voucherNumber ?? "—"}</strong><small>{longDate(existing.voucherDate)} · {existing.purpose === "cash_discount" ? "Cash Discount" : existing.purpose === "adjustment" ? "Other adjustment" : existing.purpose === "sales_return" ? "Sales return" : "Needs review"}</small><small>{existing.reviewReason ?? (existing.matchedBy === "narration" ? "Invoice named in the description" : "Linked to this invoice in Tally")}</small></div>
            <div><strong>{money(Number(existing.matchedBy === "unresolved" || !Number(existing.amount) ? existing.noteAmount ?? existing.amount : existing.amount))}</strong>{(existing.matchedBy === "unresolved" || !Number(existing.amount)) && <small>Note total · allocation needs review</small>}</div>
          </li>)}
        </ul>
      </section>}

      <section className={styles.section} aria-labelledby="cd-payment">
        <div className={styles.sectionHeading}>
          <h3 id="cd-payment">Payment window{row.windowWorkingDays != null && ` · ${row.windowWorkingDays} days`}</h3>
          <span>Deadline {shortDay(deadline)}{movedFor.length ? ` · moved past ${movedFor.map((item) => item.note ?? "an off day").join(", ")}` : ""}</span>
        </div>
        <ol className={styles.days} aria-label="Payments by day">
          {earlyPayments.length > 0 && <li key="before-invoice" data-kind="early">
            <span>Before invoice</span>
            <small>Advance / early</small>
            {earlyPayments.map((payment, index) => <b key={`${payment.voucherNumber}-${index}`} className={styles.chip} data-counted={payment.counted} title={`${payment.voucherType ?? "Payment"} ${payment.voucherNumber ?? ""} · ${longDate(payment.date)} · ${money(Number(payment.amount))}`}>+{exact(Number(payment.amount))}</b>)}
          </li>}
          {days.map((item) => {
            const isDeadline = item.date === deadline;
            const received = payments.filter((payment) => payment.date.slice(0, 10) === item.date);
            const after = item.date > deadline;
            const tag = item.kind === "invoice" ? "Invoice" : isDeadline ? "Deadline" : after ? "Late" : item.kind === "off" ? `Day ${item.count} · ${item.note ?? "Off"}` : `Day ${item.count}`;
            return <li key={item.date} data-kind={item.kind} data-deadline={isDeadline} data-after={after}>
              <span>{item.label}</span>
              <small data-off={item.kind === "off" && !isDeadline} title={item.note ?? undefined}>{tag}</small>
              {received.map((payment, index) => <b key={`${payment.voucherNumber}-${index}`} className={styles.chip} data-counted={payment.counted} title={`${payment.voucherType ?? "Payment"} ${payment.voucherNumber ?? ""} · ${money(Number(payment.amount))}`}>+{exact(Number(payment.amount))}</b>)}
            </li>;
          })}
        </ol>
        {paidLater > 1 && <p className={styles.paymentMeta}><span>{money(paidLater)} paid after the deadline, not counted.</span></p>}
        {laterPayments.length > 0 && <p className={styles.paymentMeta}><span>+{laterPayments.length} later payment{laterPayments.length === 1 ? "" : "s"} after {longDate(timelineEnd)}.</span></p>}
        {payments.length > 0 ? <details className={styles.details}>
          <summary>Settlement entries <span>{payments.length} {payments.length === 1 ? "entry" : "entries"}</span></summary>
          <ul className={styles.payments} aria-label="Payments against this invoice">
            {payments.map((payment, index) => <li key={`${payment.voucherNumber}-${payment.date}-${index}`} data-counted={payment.counted}>
              <div>
                <strong>{payment.voucherType ?? "Payment"} {payment.voucherNumber ?? ""}</strong>
                <small>{longDate(payment.date)} · day {daysAfter(payment.date)}</small>
                {payment.receiptBankAmount && payment.receiptCreditOffset && Number(payment.receiptCreditOffset) > 0 && (
                  <small>Bank receipt {money(Number(payment.receiptBankAmount))} + Credit offset {money(Number(payment.receiptCreditOffset))}</small>
                )}
              </div>
              <div><strong>{money(Number(payment.amount))}</strong><span className={styles.verdict} data-counted={payment.counted}>{payment.counted ? "On time" : "Late"}</span></div>
            </li>)}
          </ul>
        </details> : loadingDetails && row.paymentCount > 0
          ? <p className={styles.paymentMeta}><span>Loading settlement entries…</span></p>
          : row.paymentCount > 0
          // Results saved before payment details were kept: only the totals exist.
          ? <p className={styles.paymentMeta}><span>{row.paymentCount} payment{row.paymentCount === 1 ? "" : "s"} · {money(Number(row.paidToDate))}. Run the Cash Discount check again to see each payment on its day.</span></p>
          : <p className={styles.paymentMeta}><span>{cdPaymentUnmatched(row) ? "Payment references in Tally need matching. No amount has been counted yet." : "No payment matched to this invoice in the saved check."}</span></p>}
      </section>
    </div>
  );
}

export function CdInvoicePanel({ onClose, ...body }: Omit<BodyProps, "row"> & { row: CdSettlementRow | null; onClose: () => void }) {
  if (!body.row) return <Drawer open={false} onClose={onClose} title="">{null}</Drawer>;
  return <Drawer open width="wide" onClose={onClose} title={body.row.customerName} description={cdInvoiceDescription(body.row)}>
    <CdInvoiceBody {...body} row={body.row} />
  </Drawer>;
}
