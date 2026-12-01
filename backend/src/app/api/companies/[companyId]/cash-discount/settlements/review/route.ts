import { requireMeenakshiCompanyAccess, MeenakshiAccessError } from "@/lib/authorization";
import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requirePostingEnabled } from "@/lib/launch-control";
import { requireCurrentCdConnector, requireCurrentCdCheck, CdEvidenceSafetyError } from "@/lib/evaluation/cd-credit-note-safety";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { isUuid } from "@/lib/security";
import { auditUserAction } from "@/lib/audit";

export function OPTIONS(r: Request) { return optionsWithCors(r); }
export async function POST(r: Request, ctx: {params: Promise<{companyId:string}>}) {
  try {
    const {companyId}=await ctx.params;
    const b=await r.json();
    const issue=b.action==="issue";
    if ((!issue && b.action!=="confirm") || !isUuid(b.runId) || typeof b.invoice!=="string" || !b.invoice || b.invoice.length>160)
      return jsonWithCors(r,{error:"Invalid review request."},{status:400});
    const access=await requireMeenakshiCompanyAccess(r,companyId,issue?["administrator"]:["administrator","finance_approver"]);
    const db=createSupabaseAdminClient();
    const key=r.headers.get("Idempotency-Key");
    if(issue){
      if(!key || !Number.isFinite(b.remaining) || b.remaining<=0) return jsonWithCors(r,{error:"Refresh the remaining balance."},{status:400});
      await requirePostingEnabled(companyId);
      await requireCurrentCdCheck(db,companyId);
      await requireCurrentCdConnector(db,companyId,"0.7.7");
    }
    const {data,error}=await db.rpc("resolve_cd_invoice_credit",{p_company:companyId,p_invoice:b.invoice,p_run:b.runId,p_actor:access.userId,p_decisions:b.decisions??{},p_issue:issue,p_expected:b.remaining??null,p_key:key});
    if(error)return jsonWithCors(r,{error:error.message},{status:409});
    await auditUserAction(access,{action:issue?"cd_remaining_credit_requested":"cd_invoice_credit_confirmed",entityType:"evaluation_run",entityId:b.runId,newValue:{invoice:b.invoice,...data}});
    return jsonWithCors(r,data);
  }catch(e){return jsonWithCors(r,{error:e instanceof Error?e.message:"Could not save the review."},{status:e instanceof MeenakshiAccessError||e instanceof CdEvidenceSafetyError?e.status:409});}
}
