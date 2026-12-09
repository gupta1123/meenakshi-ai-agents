import { createSupabaseAdminClient } from "@/lib/supabase/admin";

/** How far past the year boundary receipts are read. Payment windows are days to weeks, never months. */
export const CONTINUATION_HORIZON_DAYS = 60;

export type YearContinuation = {
  company: { name: string; guid: string; booksFrom: string };
  dateFrom: string;
  dateTo: string;
};

function addDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/**
 * The next financial year's company of the same Tally company, if there is one.
 * Receipts for this year's invoices are posted there after the year end, so a
 * check that reaches past the boundary must read them too (the connector does it).
 * Returns null when the company has no year, has no successor, or the check does
 * not reach the boundary: nothing changes for those.
 */
export function continuationWindow(successor: { name: string; guid: string; booksFrom: string }, throughDate: string): YearContinuation | null {
  if (!throughDate || throughDate < successor.booksFrom) return null;
  const horizon = addDays(successor.booksFrom, CONTINUATION_HORIZON_DAYS - 1);
  return { company: successor, dateFrom: successor.booksFrom, dateTo: throughDate < horizon ? throughDate : horizon };
}

/** End date in the current FY for post-period Credit-Note-only scans (Finance often posts CD/TOD CNs months later). */
export function creditNoteReadEnd(booksFrom: string | null | undefined, today = new Date().toISOString().slice(0, 10)) {
  if (!booksFrom) return today;
  const yearEnd = booksYearEnd(booksFrom);
  return today < yearEnd ? today : yearEnd;
}

/** Next-FY Credit-Note-only window for catching late-booked manual TOD Credit Notes (e.g., FY 25-26 Q2 CN posted in Sep 2026). */
export function creditNoteContinuationWindow(successor: { name: string; guid: string; booksFrom: string }, today = new Date().toISOString().slice(0, 10)): YearContinuation | null {
  if (!today || today < successor.booksFrom) return null;
  const yearEnd = booksYearEnd(successor.booksFrom);
  return { company: successor, dateFrom: successor.booksFrom, dateTo: today < yearEnd ? today : yearEnd };
}

export async function loadYearSuccessor(company: { organization_id?: string | null; tally_company_guid: string | null; tally_books_from?: string | null }, organizationId: string) {
  if (!company.tally_company_guid || !company.tally_books_from) return null;
  const { data, error } = await createSupabaseAdminClient()
    .from("companies")
    .select("tally_company_name, tally_company_guid, tally_books_from")
    .eq("organization_id", organizationId)
    .eq("tally_company_guid", company.tally_company_guid)
    .eq("is_active", true)
    .gt("tally_books_from", company.tally_books_from)
    .order("tally_books_from", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const row = data as { tally_company_name: string; tally_company_guid: string; tally_books_from: string } | null;
  return row?.tally_books_from ? { name: row.tally_company_name, guid: row.tally_company_guid, booksFrom: row.tally_books_from } : null;
}

/** Tail of the preceding financial year's company, for advances created in March and drawn by April invoices. */
export function priorContinuationWindow(predecessor: { name: string; guid: string; booksFrom: string }, currentBooksFrom: string, checkDateFrom: string): YearContinuation | null {
  if (!currentBooksFrom || !checkDateFrom) return null;
  const priorEnd = booksYearEnd(predecessor.booksFrom);
  const boundaryHorizon = addDays(currentBooksFrom, CONTINUATION_HORIZON_DAYS - 1);
  if (checkDateFrom > boundaryHorizon) return null;
  const start = addDays(priorEnd, -(CONTINUATION_HORIZON_DAYS - 1));
  return { company: predecessor, dateFrom: start < predecessor.booksFrom ? predecessor.booksFrom : start, dateTo: priorEnd };
}

export async function loadYearPredecessor(company: { organization_id?: string | null; tally_company_guid: string | null; tally_books_from?: string | null }, organizationId: string) {
  if (!company.tally_company_guid || !company.tally_books_from) return null;
  const { data, error } = await createSupabaseAdminClient()
    .from("companies")
    .select("tally_company_name, tally_company_guid, tally_books_from")
    .eq("organization_id", organizationId)
    .eq("tally_company_guid", company.tally_company_guid)
    .eq("is_active", true)
    .lt("tally_books_from", company.tally_books_from)
    .order("tally_books_from", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const row = data as { tally_company_name: string; tally_company_guid: string; tally_books_from: string } | null;
  return row?.tally_books_from ? { name: row.tally_company_name, guid: row.tally_company_guid, booksFrom: row.tally_books_from } : null;
}

/** Last day of the financial year that starts on booksFrom (31 March for an April start). */
export function booksYearEnd(booksFrom: string) {
  const value = new Date(`${booksFrom}T00:00:00Z`);
  value.setUTCFullYear(value.getUTCFullYear() + 1);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

/** True when a voucher dated `date` can be entered in a company whose books start on booksFrom. */
export function dateInBooksYear(booksFrom: string | null | undefined, date: string) {
  if (!booksFrom) return true; // unknown period: nothing to check against
  return date >= booksFrom && date <= booksYearEnd(booksFrom);
}

/**
 * The date a Credit Note is given in a company whose books start on booksFrom: today when today
 * is inside that financial year, otherwise the last day of that year (Tally refuses dates outside
 * the company's year, and a Credit Note belongs to the year it was calculated in).
 */
export function creditNoteDateFor(booksFrom: string | null | undefined, today = new Date().toISOString().slice(0, 10)) {
  if (!booksFrom) return today;
  const end = booksYearEnd(booksFrom);
  if (today > end) return end;
  return today < booksFrom ? booksFrom : today;
}
