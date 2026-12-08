create or replace function public.resolve_cd_invoice_credit(p_company uuid,p_invoice text,p_run uuid,p_actor uuid,p_decisions jsonb,p_issue boolean,p_expected numeric,p_key text)
returns jsonb language plpgsql set search_path='' as $$
declare
 run public.evaluation_runs; item jsonb; ref jsonb; decision jsonb; refs jsonb; approved jsonb := '[]';
 total numeric:=0; allocated numeric; other numeric; balance numeric; eligible numeric;
 candidate_id uuid; posting public.cash_discount_debit_note_postings;
begin
 -- Serialise sharing a note across bills, edits, and simultaneous posting requests.
 perform pg_advisory_xact_lock(hashtextextended('cd-credit-review:'||p_company::text,0));
 if p_issue and exists(select 1 from public.cash_discount_debit_note_postings where company_id=p_company and idempotency_key=p_key and debit_note_snapshot#>>'{sourceInvoice,guid}' is distinct from p_invoice) then raise exception 'Request key already used for another invoice.'; end if;
 if p_issue then
   select * into posting from public.cash_discount_debit_note_postings where company_id=p_company and idempotency_key=p_key and debit_note_snapshot#>>'{sourceInvoice,guid}'=p_invoice;
   if found then return jsonb_build_object('postingId',posting.id); end if;
 end if;
 select * into run from public.evaluation_runs where company_id=p_company and status='completed' and summary->>'cdDiscountBasis'='amount_per_tonne' order by completed_at desc limit 1;
 if run.id is distinct from p_run or run.id is null then raise exception 'The calculation changed. Refresh this invoice.'; end if;
 select x into item from jsonb_array_elements(coalesce(run.summary->'settlementResults','[]')||coalesce(run.summary->'excludedInvoices','[]')) x where x->>'invoiceGuid'=p_invoice;
 if item is null then raise exception 'Invoice is missing from this check.'; end if;
 if exists(select 1 from public.cash_discount_debit_note_postings where company_id=p_company and debit_note_snapshot#>>'{sourceInvoice,guid}'=p_invoice and status not in ('failed','cancelled')) then raise exception 'A credit note is already recorded or queued for this invoice.'; end if;
 if p_issue then select decisions into p_decisions from public.cd_invoice_credit_reviews where company_id=p_company and invoice_guid=p_invoice; end if;
 refs:=item->'creditNoteReferences';
 if jsonb_typeof(p_decisions) is distinct from 'object' or jsonb_typeof(refs) is distinct from 'array' then raise exception 'Review the Tally credit notes first.'; end if;
 for ref in select value from jsonb_array_elements(refs) loop
   if ref->>'purpose'='adjustment' and nullif(ref->>'reviewReason','') is null then continue; end if;
   decision:=p_decisions->(ref->>'tallyGuid');
   if ref->>'purpose' = 'unclear' then
     if p_issue then raise exception 'Check the classified note in Tally before issuing further credit.'; end if;
     if not coalesce(ref->>'matchedBy' in ('bill_reference','invoice_guid')
        and ref->>'reviewReason'='Check whether this Credit Note is Cash Discount or another adjustment.'
        and ((ref->>'voucherDate')::date > (item->>'windowDeadline')::date
             or (decision->>'reason' = 'full' and (ref->>'voucherDate')::date <= (item->>'windowDeadline')::date))
        -- Full cash discount leaves the saved payment target and advance draw intact.
        -- An earlier commercial adjustment needs a fresh allocation calculation.
        and (ref->>'amount')::numeric > 0 and (ref->>'amount')::numeric <= (ref->>'noteAmount')::numeric, false) then
       raise exception 'The linked allocation needs further review.';
     end if;
     if not coalesce(case decision->>'reason'
       when 'full' then (decision->>'amount')::numeric = (ref->>'amount')::numeric
       when 'other' then (decision->>'amount')::numeric = 0
       when 'part' then (decision->>'amount')::numeric > 0 and (decision->>'amount')::numeric < (ref->>'amount')::numeric
       else false end,false) then raise exception 'Choose how much of this linked note was cash discount.'; end if;
   elsif ref->>'purpose' is distinct from 'cash_discount' then
     raise exception 'Refresh the Tally evidence or resolve the other adjustment first.';
   end if;
   if coalesce(ref->>'evidenceKey','') !~ '^[0-9a-f]{64}$' then raise exception 'Refresh the Tally evidence or resolve the other adjustment first.'; end if;
   if decision->>'key' is distinct from ref->>'evidenceKey' or coalesce(decision->>'amount','') !~ '^[0-9]{1,13}([.][0-9]{1,2})?$' then raise exception 'Review the current amount for each listed credit note.'; end if;
   allocated:=(decision->>'amount')::numeric;
   if allocated=0 and length(trim(coalesce(decision->>'reason','')))=0 then raise exception 'Record why this credit note does not cover the invoice.'; end if;
   select coalesce(sum((decisions->(ref->>'tallyGuid')->>'amount')::numeric),0) into other from public.cd_invoice_credit_reviews
     where company_id=p_company and invoice_guid<>p_invoice and decisions->(ref->>'tallyGuid')->>'key'=ref->>'evidenceKey';
   if allocated+other>(ref->>'noteAmount')::numeric then raise exception 'Confirmed amounts across invoices exceed the Tally credit note total.'; end if;
   approved:=approved||jsonb_build_array(jsonb_build_object('guid',ref->>'tallyGuid','key',ref->>'evidenceKey'));
   total:=total+allocated;
 end loop;
 if jsonb_array_length(approved)=0 or jsonb_array_length(approved)<>(select count(*) from jsonb_object_keys(p_decisions)) then raise exception 'Credit note references changed. Refresh the invoice.'; end if;
 eligible:=coalesce((item->>'creditAmount')::numeric,0);balance:=greatest(eligible-total,0);
 if not p_issue then
   insert into public.cd_invoice_credit_reviews values(p_company,p_invoice,p_decisions,p_actor,now())
     on conflict(company_id,invoice_guid) do update set decisions=excluded.decisions,actor_id=excluded.actor_id,reviewed_at=excluded.reviewed_at;
   return jsonb_build_object('confirmed',total,'remaining',balance);
 end if;
 if balance<=0 or balance is distinct from p_expected or item->>'gstLastDate' is null or (item->>'gstLastDate')::date < (now() at time zone 'Asia/Kolkata')::date then raise exception 'No issuable balance at the displayed amount and deadline.'; end if;
 insert into public.cash_discount_recovery_candidates(company_id,rule_version_id,source_run_id,source_fingerprint,evaluated_on,customer_tally_guid,customer_name,source_sales_ledger_name,invoice_tally_guid,invoice_number,invoice_date,bill_reference,net_invoice_amount,implied_gross_amount,amount_paid,granted_discount_percentage,earned_discount_percentage,recovery_required,already_recovered,remaining_recovery,missed_window_working_days,missed_window_deadline,status,reason_code,candidate_kind,settlement_category,eligible_tonnes,amount_per_tonne,discount_amount,segment_label)
 values(p_company,run.scheme_version_id,run.id,run.source_fingerprint,current_date,item->>'customerId',item->>'customerName',item->>'sourceSalesLedgerName',p_invoice,item->>'invoiceNumber',(item->>'invoiceDate')::date,item->>'billReference',(item->>'invoiceAmount')::numeric,(item->>'invoiceAmount')::numeric,(item->>'paidByDeadline')::numeric,least(99.9999,greatest(0.0001,100*eligible/(item->>'invoiceAmount')::numeric)),0,eligible,total,balance,(item->>'windowWorkingDays')::int,(item->>'windowDeadline')::date,'review_required','reviewed_balance','settlement',case when (item->>'paidByDeadline')::numeric >= (item->>'invoiceAmountDue')::numeric-1 then 'full_payment' when abs((item->>'paidByDeadline')::numeric-(item->>'discountedTarget')::numeric)<=1 then 'discounted_payment' else 'over_ninety_percent' end,(item->>'eligibleTonnes')::numeric,(item->>'amountPerTonne')::numeric,(item->>'discountAmount')::numeric,item->>'segmentLabel') returning id into candidate_id;
 posting:=public.enqueue_meenakshi_cd_credit_note(p_company,candidate_id,p_actor,p_key);
 update public.cash_discount_debit_note_postings set debit_note_snapshot=debit_note_snapshot||jsonb_build_object('reviewedCashDiscount',approved) where id=posting.id;
 update public.cash_discount_recovery_candidates set current_snapshot=false where id=candidate_id;
 return jsonb_build_object('postingId',posting.id);
end $$;
revoke all on function public.resolve_cd_invoice_credit(uuid,text,uuid,uuid,jsonb,boolean,numeric,text) from public,anon,authenticated;
grant execute on function public.resolve_cd_invoice_credit(uuid,text,uuid,uuid,jsonb,boolean,numeric,text) to service_role;
