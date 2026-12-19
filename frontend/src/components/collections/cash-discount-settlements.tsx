"use client";

import { cdPaymentUnmatched, cdResultAmount, cdWindowExpired } from "./cd-result-display";

// Per-MT Cash Discount page (docs/CD_LOGIC.md). Invoices go out at full price;
// a customer who pays the discounted amount within the segment's working-day
// window gets a Credit Note for the discount. Shown instead of the recovery
// (Debit Note) page when the active Cash Discount rule is a per-MT rule.
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";

import { apiRequest, jsonBody } from "@/lib/api";
import { describeCalculationFailure, finishCalculationEvent, startCalculationEvent, type CalculationStep } from "@/lib/calculation-events";
import { readLocalConnectorVersion, readLocalProgress, runLocalCashDiscount, type LocalCdBootstrap, type LocalProgress, type ReconnectState } from "@/lib/local-tally";
import { userFacingError } from "@/lib/user-copy";
import { useServerCheck } from "@/lib/use-server-check";
import type { TallyMode } from "@/lib/tally-mode";

import { WorkspacePageHeader } from "./app-shell";
import { useCompany } from "./company-context";
import { DiscountLoading } from "./workspace-loading-shell";
import { Button, Dialog, Drawer, EmptyState, InlineMessage, Skeleton, StatusBadge, formatDate, formatMoney } from "./ui";
import { accessToken } from "./workspace";
import { CdInvoicePanel } from "./cd-invoice-panel";
import { GuidedVersionSummary } from "./guided-version-summary";
import { canCreateCashDiscountNote, supportsCdSettlementChecks } from "@/lib/cd-credit-note-state.mjs";
import type { Calendar, ReferenceData, VersionDetail } from "./types";
import { useWorkspaceSession } from "./workspace-session";

const NO_GROUP = "__no_group__";

type Category = "full_payment" | "discounted_payment" | "over_ninety_percent" | "awaiting_payment" | "not_eligible" | "needs_review";
export type CdSettlementRow = {
  companyId?: string; reviewRunId?: string; billReference?: string; customerId?: string;
  reviewedCredit?: { eligible:number; credited:number; remaining:number; amountsByNote?: Record<string,number> };
  customerName: string; invoiceGuid: string; invoiceNumber: string | null; invoiceDate: string;
  segmentLabel: string; windowWorkingDays: number; windowDeadline: string; windowOpen: boolean;
  invoiceAmount: string; eligibleTonnes: string; amountPerTonne: string; discountAmount: string; discountedTarget: string;
  paidByDeadline: string; paidToDate: string; alreadyCredited: string; creditAmount: string;
  invoiceAmountDue?: string; adjustmentByDeadline?: string; creditNoteReviewRequired?: boolean;
  creditNoteReferences?: Array<{ canClassifyPurpose?: boolean; requiresAdjustmentRecheck?: boolean; evidenceKey?: string; narration?:string; allocationDetails?:Array<{bill:string;amount:string}>; tallyGuid: string; voucherNumber: string | null; voucherDate: string; amount: string; noteAmount?: string; purpose?: string; matchedBy?: string; reviewReason?: string | null }>;
  category: Category; status: string; gstLastDate: string; gstDeadlinePassed: boolean;
  paymentCount: number; latestPaymentDate: string | null; reviewMessage: string | null;
  customerGroup?: string | null;
  payments?: Array<{ voucherNumber: string | null; voucherType: string | null; date: string; amount: string; counted: boolean; receiptBankAmount?: string; receiptCreditOffset?: string }>;
  productLines?: Array<{ name: string; quantity: string; unit: string; tonnes: string }>;
};
type CreditNote = { id: string; status: string; amount: string; verified_voucher_number: string | null; verified_at?: string | null; failure_reason: string | null; progress?: { stage: "queued" | "creating" | "verifying"; label: string }; whatsapp?: { status: string; sentAt: string | null } | null };
type SettlementData = {
  companyId?: string;
  requiresRecheck?: boolean;
  run: { id: string; ruleVersionId?: string | null; completedAt: string | null; periodStart: string | null; periodEnd: string | null } | null;
  results: CdSettlementRow[];
  candidates: Array<{ id: string; invoice_tally_guid: string; status: string; remaining_recovery: string; companyId?: string }>;
  creditNotes: Record<string, CreditNote>;
  totals?: { invoicesChecked?: number; notEligibleCount?: number; invoicePeriod?: { from: string; to: string } };
};

const idempotencyKey = () => globalThis.crypto?.randomUUID?.() ?? `meenakshi-${Date.now()}`;
const shortDate = (value: string | null | undefined) => {
  if (!value) return "—";
  const parsed = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
};
// Tabs in the client's order; the rest sit under "Other".
type Tab = Category | "other" | "all";
const CATEGORY_TAG: Record<string, string> = { full_payment: "Full payment", discounted_payment: "Discounted", over_ninety_percent: "Short up to ₹10,000", awaiting_payment: "Window open", needs_review: "Needs review", not_eligible: "Not eligible" };
const TABS: Array<{ key: Tab; label: string; hint: string }> = [
  { key: "all", label: "All", hint: "Every invoice from the latest check, whatever its category." },
  { key: "full_payment", label: "Full payment", hint: "Full bill paid on time. The Credit Note leaves the discount as a credit." },
  { key: "over_ninety_percent", label: "Short up to ₹10,000", hint: "Paid on time but short of the bill by ₹10,000 or less. Review each one." },
  { key: "discounted_payment", label: "Discounted payment", hint: "Bill minus discount paid on time. The Credit Note closes the bill." },
  { key: "other", label: "Waiting / review", hint: "Payment window still open, or the invoice needs review." },
];

export function CashDiscountSettlementsPage({ isAdministrator, setNotice, tallyMode }: {
  isAdministrator: boolean;
  setNotice: (value: string | null) => void; setError?: (value: string | null) => void;
  tallyMode: TallyMode;
}) {
  const { company, companyKey, isFinanceApprover } = useCompany();
  const { health } = useWorkspaceSession();
  // Errors stay on this page: the shared workspace error would replace the
  // whole page with "Workspace unavailable".
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  useEffect(() => { setNotice(flash); if (!flash) return; const timer = setTimeout(() => setFlash(null), 6000); return () => clearTimeout(timer); }, [flash, setNotice]);
  // Credit Notes are created only while Credit Note creation is on for the company.
  const [postingEnabled, setPostingEnabled] = useState(false);
  useEffect(() => {
    void (async () => {
      const token = await accessToken(); if (!token) return;
      try {
        const response = await apiRequest<{ launchControl: { mode: string } }>(token, `/api/companies/${company.id}/launch-control`, { cache: "no-store" });
        setPostingEnabled(response.launchControl.mode === "posting_enabled");
      } catch { setPostingEnabled(false); }
    })();
  }, [company.id]);
  const [data, setData] = useState<SettlementData | null>(null);
  const requiresRecheck = data?.requiresRecheck !== false;
  const savedCheckNeedsRefresh = Boolean(data?.run && requiresRecheck);
  const connectorVersion = health?.companyId === company.id ? health.connector?.bridgeVersion : null;
  const connectorNeedsUpdate = Boolean(connectorVersion && !supportsCdSettlementChecks(connectorVersion));
  const [liveRows, setLiveRows] = useState<CdSettlementRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [localPhase, setPhase] = useState<"reading" | "saving" | null>(null);
  const [reconnect, setReconnect] = useState<ReconnectState>(null);
  const cancelRun = useRef<AbortController | null>(null);
  const [tab, setTab] = useState<Tab>("all");
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [segmentFilter, setSegmentFilter] = useState("all");
  const [yearFilter, setYearFilter] = useState("all");
  const [creditFilter, setCreditFilter] = useState<"all" | "not_credited" | "credited" | "needs_review">("all");
  // Large periods produce thousands of invoices; draw one page at a time.
  const PAGE_SIZE = 50;
  const [page, setPage] = useState(1);
  useEffect(() => { setPage(1); }, [tab, query, groupFilter, segmentFilter, yearFilter, creditFilter]);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Bulk creation inside a group, like the Turnover Discount page (25 at a time).
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [bulkCreating, setBulkCreating] = useState(false);
  useEffect(() => { setSelectedIds([]); }, [tab, groupFilter, segmentFilter, yearFilter, creditFilter, query]);
  const [openGuid, setOpenGuid] = useState<string | null>(null);
  // Linked from a Credit Note: open that invoice's panel once results are loaded.
  const linkedInvoice = useSearchParams()?.get("invoice") ?? null;
  const [linkHandled, setLinkHandled] = useState(false);
  const [calendar, setCalendar] = useState<Calendar | null>(null);
  const calendarCompanyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openGuid || calendarCompanyRef.current === company.id) return;
    calendarCompanyRef.current = company.id;
    void (async () => {
      const token = await accessToken(); if (!token) return;
      try { const response = await apiRequest<{ calendars: Calendar[] }>(token, `/api/companies/${company.id}/calendars`); setCalendar(response.calendars[0] ?? null); }
      catch { calendarCompanyRef.current = null; setCalendar(null); }
    })();
  }, [company.id, openGuid]);

  // The active rule opens in a side panel here instead of leaving for the Rulebook.
  const [ruleOpen, setRuleOpen] = useState(false);
  const [rule, setRule] = useState<{ state: "loading" | "ready" | "error"; detail: VersionDetail | null; reference: ReferenceData | null }>({ state: "loading", detail: null, reference: null });
  const ruleVersionId = data?.run?.ruleVersionId ?? null;
  const loadRule = useCallback(async () => {
    setRule({ state: "loading", detail: null, reference: null });
    try {
      const token = await accessToken(); if (!token) return;
      let versionId = ruleVersionId;
      if (!versionId) {
        const rules = await apiRequest<{ rules: Array<{ id: string }> }>(token, `/api/companies/${company.id}/evaluations/cd/rules`, { cache: "no-store" });
        versionId = rules.rules[0]?.id ?? null;
      }
      if (!versionId) throw new Error("No active Cash Discount rule.");
      const [detail, reference] = await Promise.all([
        apiRequest<VersionDetail>(token, `/api/companies/${company.id}/scheme-versions/${versionId}`),
        apiRequest<ReferenceData>(token, `/api/companies/${company.id}/rulebook/reference-data`),
      ]);
      setRule({ state: "ready", detail, reference });
    } catch { setRule({ state: "error", detail: null, reference: null }); }
  }, [company.id, ruleVersionId]);
  const openRulePanel = () => { setRuleOpen(true); void loadRule(); };

  const latestLoad = useRef(0);
  const [rowDetails, setRowDetails] = useState<Record<string, CdSettlementRow>>({});
  const load = useCallback(async (fresh = false) => {
    const requestId = ++latestLoad.current;
    const token = await accessToken(); if (!token) return;
    setError(null);
    try {
      const qs = fresh ? "?slim=1&fresh=1" : "?slim=1";
      const result = await apiRequest<SettlementData>(token, `/api/companies/${company.id}/cash-discount/settlements${qs}`, { cache: fresh ? "no-store" : "default", timeoutMs: 90_000 });
      if (requestId === latestLoad.current) {
        setError(null);
        setRowDetails({});
        setData({ ...result, companyId: company.id });
      }
    }
    catch (cause) { if (requestId === latestLoad.current) setError(userFacingError(cause, "Could not load Cash Discount results.")); }
    finally { if (requestId === latestLoad.current) setLoading(false); }
  }, [company.id, setError]);
  useEffect(() => { setLoading(true); setError(null); setData(null); setLiveRows(null); setRowDetails({}); void load(false); }, [companyKey, load]);
  // Lazily load full payment/product lines when an invoice drawer opens (keeps main list payload ~6x smaller).
  useEffect(() => {
    if (!openGuid || liveRows || rowDetails[openGuid]) return;
    let cancelled = false;
    const knownRow = data?.results.find((item) => item.invoiceGuid === openGuid);
    const yearParam = knownRow?.companyId ? `&yearCompanyId=${encodeURIComponent(knownRow.companyId)}` : "";
    void (async () => {
      try {
        const token = await accessToken();
        if (!token || cancelled) return;
        const result = await apiRequest<{ row: CdSettlementRow | null }>(token, `/api/companies/${company.id}/cash-discount/settlements?invoice=${encodeURIComponent(openGuid)}${yearParam}`, { timeoutMs: 30_000 });
        if (!cancelled && result.row) {
          setRowDetails((current) => ({ ...current, [openGuid]: result.row! }));
        }
      } catch { /* keep the summary row visible in the drawer */ }
    })();
    return () => { cancelled = true; };
  }, [company.id, data?.results, liveRows, openGuid, rowDetails]);
  const serverCheck = useServerCheck(company.id, "cd", tallyMode.mode === "server", accessToken, async (next) => {
    if (next.job.status === "succeeded" && next.run?.status === "completed") {
      await load(true);
      setLiveRows(null);
    } else setError(next.message ?? "The server check did not finish. Review the result before starting another check.");
  });
  const phase = serverCheck.state?.phase ?? localPhase ?? (serverCheck.looking ? "reading" : null);
  // Upgrade pre-manual-credit checks once per saved run, even across open tabs.
  const legacyRunId = savedCheckNeedsRefresh && data?.companyId === company.id ? data?.run?.id : null;
  const [repairing, setRepairing] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    setRepairing(false);
    if (!legacyRunId || !connectorVersion || connectorNeedsUpdate || phase) return;
    const repair = async () => {
      try {
        const token = await accessToken();
        if (!active || !token) return;
        setRepairing(true);
        const path = `/api/companies/${company.id}/connector-support`;
        const { job } = await apiRequest<{ job: { id: string } | null }>(token, path, {
          method: "POST", headers: { "Idempotency-Key": `cd-manual-credit-check-${legacyRunId}` },
          body: jsonBody({ operation: "recalculate", schemeType: "cd", ruleVersionId, repairRunId: legacyRunId, save: true }),
        });
        if (!job) { if (active) { await load(); setRepairing(false); } return; }
        const poll = async () => {
          if (!active) return;
          try {
            const result = await apiRequest<{ job: { status: string; error?: string } }>(token, `${path}/${job.id}?statusOnly=1`, { cache: "no-store" });
            if (!active) return;
            if (["queued", "running", "received"].includes(result.job.status)) {
              timer = window.setTimeout(() => void poll(), 10000);
              return;
            }
            if (result.job.status !== "succeeded") throw new Error(result.job.error || "The saved discount check could not be verified.");
            await load(true);
          } catch (cause) {
            if (active) setError(userFacingError(cause, "Could not verify the saved discount check."));
          }
          if (active) setRepairing(false);
        };
        await poll();
      } catch (cause) {
        if (active) { setRepairing(false); setError(userFacingError(cause, "Could not start verification.")); }
      }
    };
    void repair();
    return () => { active = false; window.clearTimeout(timer); };
  }, [legacyRunId, ruleVersionId, company.id, connectorVersion, connectorNeedsUpdate, phase, load]);
  // Follow Credit Notes that are being created in Tally.
  const creating = Object.values(data?.creditNotes ?? {}).some((note) => ["queued", "sending"].includes(note.status));
  useEffect(() => {
    if (!creating) return;
    let cancelled = false;
    let timer: number;
    const tick = async () => {
      await load(true);
      if (!cancelled) timer = window.setTimeout(tick, 5_000);
    };
    timer = window.setTimeout(tick, 5_000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [creating, load]);

  // While the connector reads Tally, poll its progress once a second.
  const [localProgress, setProgress] = useState<LocalProgress | null>(null);
  const observedProgress = serverCheck.state?.job.progress;
  const progress: LocalProgress | null = observedProgress ? {
    task: "cash_discount", stage: observedProgress.stage ?? "reading", done: observedProgress.done ?? 0,
    total: observedProgress.total ?? null, from: observedProgress.from ?? null, to: observedProgress.to ?? null,
    nextDate: observedProgress.nextDate, vouchersScanned: observedProgress.vouchersScanned,
    startedAt: serverCheck.state!.job.created_at,
  } : localProgress;
  useEffect(() => {
    if (phase !== "reading") { setProgress(null); return; }
    let cancelled = false;
    const tick = async () => { const next = await readLocalProgress(); if (!cancelled && next?.task === "cash_discount") setProgress(next); };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 1_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [phase]);
  const progressPercent = progress?.total ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
  const shortDay = (value: string | null | undefined) => value ? new Date(`${value.slice(0, 10)}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "";

  const calculateOne = async (yid: string): Promise<boolean> => {
    cancelRun.current = new AbortController();
    setPhase("reading"); setError(null); setFlash(null);
    let eventId: string | null = null;
    let eventToken: string | null = null;
    let step: CalculationStep = "server_prepare";
    let version: string | null = null;
    const timings: Record<string, number> = {};
    try {
      const token = await accessToken(); if (!token) return false;
      eventToken = token;
      const evaluatedOn = new Date().toISOString().slice(0, 10);
      version = await readLocalConnectorVersion();
      eventId = await startCalculationEvent(token, yid, "cd", null, evaluatedOn, version);
      const prepareStarted = performance.now();
      const bootstrap = await apiRequest<LocalCdBootstrap>(token, `/api/companies/${yid}/evaluations/cd/local-bootstrap?evaluatedOn=${evaluatedOn}`);
      timings.serverPrepareMs = Math.round(performance.now() - prepareStarted);
      step = "tally_read";
      const readStarted = performance.now();
      const result = await runLocalCashDiscount(bootstrap, undefined, { signal: cancelRun.current.signal, onReconnecting: setReconnect, onStatus: setNotice, serverSave: {} }) as unknown as { results: CdSettlementRow[]; evidence: Record<string, unknown>; timings?: { tallyReadMs?: number; calculationMs?: number }; savedOnServer?: { totals?: { autoQueued?: number } } | null };
      timings.tallyReadMs = result.timings?.tallyReadMs ?? Math.round(performance.now() - readStarted);
      if (result.timings?.calculationMs !== undefined) timings.calculationMs = result.timings.calculationMs;
      setLiveRows((result.results ?? []).filter((row) => row.category !== "not_eligible"));
      setPhase("saving");
      step = "save";
      const saveStarted = performance.now();
      // Server mode: the Tally server already saved it (PC mode never sets savedOnServer).
      const saved = result.savedOnServer ?? await apiRequest<{ totals?: { autoQueued?: number } }>(token, `/api/companies/${yid}/evaluations/cd/local-result`, {
        method: "POST", headers: { "Idempotency-Key": idempotencyKey() }, body: jsonBody({ evaluatedOn, evidence: result.evidence }), timeoutMs: 300_000,
      });
      timings.saveMs = Math.round(performance.now() - saveStarted);
      await finishCalculationEvent(token, yid, eventId, { outcome: "succeeded", timings, connectorVersion: version });
      await load(true);
      setLiveRows(null);
      const queued = saved.totals?.autoQueued ?? 0;
      setFlash(queued ? `${queued} Credit Note${queued === 1 ? " is" : "s are"} being created in Tally.` : "Cash Discount check saved. Create Credit Notes from the Full payment, Discounted payment and Short up to ₹10,000 lists.");
      return true;
    } catch (cause) {
      const failure = describeCalculationFailure(cause, step);
      if (eventToken) await finishCalculationEvent(eventToken, yid, eventId, { outcome: failure.outcome, step: failure.step, reason: failure.reason, timings, lastProgress: failure.lastProgress, connectorVersion: version });
      setError(userFacingError(cause, "The Cash Discount check did not finish. Keep Tally and the Meenakshi connector open, then try again."));
      return false;
    }
    finally { setPhase(null); setReconnect(null); cancelRun.current = null; }
  };

  // The years of a split Tally company are one company on screen: check every year, oldest first,
  // because payments made this year settle invoices of the year before.
  const calculate = async () => {
    const yearIds = company.year_members?.length ? [...company.year_members].sort((x, y) => (x.books_from ?? "").localeCompare(y.books_from ?? "")).map((member) => member.id) : [company.id];
    for (const yid of yearIds) { if (!(await calculateOne(yid))) break; }
  };

  const createCreditNote = async (row: CdSettlementRow, candidateId: string) => {
    // A split company's years are one company on screen; the Credit Note goes to the year the invoice belongs to.
    const ownerId = data?.candidates.find((candidate) => candidate.id === candidateId)?.companyId ?? company.id;
    if (busyId) return;
    setBusyId(candidateId); setError(null);
    try {
      const token = await accessToken(); if (!token) return;
      await apiRequest(token, `/api/companies/${ownerId}/cash-discount/settlements/${candidateId}/credit-note`, { method: "POST", headers: { "Idempotency-Key": idempotencyKey() }, timeoutMs: 45_000 });
      setFlash(`Credit Note for ${row.customerName} (${row.invoiceNumber ?? "invoice"}) is queued for Tally.`);
      await load(true);
    } catch (cause) { setError(userFacingError(cause, "Could not create this Credit Note.")); }
    finally { setBusyId(null); }
  };

  const createSelectedCreditNotes = async (candidateIds: string[]) => {
    if (!candidateIds.length || bulkCreating) return;
    setBulkCreating(true); setError(null);
    try {
      const token = await accessToken(); if (!token) return;
      const owners = new Map<string, string[]>();
      for (const id of candidateIds) { const owner = data?.candidates.find((candidate) => candidate.id === id)?.companyId ?? company.id; owners.set(owner, [...(owners.get(owner) ?? []), id]); }
      let queued = 0, skipped = 0, message = "";
      for (const [owner, ids] of owners) {
        const part = await apiRequest<{ queued: number; skipped: number; message: string }>(token, `/api/companies/${owner}/cash-discount/settlements/bulk-credit-notes`, { method: "POST", body: jsonBody({ candidateIds: ids }), timeoutMs: 90_000 });
        queued += part.queued; skipped += part.skipped; message = owners.size === 1 ? part.message : `${queued} Credit Note${queued === 1 ? " is" : "s are"} queued.`;
      }
      const response = { queued, skipped, message };
      setFlash(`${response.message}${response.skipped ? ` ${response.skipped} changed since the check and ${response.skipped === 1 ? "was" : "were"} skipped.` : ""} Keep Tally open with ${company.tally_company_name}.`);
      setSelectedIds([]);
      await load(true);
    } catch (cause) { setError(userFacingError(cause, "Could not create the selected Credit Notes.")); }
    finally { setBulkCreating(false); }
  };

  const rows = useMemo(() => liveRows ?? data?.results ?? [], [liveRows, data?.results]);
  useEffect(() => {
    if (!linkedInvoice || linkHandled || !rows.length) return;
    setLinkHandled(true);
    if (rows.some((row) => row.invoiceGuid === linkedInvoice)) { setTab("all"); setOpenGuid(linkedInvoice); }
  }, [linkedInvoice, linkHandled, rows]);
  const inTab = (row: CdSettlementRow) => tab === "all" ? true : tab === "other" ? ["awaiting_payment", "needs_review"].includes(row.category) : row.category === tab;
  const q = query.trim().toLowerCase();
  const fyOf = (row: CdSettlementRow) => {
    const d = row.invoiceDate?.slice(0, 10) ?? "";
    if (!/^\d{4}-\d{2}/.test(d)) return "";
    const y = Number(d.slice(0, 4));
    const m = Number(d.slice(5, 7));
    const start = m >= 4 ? y : y - 1;
    return `FY ${start}-${String((start + 1) % 100).padStart(2, "0")}`;
  };
  const isCreditedRow = (row: CdSettlementRow) => {
    const note = data?.creditNotes[row.invoiceGuid];
    return note?.status === "created_verified" || row.status === "credited" || Boolean(row.reviewedCredit && row.reviewedCredit.remaining === 0 && row.reviewedCredit.credited > 0);
  };
  const matchesCreditFilter = (row: CdSettlementRow) => {
    if (creditFilter === "all") return true;
    const credited = isCreditedRow(row);
    if (creditFilter === "credited") return credited;
    if (creditFilter === "needs_review") return !credited && (row.status === "credit_note_review" || row.status === "needs_review" || Boolean(row.creditNoteReviewRequired && !row.reviewedCredit));
    // not_credited: discount earned (or short-payment review) with no Credit Note recorded yet (including post-GST-deadline FY 25-26 bills).
    return !credited && (["ready", "review"].includes(row.status) || Boolean(row.reviewedCredit && row.reviewedCredit.remaining > 0));
  };
  const years = useMemo(() => [...new Set(rows.map((row) => fyOf(row)).filter(Boolean))].sort(), [rows]);
  const segments = useMemo(() => [...new Set(rows.map((row) => row.segmentLabel).filter(Boolean))].sort(), [rows]);
  const candidateByInvoice = useMemo(() => new Map((data?.candidates ?? []).map((candidate) => [candidate.invoice_tally_guid, candidate])), [data?.candidates]);
  const groupKey = (row: CdSettlementRow) => row.customerGroup || NO_GROUP;
  const yearRows = useMemo(() => yearFilter === "all" ? rows : rows.filter((row) => fyOf(row) === yearFilter), [rows, yearFilter]);
  const matchesFilters = (row: CdSettlementRow) => (groupFilter === "all" || groupKey(row) === groupFilter) && (segmentFilter === "all" || row.segmentLabel === segmentFilter) && matchesCreditFilter(row);
  // Salesperson groups for the selected category, like the Turnover Discount page.
  const groupSummaries = useMemo(() => {
    const byGroup = new Map<string, { key: string; name: string; invoices: number; customers: Set<string>; segments: Set<string>; credit: number; billed: number; tonnes: number; toCreate: number; toCreateAmount: number; created: number }>();
    for (const row of yearRows) {
      if (!inTab(row) || (segmentFilter !== "all" && row.segmentLabel !== segmentFilter)) continue;
      const key = groupKey(row);
      const group = byGroup.get(key) ?? { key, name: key === NO_GROUP ? "No group" : key, invoices: 0, customers: new Set<string>(), segments: new Set<string>(), credit: 0, billed: 0, tonnes: 0, toCreate: 0, toCreateAmount: 0, created: 0 };
      const note = data?.creditNotes[row.invoiceGuid];
      const candidate = candidateByInvoice.get(row.invoiceGuid);
      group.invoices += 1;
      group.customers.add(row.customerName);
      if (row.segmentLabel) group.segments.add(row.segmentLabel);
      group.credit += Number(row.creditAmount || 0);
      group.billed += Number(row.invoiceAmount || 0);
      group.tonnes += Number(row.eligibleTonnes || 0);
      if (note?.status === "created_verified" || row.status === "credited") group.created += 1;
      else if (row.reviewedCredit?.remaining && !row.gstDeadlinePassed && !requiresRecheck && (!note || ["cancelled","failed"].includes(note.status))) { group.toCreate += 1; group.toCreateAmount += row.reviewedCredit.remaining; }
      else if (canCreateCashDiscountNote(row, candidate, note, requiresRecheck)) { group.toCreate += 1; group.toCreateAmount += Number(row.creditAmount || 0); }
      byGroup.set(key, group);
    }
    return [...byGroup.values()]
      .map((group) => ({ ...group, customers: group.customers.size, segments: [...group.segments].sort() }))
      .sort((left, right) => right.credit - left.credit || right.invoices - left.invoices || left.name.localeCompare(right.name));
  }, [yearRows, tab, segmentFilter, data, candidateByInvoice, requiresRecheck]);
  // Cards first; a search or Credit Note status filter goes straight to matching invoices across groups.
  const showCards = groupFilter === "all" && !q && creditFilter === "all" && groupSummaries.length > 1;
  const { visible, visibleCreditTotal } = useMemo(() => {
    const out: CdSettlementRow[] = [];
    let total = 0;
    for (const row of yearRows) {
      if (!inTab(row) || !matchesFilters(row)) continue;
      if (q && !row.customerName.toLowerCase().includes(q) && !(row.invoiceNumber ?? "").toLowerCase().includes(q)) continue;
      out.push(row);
      total += Number(row.reviewedCredit?.remaining ?? row.creditAmount ?? 0);
    }
    return { visible: out, visibleCreditTotal: total };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yearRows, tab, groupFilter, segmentFilter, creditFilter, q, data?.creditNotes]);
  const scopedRows = useMemo(() => groupFilter === "all" ? yearRows : yearRows.filter((row) => (row.customerGroup || NO_GROUP) === groupFilter), [yearRows, groupFilter]);
  const { counts, pendingByTab, totalByTab } = useMemo(() => {
    const c: Record<string, number> = { all: 0, full_payment: 0, over_ninety_percent: 0, discounted_payment: 0, other: 0 };
    const p: Record<string, number> = { all: 0, full_payment: 0, over_ninety_percent: 0, discounted_payment: 0, other: 0 };
    const t: Record<string, number> = { all: 0, full_payment: 0, over_ninety_percent: 0, discounted_payment: 0, other: 0 };
    for (const row of scopedRows) {
      const amt = Number(row.creditAmount || 0);
      const note = data?.creditNotes[row.invoiceGuid];
      const pend = row.reviewedCredit
        ? (!requiresRecheck && !row.gstDeadlinePassed && (!note || ["failed", "cancelled"].includes(note.status)) ? row.reviewedCredit.remaining : 0)
        : (canCreateCashDiscountNote(row, candidateByInvoice.get(row.invoiceGuid), note, requiresRecheck) ? amt : 0);
      c.all += 1; p.all += pend; t.all += amt;
      const bucket = ["awaiting_payment", "needs_review"].includes(row.category) ? "other" : row.category;
      if (bucket in c) { c[bucket] += 1; p[bucket] += pend; t[bucket] += amt; }
    }
    return { counts: c, pendingByTab: p, totalByTab: t };
  }, [scopedRows, data?.creditNotes, candidateByInvoice, requiresRecheck]);
  const pendingAmount = (key: Tab) => pendingByTab[key] ?? 0;
  const tabAmount = (key: Tab) => totalByTab[key] ?? 0;
  const activeTab = TABS.find((item) => item.key === tab)!;
  const creatableCandidate = (row: CdSettlementRow) => {
    const candidate = candidateByInvoice.get(row.invoiceGuid);
    const note = data?.creditNotes[row.invoiceGuid];
    return isAdministrator && postingEnabled && canCreateCashDiscountNote(row, candidate, note, requiresRecheck) ? candidate : null;
  };
  // Selection is offered once inside a group (or a search), never on the group cards.
  const pageRows = visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const selectablePageIds = showCards ? [] : pageRows.map((row) => creatableCandidate(row)?.id).filter((id): id is string => Boolean(id));
  const allPageSelected = selectablePageIds.length > 0 && selectablePageIds.slice(0, 25).every((id) => selectedIds.includes(id));
  const selectedRows = rows.filter((row) => { const candidate = creatableCandidate(row); return Boolean(candidate && selectedIds.includes(candidate.id)); });
  const selectedTotal = selectedRows.reduce((total, row) => total + Number(row.creditAmount || 0), 0);
  const toggleSelected = (id: string) => setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : current.length < 25 ? [...current, id] : current);
  const today = new Date().toISOString().slice(0, 10);
  const daysUntil = (date: string) => Math.round((new Date(`${date.slice(0, 10)}T00:00:00`).getTime() - new Date(`${today}T00:00:00`).getTime()) / 86_400_000);
  const percentPaid = (row: CdSettlementRow) => Number(row.invoiceAmountDue ?? row.invoiceAmount) > 0 ? (Number(row.paidByDeadline) / Number(row.invoiceAmountDue ?? row.invoiceAmount)) * 100 : 0;

  if (loading) return <DiscountLoading />;

  return <>
    {error && <InlineMessage tone="error">{error} <Button className="button-quiet" onClick={() => void load()}>Try again</Button></InlineMessage>}
    {serverCheck.error && <InlineMessage tone="error">{serverCheck.error}</InlineMessage>}
    {serverCheck.state?.message && <InlineMessage tone="info">{serverCheck.state.message}</InlineMessage>}
    <WorkspacePageHeader title="Cash Discount" />
    <section className="tod-overview cd-overview" aria-label="Latest Cash Discount check">
      <div className="tod-overview-meta">
        <div className="tod-period-context">
          {phase ? <StatusBadge status={phase === "saving" ? "posting" : "evaluating"}>{phase === "saving" ? "Saving" : "Checking"}</StatusBadge>
            : savedCheckNeedsRefresh ? <StatusBadge status="needs_review">Refresh needed</StatusBadge>
            : data?.run ? <StatusBadge status="ready" /> : <StatusBadge status="not_started">Not checked</StatusBadge>}
          {data?.run && !phase && data.totals?.invoicePeriod && <span className="cd-head-facts"><strong>{shortDate(data.totals.invoicePeriod.from)} – {shortDate(data.totals.invoicePeriod.to)}</strong>{typeof data.totals.invoicesChecked === "number" && ` · ${data.totals.invoicesChecked.toLocaleString("en-IN")} checked`}{(data.totals.notEligibleCount ?? 0) > 0 && data.totals.invoicesChecked ? <span title="Paid late, or short of the bill by more than ₹10,000"> · {Math.round((data.totals.notEligibleCount! / data.totals.invoicesChecked) * 100)}% not eligible</span> : null}</span>}
        </div>
        <div className="tod-overview-actions"><span>{phase ? "Checking Tally…" : data?.run?.completedAt ? `Calculated ${formatDate(data.run.completedAt)}` : "Not calculated yet"}</span>
          <Button className="button-secondary" disabled={Boolean(phase) || repairing} onClick={() => void calculate()}><RefreshCw className={phase ? "spin" : undefined} size={15} />{phase ? "Checking Tally…" : savedCheckNeedsRefresh ? "Refresh Cash Discount" : "Calculate"}</Button>
          <Button className="button-quiet" onClick={openRulePanel}>Active rule</Button></div>
      </div>
      {phase === "reading" && reconnect && <div className="cd-check-progress" role="alert">
        <div className="cd-check-progress-copy">
          <strong>Reconnecting to the Meenakshi connector… (try {reconnect.attempt})</strong>
          <span>{reconnect.offlineMs > 0 ? `No answer for ${Math.round(reconnect.offlineMs / 1000)} s. ` : ""}The check keeps running on the PC. Make sure Tally and the connector are open; this page will pick it up automatically.</span>
        </div>
      </div>}
      {phase && <div className="cd-check-progress" role="status" aria-live="polite">
        <div className="cd-check-progress-copy">
          <strong>{phase === "saving" ? "Saving the result…" : progress?.stage === "calculating" ? "Calculating discounts…" : progress?.total ? `Reading Tally · batch ${progress.done} of ${progress.total}` : "Connecting to Tally…"}</strong>
          <span>{phase === "saving" ? "Almost done." : progress?.total && progress.stage !== "calculating" ? `${shortDay(progress.from)} – ${shortDay(progress.to)} in 10-day batches${progress.nextDate ? ` · next from ${shortDay(progress.nextDate)}` : ""}${progress.vouchersScanned ? ` · ${progress.vouchersScanned.toLocaleString("en-IN")} vouchers read` : ""}` : "Keep Tally open. You can keep working in Tally meanwhile."}</span>
        </div>
        <div className="cd-check-progress-track" aria-hidden="true"><span style={{ width: `${phase === "saving" || progress?.stage === "calculating" ? 100 : Math.max(4, progressPercent)}%` }} /></div>
        {phase === "reading" && (serverCheck.state || cancelRun.current) && <Button type="button" disabled={serverCheck.stopping || serverCheck.state?.job.cancel_requested} onClick={() => { if (serverCheck.state) void serverCheck.stop(); else cancelRun.current?.abort(); }}>{serverCheck.stopping || serverCheck.state?.job.cancel_requested ? "Stopping…" : "Stop checking"}</Button>}
      </div>}
      {!data?.run && !phase && <div className="cd-overview-body"><h2>Run a Tally check</h2><p>Press Calculate to sort invoices into Full payment, Short up to ₹10,000 and Discounted payment.</p></div>}
    </section>
    {savedCheckNeedsRefresh && !phase && (
      <InlineMessage tone="warning">
        <strong>Verifying advances and existing Credit Notes.</strong>{" "}
        {connectorNeedsUpdate
          ? <>Update the Tally connector from {connectorVersion} to 0.7.4 or newer, to verify the saved calculation. <Link href="/tally">Open Tally connection</Link></>
          : repairing ? "Verification is running on the Tally computer. You can leave this page." : "The saved result needs verification before issuing credit."}
      </InlineMessage>
    )}
    {!postingEnabled && <InlineMessage tone="info">Credit Note creation is off. Turn it on from Credit Notes to create Credit Notes in Tally.</InlineMessage>}
    {rows.length > 0 && <div className="cd-action-cards cd-category-cards" role="tablist" aria-label="Cash Discount categories">
      {TABS.filter((item) => item.key !== "other" || counts.other > 0 || tab === "other").map((item) => <button key={item.key} type="button" role="tab" aria-selected={tab === item.key} className={`cd-action-card${tab === item.key ? " selected" : ""}${item.key === "over_ninety_percent" && counts[item.key] ? " has-attention" : ""}`} onClick={() => setTab(item.key)}>
        <span>{item.label}{groupFilter !== "all" && <em className="cd-card-scope">{groupFilter === NO_GROUP ? "No group" : groupFilter}</em>}</span>
        <strong>{item.key !== "other" ? formatMoney(pendingAmount(item.key)) : counts[item.key]}</strong>
        {item.key !== "other" ? <>
          <small>to create · {counts[item.key].toLocaleString("en-IN")} invoice{counts[item.key] === 1 ? "" : "s"}</small>
          {pendingAmount(item.key) !== tabAmount(item.key) && <small className="cd-card-total">{formatMoney(tabAmount(item.key))} incl. credited</small>}
        </> : <small>window open or under review</small>}
      </button>)}
    </div>}
    {rows.length > 0 && <section className="surface-card cd-settlement-card">
      <div className="tod-results-bar"><div className="tod-table-title">
          {(groupFilter !== "all" || ((q || creditFilter !== "all") && groupSummaries.length > 1)) && <button type="button" className="tod-group-back" onClick={() => { setGroupFilter("all"); setQuery(""); setCreditFilter("all"); }} aria-label="Back to customer groups"><ChevronLeft size={16} />Groups</button>}
          <h2>{groupFilter !== "all" ? `${groupFilter === NO_GROUP ? "No group" : groupFilter} · ${activeTab.label}` : creditFilter !== "all" ? `${creditFilter === "not_credited" ? "Not credited yet" : creditFilter === "credited" ? "Already credited" : "Needs review"} · ${activeTab.label}` : q && groupSummaries.length > 1 ? `Search results · ${activeTab.label}` : showCards ? <>Customer groups <span>{groupSummaries.length}</span></> : activeTab.label}</h2>
          {!showCards && <p className="tod-table-summary"><span>{creditFilter !== "all" ? `${visible.length.toLocaleString("en-IN")} invoice${visible.length === 1 ? "" : "s"} · ${formatMoney(visibleCreditTotal)}` : activeTab.hint}</span></p>}</div>
        <div className="cd-results-filters">
          {years.length > 1 && <label><span className="sr-only">Financial year</span><select aria-label="Financial year" value={yearFilter} onChange={(event) => setYearFilter(event.target.value)}><option value="all">All FYs</option>{years.map((fy) => <option key={fy} value={fy}>{fy}</option>)}</select></label>}
          <label><span className="sr-only">Credit Note status</span><select aria-label="Credit Note status" value={creditFilter} onChange={(event) => setCreditFilter(event.target.value as typeof creditFilter)}><option value="all">All statuses</option><option value="not_credited">Not credited yet</option><option value="credited">Already credited</option><option value="needs_review">Needs review</option></select></label>
          {segments.length > 1 && <label><span className="sr-only">Segment</span><select value={segmentFilter} onChange={(event) => setSegmentFilter(event.target.value)}><option value="all">All segments</option>{segments.map((segment) => <option key={segment} value={segment}>{segment}</option>)}</select></label>}
          <label className="tod-results-search"><span className="sr-only">Find customer or invoice</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search customer or invoice" /></label>
        </div></div>
      {showCards && <div className="tod-group-strip cd-group-strip" role="list" aria-label="Customer groups">
        {groupSummaries.map((group) => {
          const share = group.invoices ? Math.round((group.created / group.invoices) * 100) : 0;
          const hasCredit = tab !== "other";
          return <button type="button" role="listitem" className="tod-group-card" key={group.key} onClick={() => setGroupFilter(group.key)} aria-label={`Open ${group.name}: ${group.invoices} invoices`}>
            <span className="tod-group-card-head">
              <span className="tod-group-title"><strong title={group.name}>{group.name}</strong>{group.segments.length > 0 && <small>{group.segments.join(", ")}</small>}</span>
              <ChevronRight className="tod-group-chevron" size={18} aria-hidden="true" />
            </span>
            <span className="tod-group-amount"><strong>{formatMoney(hasCredit ? group.toCreateAmount : group.billed)}</strong><small>{hasCredit ? `to create${Math.abs(group.credit - group.toCreateAmount) > 1 ? ` · ${formatMoney(group.credit)} total` : ""}` : `invoice value · ${group.customers} customers`}</small></span>
            {hasCredit && <span className="cd-group-progress"><span className="tod-group-meter" role="presentation"><span style={{ width: `${share}%` }} /></span><small>{group.created} of {group.invoices} created</small></span>}
          </button>;
        })}
      </div>}
      {showCards ? null : visible.length ? <div className="data-table cd-settlement-table"><div className="table-head"><span className="cd-head-customer">{selectablePageIds.length > 0 && <input type="checkbox" aria-label="Select invoices on this page (up to 25)" title="Select up to 25 on this page" disabled={bulkCreating} checked={allPageSelected} onChange={(event) => setSelectedIds(event.target.checked ? selectablePageIds.slice(0, 25) : [])} />}Customer and invoice</span><span>Window</span><span>Paid by deadline</span><span>Discount</span><span>Credit Note</span></div>
        {pageRows.map((row) => {
          const note = data?.creditNotes[row.invoiceGuid];
          const candidate = candidateByInvoice.get(row.invoiceGuid);
          const canCreate = Boolean(creatableCandidate(row));
          const linked = row.creditNoteReferences?.find(ref => ref.canClassifyPurpose);
          const expired = cdWindowExpired(row);
          const result = cdResultAmount(row);
          const likelyCredit = linked && /discount/i.test(linked.narration ?? "") && Number(linked.amount) >= Number(row.discountAmount);

          return <article key={row.invoiceGuid} className="cd-row-clickable" onClick={(event) => { if (!(event.target as HTMLElement).closest("button, input")) setOpenGuid(row.invoiceGuid); }}>
            <div className={selectablePageIds.length ? "cd-select-cell" : undefined}>{selectablePageIds.length > 0 && <span className="cd-row-check">{canCreate && <input type="checkbox" aria-label={`Select ${row.customerName} invoice ${row.invoiceNumber ?? ""}`} disabled={bulkCreating || (!selectedIds.includes(candidate!.id) && selectedIds.length >= 25)} checked={selectedIds.includes(candidate!.id)} onChange={() => toggleSelected(candidate!.id)} />}</span>}<strong>{row.customerName}</strong><small>Inv {row.invoiceNumber ?? "—"} · {shortDate(row.invoiceDate)} · {formatMoney(row.invoiceAmount)}</small>{((row.customerGroup && groupFilter === "all") || tab === "other" || tab === "all") && <span className="cd-row-tags">{row.customerGroup && groupFilter === "all" && <span className="cd-tag">{row.customerGroup}</span>}{(tab === "other" || tab === "all") && <span className={`cd-tag is-${row.category}`}>{expired ? "Window ended" : CATEGORY_TAG[row.category] ?? row.category.replaceAll("_", " ")}</span>}</span>}</div>
            <div><strong>{row.windowWorkingDays != null ? `${row.windowWorkingDays} days` : "Deadline"}</strong><small>due {shortDate(row.windowDeadline)}{row.windowOpen && !expired ? " · still open" : ""}</small></div>
            <div><strong>{formatMoney(row.paidByDeadline)} <span className="cd-percent">{percentPaid(row).toFixed(1)}%</span></strong>
              <small>{row.category === "full_payment" ? "amount due, on time" : row.category === "discounted_payment" ? `target ${formatMoney(row.discountedTarget)}` : row.category === "over_ninety_percent" ? `short ${formatMoney(Number(row.invoiceAmountDue ?? row.invoiceAmount) - Number(row.paidByDeadline))}` : expired ? "Window ended since last check" : row.category === "awaiting_payment" ? `pay ${formatMoney(Math.max(0, Number(row.discountedTarget) - Number(row.paidByDeadline)))} by ${shortDate(row.windowDeadline)}` : (row.paymentCount ?? row.payments?.length) ? `${row.paymentCount ?? row.payments?.length} payment${(row.paymentCount ?? row.payments?.length) === 1 ? "" : "s"}` : cdPaymentUnmatched(row) ? "payment match unresolved" : "no matched payment"}{row.latestPaymentDate ? (row.latestPaymentDate.slice(0, 10) <= row.windowDeadline.slice(0, 10) ? ` · paid ${shortDate(row.latestPaymentDate)}` : ` · later payment ${shortDate(row.latestPaymentDate)}`) : ""}</small></div>
            <div><strong>{formatMoney(result.amount)}</strong><small>{result.label}</small></div>
            <div className="cd-settlement-note">
              {note?.status === "created_verified" ? <StatusBadge status="created_verified">CN {note.verified_voucher_number ?? "created"}</StatusBadge>
                : note && ["queued", "sending"].includes(note.status) ? <StatusBadge status={note.progress?.stage === "queued" || !note.progress ? "queued" : "posting"}>{note.progress?.label ?? "Waiting for Tally…"}</StatusBadge>
                : row.reviewedCredit?.remaining === 0 && row.reviewedCredit.credited > 0 ? <small>Already credited · ₹0 remaining</small>
                : !row.reviewedCredit && linked ? <small>{likelyCredit ? "Likely already credited" : "Discount type unconfirmed"} · Review CN {linked.voucherNumber}</small>
                : row.reviewedCredit ? <small>{row.reviewMessage} {row.reviewedCredit.remaining > 0 ? formatMoney(row.reviewedCredit.remaining) + " remaining" : ""}</small> : row.status === "credited" ? <StatusBadge status="created_verified">Already credited{row.creditNoteReferences?.find(ref => ref.purpose === "cash_discount")?.voucherNumber ? ` · CN ${row.creditNoteReferences.find(ref => ref.purpose === "cash_discount")?.voucherNumber}` : ""}</StatusBadge>
                : canCreate && row.category === "over_ninety_percent" ? <Button className="button-secondary" onClick={() => setOpenGuid(row.invoiceGuid)}>Review proposed credit</Button>
                : canCreate ? <Button className="button-secondary" disabled={busyId === candidate!.id} onClick={() => void createCreditNote(row, candidate!.id)}>{busyId === candidate!.id ? "Queuing…" : `Create ₹${Number(row.creditAmount).toLocaleString("en-IN")}`}</Button>
                : requiresRecheck ? null
                : <small>{cdPaymentUnmatched(row) ? "Review payment match" : row.creditNoteReviewRequired && row.creditNoteReferences?.length ? "Review Tally credit note" : row.category === "full_payment" && !Number(row.creditAmount) ? Number(row.discountAmount) > 0 ? "No credit amount saved" : "No discount" : ["full_payment", "discounted_payment", "over_ninety_percent"].includes(row.category) ? row.gstDeadlinePassed ? "Finance review for commercial credit" : postingEnabled ? "Save the check first" : "Creation is off" : expired ? "Awaiting updated check" : row.category === "awaiting_payment" ? "Window open" : row.category === "needs_review" ? row.reviewMessage ?? "Needs review" : "No discount"}</small>}
              {["full_payment", "discounted_payment", "over_ninety_percent"].includes(row.category) && row.status !== "credited" && !(row.reviewedCredit?.remaining === 0 && row.reviewedCredit.credited > 0) && note?.status !== "created_verified" && row.gstLastDate && (row.gstDeadlinePassed || daysUntil(row.gstLastDate) <= 30) && <small className="cd-gst-warning">{row.gstDeadlinePassed ? `GST deadline passed (${shortDate(row.gstLastDate)})` : `Create by ${shortDate(row.gstLastDate)} for GST`}</small>}
              {note?.status === "failed" && <small className="field-error">{/active Tally company does not match/i.test(note.failure_reason ?? "") ? `Tally had another company open. Open ${company.tally_company_name} in Tally, then create again.` : note.failure_reason ?? "Tally rejected it. Create again."}</small>}
            </div>
          </article>;
        })}</div>
        : <EmptyState title="No invoices here" detail={q ? "No customer or invoice matches the search." : groupFilter !== "all" ? `${groupFilter === NO_GROUP ? "Customers without a group have" : `${groupFilter} has`} no ${activeTab.label} invoices in the latest check.` : "Nothing in this category from the latest check."} action={groupFilter !== "all" && !q ? <Button className="button-secondary" onClick={() => setGroupFilter("all")}>All groups</Button> : undefined} />}
      {!showCards && selectedRows.length > 0 && <div className="tod-bulk-bar" role="region" aria-label="Selected invoices">
        <span><strong>{selectedRows.length} selected</strong> · {formatMoney(selectedTotal)}</span>
        <div><button type="button" className="tod-selection-clear" disabled={bulkCreating} onClick={() => setSelectedIds([])}>Clear</button><Button disabled={bulkCreating || !postingEnabled} onClick={() => setBulkConfirmOpen(true)}>{bulkCreating ? "Queuing…" : `Create ${selectedRows.length} Credit Note${selectedRows.length === 1 ? "" : "s"}`}</Button></div>
      </div>}
      {!showCards && visible.length > PAGE_SIZE && (() => {
        const pages = Math.ceil(visible.length / PAGE_SIZE);
        const current = Math.min(page, pages);
        return <nav className="table-pagination" aria-label="Invoice pages">
          <span>{((current - 1) * PAGE_SIZE + 1).toLocaleString("en-IN")}–{Math.min(current * PAGE_SIZE, visible.length).toLocaleString("en-IN")} of {visible.length.toLocaleString("en-IN")} invoices</span>
          <div>
            <Button className="button-secondary" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</Button>
            <span>Page {current} of {pages}</span>
            <Button className="button-secondary" disabled={current === pages} onClick={() => setPage(current + 1)}>Next</Button>
          </div>
        </nav>;
      })()}
    </section>}
    {(() => {
      const baseRow = openGuid ? rows.find((row) => row.invoiceGuid === openGuid) ?? null : null;
      const openRow = baseRow ? (rowDetails[baseRow.invoiceGuid] ? { ...baseRow, ...rowDetails[baseRow.invoiceGuid], companyId: baseRow.companyId } : baseRow) : null;
      const openNote = openRow ? data?.creditNotes[openRow.invoiceGuid] : undefined;
      const openCandidate = openRow ? candidateByInvoice.get(openRow.invoiceGuid) : undefined;
      const openCanCreate = Boolean(openRow && creatableCandidate(openRow));
      const review = async (action: "confirm"|"issue", decisions?: Record<string,{key:string;amount:string;reason:string}>, remaining?: number) => {
        if (!openRow) return;
        const token=await accessToken();
        if (!token) throw new Error("Sign in to review this invoice.");
        const path = `/api/companies/${openRow.companyId ?? company.id}/cash-discount/settlements/review`;
        const submit = (step: "confirm" | "issue") => apiRequest(token, path, {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: jsonBody({ action: step, invoice: openRow.invoiceGuid, runId: openRow.reviewRunId, remaining, decisions }),
        });
        if (action === "issue" && decisions) {
          await submit("confirm");
          try {
            await submit("issue");
          } finally {
            await load(true);
          }
          return;
        }
        await submit(action);
        await load(true);
      };
      return <CdInvoicePanel loadingDetails={Boolean(openGuid && !liveRows && !rowDetails[openGuid])} reviewCompanyId={isAdministrator || isFinanceApprover ? openRow?.companyId ?? company.id : undefined} onRecheck={() => {
        if (phase || repairing) return;
        setOpenGuid(null);
        void calculate();
      }} checking={Boolean(phase) || repairing} key={openRow?.invoiceGuid} onReview={isFinanceApprover || isAdministrator ? review : undefined} allowBalancePosting={postingEnabled && isAdministrator && !requiresRecheck} row={openRow} note={openNote} calendar={calendar} canCreate={openCanCreate} busy={Boolean(openCandidate && busyId === openCandidate.id)} companyName={company.tally_company_name} onCreate={() => { if (openRow && openCandidate) void createCreditNote(openRow, openCandidate.id); }} onClose={() => setOpenGuid(null)} />;
    })()}
    <Dialog open={bulkConfirmOpen} onClose={() => setBulkConfirmOpen(false)} title={`Create ${selectedRows.length} Credit Note${selectedRows.length === 1 ? "" : "s"}?`} description="Review the selected invoices before anything is queued for Tally.">
      <div className="cd-bulk-confirm">
        <div className="cd-bulk-confirm-summary"><strong>{formatMoney(selectedTotal)}</strong><span>{selectedRows.length} invoice{selectedRows.length === 1 ? "" : "s"}</span></div>
        <div className="cd-bulk-confirm-list">{selectedRows.map((row) => <div key={row.invoiceGuid}><span>{row.customerName} · Inv {row.invoiceNumber ?? "—"}</span><strong>{formatMoney(row.creditAmount)}</strong></div>)}</div>
        <p>Each Credit Note is created in Tally by the connector, one after another. Keep Tally open with {company.tally_company_name}. No WhatsApp is sent; send it from Credit Notes when you are ready.</p>
        <div className="dialog-actions"><Button className="button-secondary" onClick={() => setBulkConfirmOpen(false)}>Back</Button><Button disabled={bulkCreating || !selectedRows.length} onClick={() => { setBulkConfirmOpen(false); void createSelectedCreditNotes(selectedRows.map((row) => candidateByInvoice.get(row.invoiceGuid)!.id)); }}>Confirm and create</Button></div>
      </div>
    </Dialog>
    {!rows.length && data?.run && !phase && <EmptyState title="No invoices were checked" detail="No Sales invoice with eligible products was found for customers in the rule's segments." action={<Button className="button-secondary" onClick={openRulePanel}>Review active rule</Button>} />}
    <Drawer open={ruleOpen} width="wide" onClose={() => setRuleOpen(false)} title="Active Cash Discount rule" description="The rule this check uses. Change it in the Rulebook.">
      {rule.state === "loading" ? <Skeleton lines={5} />
        : rule.state === "error" || !rule.detail ? <InlineMessage tone="error">Could not load the rule. <Button className="button-quiet" onClick={() => void loadRule()}>Try again</Button></InlineMessage>
        : <>
          <GuidedVersionSummary detail={rule.detail} reference={rule.reference} validation={null} onEditTerms={() => undefined} onDraftSetup={() => undefined} onValidate={() => undefined} onActivate={() => undefined} />
          <p><Link className="button button-secondary" href="/rulebook">Open in Rulebook</Link></p>
        </>}
    </Drawer>
  </>;
}
