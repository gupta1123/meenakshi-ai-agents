import { auditUserAction } from "@/lib/audit";
import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { MeenakshiAccessError, requireMeenakshiCompanyAccess } from "@/lib/authorization";
import { requirePostingEnabled } from "@/lib/launch-control";
import { RulebookRequestError } from "@/lib/rulebook/shared";
import { isUuid } from "@/lib/security";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { readIdempotencyKey } from "@/lib/tally/contracts";
import { retireObsoleteEvaluationReads } from "@/lib/evaluation/refresh-commands.mjs";
import { CdEvidenceSafetyError, requireCurrentCdCheck } from "@/lib/evaluation/cd-credit-note-safety";

type RouteContext = { params: Promise<{ companyId: string; candidateId: string }> };
export function OPTIONS(request: Request) { return optionsWithCors(request); }

/**
 * Staff creates the Cash Discount Credit Note for one invoice: a More-than-90%
 * payment (capped at the discount), or a Discounted payment while automatic
 * creation was off. The note is created and verified in Tally by the connector.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const { companyId, candidateId } = await context.params;
    if (!isUuid(companyId) || !isUuid(candidateId)) return jsonWithCors(request, { error: "Invalid id." }, { status: 400 });
    const idempotencyKey = readIdempotencyKey(request);
    if (!idempotencyKey) return jsonWithCors(request, { error: "Idempotency-Key header is required." }, { status: 400 });
    const access = await requireMeenakshiCompanyAccess(request, companyId, ["administrator"]);
    const { company, userId } = access;
    await requirePostingEnabled(company.id);
    const body = await request.json().catch(() => ({})) as { gstAcknowledged?: unknown; gstReason?: unknown };
    const gstReason = typeof body?.gstReason === "string" ? body.gstReason.trim() : "";
    // Post-deadline notes need an explicit per-note Finance acknowledgment because
    // the note may carry no GST benefit (CGST Act s.34). Bulk creation never
    // carries one; each such note is acknowledged on its own invoice.
    const gstOverrideReason = body?.gstAcknowledged === true ? gstReason : null;
    if (body?.gstAcknowledged === true && gstOverrideReason !== null && gstOverrideReason.length < 10) {
      return jsonWithCors(request, { error: "Give a reason of at least 10 characters for creating after the GST deadline." }, { status: 400 });
    }
    const db = createSupabaseAdminClient();
    await requireCurrentCdCheck(db, company.id);
    await retireObsoleteEvaluationReads(db, { companyId: company.id });
    const { data, error } = await db.rpc("enqueue_meenakshi_cd_credit_note", {
      p_company_id: company.id, p_candidate_id: candidateId, p_actor_id: userId, p_idempotency_key: idempotencyKey,
      p_gst_override_reason: gstOverrideReason,
    } as Record<string, unknown>);
    if (error) return jsonWithCors(request, { error: error.message }, { status: 409 });
    const posting = Array.isArray(data) ? data[0] : data;
    await auditUserAction(access, {
      action: "cd_credit_note_requested", entityType: "cash_discount_settlement", entityId: candidateId,
      newValue: { postingId: posting && typeof posting === "object" && "id" in posting ? posting.id : null, amount: posting && typeof posting === "object" && "amount" in posting ? posting.amount : null, gstDeadlineOverride: gstOverrideReason !== null, gstOverrideReason: gstOverrideReason },
    });
    return jsonWithCors(request, { posting: data }, { status: 201 });
  } catch (error) {
    if (error instanceof MeenakshiAccessError || error instanceof RulebookRequestError || error instanceof CdEvidenceSafetyError) return jsonWithCors(request, { error: error.message }, { status: error.status });
    console.error("Could not queue the Cash Discount Credit Note:", error);
    return jsonWithCors(request, { error: "Could not queue the Credit Note." }, { status: 500 });
  }
}
