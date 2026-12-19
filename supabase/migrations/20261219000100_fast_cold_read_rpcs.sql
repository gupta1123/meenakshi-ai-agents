-- Fast cold-load indexes & single-round-trip read RPCs for Cash Discount and Turnover Discount.
-- 100% additive and idempotent (safe to paste and run once in Supabase SQL Editor).
-- Zero table/column renames, zero breaking changes, zero connector changes required.

create extension if not exists pg_trgm;

-- ============================================================================
-- 1. TARGETED INDEXES
-- ============================================================================

-- Fast TOD root-run lookup for Run History
create index if not exists evaluation_runs_tod_root_lookup_idx
  on public.evaluation_runs (company_id, created_at desc)
  where (request_context ->> 'schemeType') = 'tod';

-- Fast LIKE '<rootId>:%' prefix scan for child evaluation runs
create index if not exists evaluation_runs_idempotency_prefix_idx
  on public.evaluation_runs (company_id, idempotency_key text_pattern_ops);

-- Fast ordered Cash Discount list pagination
create index if not exists cd_settlement_rows_run_date_idx
  on public.cd_settlement_rows (company_id, run_id, invoice_date desc, id desc);

-- Fast trigram search on customer_name + invoice_number in cd_settlement_rows
create index if not exists cd_settlement_rows_search_trgm_idx
  on public.cd_settlement_rows
  using gin ((coalesce(customer_name, '') || ' ' || coalesce(invoice_number, '')) gin_trgm_ops);

-- Fast TOD customer drawer notification lookup
create index if not exists notification_messages_proposal_event_idx
  on public.notification_messages (company_id, proposal_id, event_type, created_at desc)
  where proposal_id is not null;

-- Fast TOD quarter postings lookup
create index if not exists credit_note_postings_company_proposal_idx
  on public.credit_note_postings (company_id, proposal_id);


-- ============================================================================
-- 2. RPC: TOD RUN HISTORY (1 round-trip instead of 8-16 child queries)
-- ============================================================================

create or replace function public.list_tod_run_history(
  p_company_ids uuid[],
  p_limit integer default 200
)
returns table (
  id uuid,
  company_id uuid,
  scheme_version_id uuid,
  evaluation_date date,
  period_start date,
  period_end date,
  status text,
  error_summary text,
  request_context jsonb,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz,
  attempts integer,
  max_attempts integer,
  idempotency_key text,
  summary_message text,
  summary_outcome text,
  summary_discount text,
  child_total integer,
  child_completed integer,
  child_failed integer,
  child_active integer,
  child_qualified integer,
  child_projected_discount numeric,
  child_last_updated timestamptz,
  child_last_completed timestamptz,
  child_first_scheme_version_id uuid,
  child_first_period_start date,
  child_first_period_end date,
  child_first_error text,
  child_statuses text[],
  child_periods jsonb
)
language sql
stable
set search_path = ''
as $$
  with roots as (
    select r.*
    from public.evaluation_runs r
    where r.company_id = any(p_company_ids)
      and (r.request_context ->> 'schemeType') = 'tod'
      and (
        r.idempotency_key is null
        or r.idempotency_key not like '________-____-____-____-____________:________-____-____-____-____________'
      )
    order by r.created_at desc
    limit greatest(1, least(coalesce(p_limit, 200), 500))
  ),
  child_agg as (
    select
      rt.id as root_id,
      count(c.id)::integer as child_total,
      count(c.id) filter (where c.status = 'completed')::integer as child_completed,
      count(c.id) filter (where c.status in ('failed', 'completed_with_issues'))::integer as child_failed,
      count(c.id) filter (where c.status not in ('completed', 'completed_with_issues', 'failed', 'cancelled'))::integer as child_active,
      count(c.id) filter (
        where case
          when (c.summary ->> 'calculatedDiscountAmount') ~ '^-?[0-9]+(\.[0-9]+)?$'
          then (c.summary ->> 'calculatedDiscountAmount')::numeric > 0
          else false
        end
      )::integer as child_qualified,
      coalesce(sum(
        case
          when (c.summary ->> 'calculatedDiscountAmount') ~ '^-?[0-9]+(\.[0-9]+)?$'
          then (c.summary ->> 'calculatedDiscountAmount')::numeric
          else 0
        end
      ), 0) as child_projected_discount,
      max(coalesce(c.updated_at, c.created_at)) as child_last_updated,
      max(c.completed_at) as child_last_completed,
      (array_agg(c.scheme_version_id order by c.id) filter (where c.scheme_version_id is not null))[1] as child_first_scheme_version_id,
      (array_agg(c.period_start order by c.id) filter (where c.period_start is not null))[1] as child_first_period_start,
      (array_agg(c.period_end order by c.id) filter (where c.period_end is not null))[1] as child_first_period_end,
      (array_agg(c.error_summary order by c.id) filter (where c.error_summary is not null))[1] as child_first_error,
      array_agg(distinct c.status::text) as child_statuses,
      coalesce(
        (
          select jsonb_agg(jsonb_build_object('start', p.ps, 'end', p.pe))
          from (
            select distinct c2.period_start as ps, c2.period_end as pe
            from public.evaluation_runs c2
            where c2.company_id = rt.company_id
              and c2.idempotency_key like (rt.id::text || ':%')
              and c2.period_start is not null
              and c2.period_end is not null
          ) p
        ),
        '[]'::jsonb
      ) as child_periods
    from roots rt
    join public.evaluation_runs c
      on c.company_id = rt.company_id
     and c.idempotency_key like (rt.id::text || ':%')
    group by rt.id, rt.company_id
  )
  select
    rt.id,
    rt.company_id,
    rt.scheme_version_id,
    rt.evaluation_date,
    rt.period_start,
    rt.period_end,
    rt.status::text,
    rt.error_summary,
    rt.request_context,
    rt.started_at,
    rt.completed_at,
    rt.created_at,
    rt.updated_at,
    rt.attempts,
    rt.max_attempts,
    rt.idempotency_key,
    rt.summary ->> 'message' as summary_message,
    rt.summary ->> 'outcome' as summary_outcome,
    rt.summary ->> 'calculatedDiscountAmount' as summary_discount,
    coalesce(ca.child_total, 0),
    coalesce(ca.child_completed, 0),
    coalesce(ca.child_failed, 0),
    coalesce(ca.child_active, 0),
    coalesce(ca.child_qualified, 0),
    coalesce(ca.child_projected_discount, 0),
    ca.child_last_updated,
    ca.child_last_completed,
    ca.child_first_scheme_version_id,
    ca.child_first_period_start,
    ca.child_first_period_end,
    ca.child_first_error,
    coalesce(ca.child_statuses, array[]::text[]),
    coalesce(ca.child_periods, '[]'::jsonb)
  from roots rt
  left join child_agg ca on ca.root_id = rt.id
  order by rt.created_at desc;
$$;

revoke all on function public.list_tod_run_history(uuid[], integer) from public, anon, authenticated;
grant execute on function public.list_tod_run_history(uuid[], integer) to service_role;


-- ============================================================================
-- 3. RPC: TOD PERIOD PROPOSALS (1 round-trip instead of 2-3)
-- ============================================================================

create or replace function public.list_tod_period_proposals(
  p_company_id uuid,
  p_period_start date,
  p_period_end date,
  p_scheme_version_id uuid default null,
  p_limit integer default 2000
)
returns table (
  proposal jsonb
)
language sql
stable
set search_path = ''
as $$
  with base as (
    select
      dp.id,
      dp.customer_id,
      dp.scheme_version_id,
      dp.scheme_type,
      dp.source_sales_voucher_id,
      dp.period_start,
      dp.period_end,
      dp.entitlement_key,
      dp.status,
      dp.source_fingerprint,
      dp.last_live_refresh_at,
      dp.eligibility_deadline,
      dp.eligible_product_taxable_value,
      dp.eligible_tonnes,
      dp.achieved_tier_id,
      dp.next_tier_tonnes,
      dp.additional_tonnes_required,
      dp.invoice_amount_due,
      dp.amount_paid_by_deadline,
      dp.discounted_settlement_target,
      dp.shortfall_amount,
      dp.discount_percentage,
      dp.calculated_discount_amount,
      dp.posted_discount_amount,
      dp.reason_codes,
      dp.latest_evaluated_at,
      dp.updated_at,
      dp.payment_summary,
      c.ledger_name as customer_name,
      c.is_available as customer_is_available,
      c.current_customer_group_id as customer_group_id
    from public.discount_proposals dp
    left join public.customers c on c.id = dp.customer_id
    where dp.company_id = p_company_id
      and dp.scheme_type = 'tod'
      and dp.period_start = p_period_start
      and dp.period_end = p_period_end
      and (p_scheme_version_id is null or dp.scheme_version_id = p_scheme_version_id)
    order by dp.id desc
    limit greatest(1, least(coalesce(p_limit, 2000), 2000))
  )
  select jsonb_build_object(
    'id', b.id,
    'customer_id', b.customer_id,
    'scheme_version_id', b.scheme_version_id,
    'scheme_type', b.scheme_type,
    'source_sales_voucher_id', b.source_sales_voucher_id,
    'period_start', b.period_start,
    'period_end', b.period_end,
    'entitlement_key', b.entitlement_key,
    'status', b.status,
    'source_fingerprint', b.source_fingerprint,
    'last_live_refresh_at', b.last_live_refresh_at,
    'eligibility_deadline', b.eligibility_deadline,
    'eligible_product_taxable_value', b.eligible_product_taxable_value,
    'eligible_tonnes', b.eligible_tonnes,
    'achieved_tier_id', b.achieved_tier_id,
    'next_tier_tonnes', b.next_tier_tonnes,
    'additional_tonnes_required', b.additional_tonnes_required,
    'invoice_amount_due', b.invoice_amount_due,
    'amount_paid_by_deadline', b.amount_paid_by_deadline,
    'discounted_settlement_target', b.discounted_settlement_target,
    'shortfall_amount', b.shortfall_amount,
    'discount_percentage', b.discount_percentage,
    'calculated_discount_amount', b.calculated_discount_amount,
    'posted_discount_amount', b.posted_discount_amount,
    'reason_codes', b.reason_codes,
    'latest_evaluated_at', b.latest_evaluated_at,
    'updated_at', b.updated_at,
    'customer_name', b.customer_name,
    'customer_group_id', b.customer_group_id,
    'latestEvaluation', case
      when ev.id is not null then jsonb_build_object(
        'id', ev.id,
        'evaluated_at', ev.evaluated_at,
        'freshForApproval', (r.status = 'completed' and r.completed_at is not null)
      )
      else null
    end,
    'creditNotePosting', case
      when cp.id is not null then jsonb_build_object(
        'id', cp.id,
        'proposal_id', cp.proposal_id,
        'status', cp.status,
        'discount_amount', cp.discount_amount,
        'credit_note_date', cp.credit_note_date,
        'verified_voucher_number', cp.verified_voucher_number,
        'verified_at', cp.verified_at,
        'failure_reason', cp.failure_reason,
        'reconciliation_reason', cp.reconciliation_reason,
        'last_reconciled_at', cp.last_reconciled_at,
        'updated_at', cp.updated_at
      )
      else null
    end,
    'paymentSummary', case
      when ev.id is null then null
      when b.payment_summary is not null then b.payment_summary
      else public.compute_tod_payment_summary(ev.formula_snapshot -> 'paymentChecks')
    end
  ) as proposal
  from base b
  left join lateral (
    select
      pe.id,
      pe.evaluation_run_id,
      pe.evaluated_at,
      case when b.payment_summary is null then pe.formula_snapshot end as formula_snapshot
    from public.proposal_evaluations pe
    where pe.proposal_id = b.id and pe.company_id = p_company_id
    order by pe.evaluation_number desc
    limit 1
  ) ev on true
  left join public.evaluation_runs r
    on r.id = ev.evaluation_run_id and r.company_id = p_company_id
  left join lateral (
    select
      p.id, p.proposal_id, p.status, p.discount_amount, p.credit_note_date,
      p.verified_voucher_number, p.verified_at, p.failure_reason,
      p.reconciliation_reason, p.last_reconciled_at, p.updated_at
    from public.credit_note_postings p
    where p.company_id = p_company_id and p.proposal_id = b.id
    order by p.updated_at desc
    limit 1
  ) cp on true
  where not (b.customer_is_available = false and cp.id is null);
$$;

revoke all on function public.list_tod_period_proposals(uuid, date, date, uuid, integer) from public, anon, authenticated;
grant execute on function public.list_tod_period_proposals(uuid, date, date, uuid, integer) to service_role;


-- ============================================================================
-- 4. RPC: SINGLE CD INVOICE DETAIL (1 round-trip for drawer open)
-- ============================================================================

create or replace function public.get_cd_invoice_detail(
  p_company_id uuid,
  p_invoice_guid text
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with latest_run as (
    select id
    from public.evaluation_runs
    where company_id = p_company_id
      and status = 'completed'
      and (summary ->> 'cdDiscountBasis') = 'amount_per_tonne'
    order by completed_at desc
    limit 1
  ),
  row_match as (
    select run_id, row_data
    from public.cd_settlement_rows
    where company_id = p_company_id
      and invoice_guid = p_invoice_guid
    order by created_at desc
    limit 1
  ),
  review_match as (
    select decisions
    from public.cd_invoice_credit_reviews
    where company_id = p_company_id
      and invoice_guid = p_invoice_guid
    limit 1
  ),
  posting_match as (
    select
      p.id, p.status, p.amount, p.verified_voucher_number,
      p.verified_at, p.failure_reason, p.created_at,
      (
        select jsonb_build_object('status', nm.status, 'sentAt', nm.sent_at)
        from public.notification_messages nm
        where nm.company_id = p_company_id
          and nm.cash_discount_debit_note_posting_id = p.id
        order by nm.created_at desc
        limit 1
      ) as whatsapp
    from public.cash_discount_debit_note_postings p
    where p.company_id = p_company_id
      and p.note_kind = 'credit_note'
      and (p.debit_note_snapshot -> 'sourceInvoice' ->> 'guid') = p_invoice_guid
    order by p.created_at desc
    limit 1
  )
  select jsonb_build_object(
    'latestRunId', (select id from latest_run),
    'rowRunId', (select run_id from row_match),
    'rowData', (select row_data from row_match),
    'decisions', (select decisions from review_match),
    'creditNote', (
      select case
        when pm.id is not null then jsonb_build_object(
          'id', pm.id,
          'status', pm.status,
          'amount', pm.amount,
          'verified_voucher_number', pm.verified_voucher_number,
          'verified_at', pm.verified_at,
          'failure_reason', pm.failure_reason,
          'created_at', pm.created_at,
          'whatsapp', pm.whatsapp
        )
        else null
      end
      from posting_match pm
    )
  );
$$;

revoke all on function public.get_cd_invoice_detail(uuid, text) from public, anon, authenticated;
grant execute on function public.get_cd_invoice_detail(uuid, text) to service_role;
