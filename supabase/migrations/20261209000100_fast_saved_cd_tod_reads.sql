-- Fast saved Cash Discount and Turnover Discount reads (Phase 1F).
--
-- 1) Partial index on evaluation_runs for latest completed per-MT CD check
--    (eliminates scanning 30+ MB of evaluation_runs rows per company).
-- 2) Composite index on discount_proposals for single-query TOD period reads.
-- 3) Normalized cd_settlement_rows table for indexed per-invoice lookups and
--    future server-side pagination without pulling multi-MB summary JSONB blobs.
-- 4) Precomputed payment_summary jsonb on discount_proposals + trigger on
--    proposal_evaluations so proposal_latest_evaluations reads the compact
--    summary directly instead of re-expanding formula_snapshot TOAST blobs.

-- 1) Latest per-MT Cash Discount run index
create index if not exists evaluation_runs_cd_per_mt_latest_idx
  on public.evaluation_runs (company_id, completed_at desc)
  where status = 'completed' and (summary ->> 'cdDiscountBasis') = 'amount_per_tonne';

-- 2) TOD period lookup index
create index if not exists discount_proposals_period_lookup_idx
  on public.discount_proposals (company_id, scheme_type, period_start, period_end, scheme_version_id, id desc);

-- 3) Normalized Cash Discount settlement rows
create table if not exists public.cd_settlement_rows (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  run_id uuid not null references public.evaluation_runs(id) on delete cascade,
  invoice_guid text not null,
  invoice_number text,
  invoice_date date,
  customer_id text,
  customer_name text not null,
  customer_group text,
  segment_label text,
  category text not null,
  status text not null,
  credit_amount numeric(14, 2) not null default 0,
  invoice_amount numeric(14, 2) not null default 0,
  eligible_tonnes numeric(14, 3) not null default 0,
  row_data jsonb not null,
  created_at timestamptz not null default now(),
  unique (company_id, run_id, invoice_guid)
);

create index if not exists cd_settlement_rows_run_cat_idx
  on public.cd_settlement_rows (company_id, run_id, category, invoice_date desc);

create index if not exists cd_settlement_rows_invoice_idx
  on public.cd_settlement_rows (company_id, invoice_guid);

alter table public.cd_settlement_rows enable row level security;
revoke all on table public.cd_settlement_rows from public, anon, authenticated;
grant all on table public.cd_settlement_rows to service_role;

-- 4) Precomputed TOD payment_summary on discount_proposals
alter table public.discount_proposals
  add column if not exists payment_summary jsonb;

create or replace function public.compute_tod_payment_summary(p_payment_checks jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(p_payment_checks) = 'array' then (
    select jsonb_build_object(
      'total', count(*),
      'counted', count(*) filter (where c.counted),
      'late', count(*) filter (where not c.counted and c.reason = 'paid_after_due_date'),
      'partlyPaid', count(*) filter (where not c.counted and c.reason = 'partly_paid'),
      'unpaid', count(*) filter (where not c.counted and c.reason = 'not_paid'),
      'excludedTonnes', to_char(coalesce(sum(c.tonnes) filter (where not c.counted), 0), 'FM999999990.000'),
      'excluded', coalesce(jsonb_agg(jsonb_build_object(
          'voucherNumber', c.item -> 'voucherNumber',
          'invoiceDate', c.item -> 'invoiceDate',
          'dueDate', c.item -> 'dueDate',
          'paidInFullOn', c.item -> 'paidInFullOn',
          'daysTaken', c.item -> 'daysTaken',
          'invoiceAmount', coalesce(c.item -> 'invoiceAmount', '"0"'::jsonb),
          'paidTotal', coalesce(c.item -> 'paidTotal', '"0"'::jsonb),
          'tonnes', coalesce(c.item -> 'tonnes', '"0"'::jsonb),
          'reason', to_jsonb(c.reason)
        )) filter (where not c.counted), '[]'::jsonb)
    )
    from (
      select x as item,
        coalesce(case when jsonb_typeof(x -> 'counted') = 'boolean' then (x ->> 'counted')::boolean end, false) as counted,
        coalesce(nullif(x ->> 'reason', ''), 'not_paid') as reason,
        case when x ->> 'tonnes' ~ '^-?[0-9]+(\.[0-9]+)?$' then (x ->> 'tonnes')::numeric else 0 end as tonnes
      from jsonb_array_elements(p_payment_checks) x
    ) c
  ) end;
$$;

revoke all on function public.compute_tod_payment_summary(jsonb) from public, anon, authenticated;
grant execute on function public.compute_tod_payment_summary(jsonb) to service_role;

create or replace function public.sync_discount_proposal_payment_summary()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.formula_snapshot is not null and jsonb_typeof(new.formula_snapshot -> 'paymentChecks') = 'array' then
    update public.discount_proposals
       set payment_summary = public.compute_tod_payment_summary(new.formula_snapshot -> 'paymentChecks')
     where id = new.proposal_id
       and company_id = new.company_id;
  end if;
  return new;
end;
$$;

drop trigger if exists proposal_evaluations_sync_payment_summary on public.proposal_evaluations;
create trigger proposal_evaluations_sync_payment_summary
  after insert or update of formula_snapshot on public.proposal_evaluations
  for each row
  execute function public.sync_discount_proposal_payment_summary();

-- Upgrade proposal_latest_evaluations to use precomputed dp.payment_summary
-- when present, avoiding TOAST decompression of proposal_evaluations.formula_snapshot.
create or replace function public.proposal_latest_evaluations(
  p_company_id uuid,
  p_proposal_ids uuid[],
  p_with_payment boolean default false
)
returns table (
  proposal_id uuid,
  evaluation_id uuid,
  evaluation_run_id uuid,
  evaluation_number integer,
  source_fingerprint text,
  evaluated_at timestamptz,
  run_status text,
  run_completed_at timestamptz,
  payment_summary jsonb
)
language sql
stable
set search_path = ''
as $$
  select
    p.id,
    e.id,
    e.evaluation_run_id,
    e.evaluation_number,
    e.source_fingerprint,
    e.evaluated_at,
    r.status::text,
    r.completed_at,
    case
      when not p_with_payment then null
      when dp.payment_summary is not null then dp.payment_summary
      else public.compute_tod_payment_summary(e.formula_snapshot -> 'paymentChecks')
    end
  from unnest(p_proposal_ids) as p(id)
  join public.discount_proposals dp on dp.id = p.id and dp.company_id = p_company_id
  join lateral (
    select pe.id, pe.evaluation_run_id, pe.evaluation_number, pe.source_fingerprint, pe.evaluated_at,
           case when p_with_payment and dp.payment_summary is null then pe.formula_snapshot end as formula_snapshot
    from public.proposal_evaluations pe
    where pe.proposal_id = p.id and pe.company_id = p_company_id
    order by pe.evaluation_number desc
    limit 1
  ) e on true
  left join public.evaluation_runs r on r.id = e.evaluation_run_id and r.company_id = p_company_id;
$$;

revoke all on function public.proposal_latest_evaluations(uuid, uuid[], boolean) from public, anon, authenticated;
grant execute on function public.proposal_latest_evaluations(uuid, uuid[], boolean) to service_role;

-- Backfill precomputed payment_summary for existing TOD proposals using only the
-- newest evaluation per proposal via the (proposal_id, evaluation_number) index.
update public.discount_proposals dp
   set payment_summary = public.compute_tod_payment_summary(latest.payment_checks)
  from (
    select p.id as proposal_id, p.company_id, e.formula_snapshot -> 'paymentChecks' as payment_checks
    from public.discount_proposals p
    join lateral (
      select pe.formula_snapshot
      from public.proposal_evaluations pe
      where pe.proposal_id = p.id and pe.company_id = p.company_id
      order by pe.evaluation_number desc
      limit 1
    ) e on true
    where p.scheme_type = 'tod'
      and p.payment_summary is null
      and jsonb_typeof(e.formula_snapshot -> 'paymentChecks') = 'array'
  ) latest
 where dp.id = latest.proposal_id
   and dp.company_id = latest.company_id;

comment on table public.cd_settlement_rows is 'Normalized per-invoice rows from completed per-MT Cash Discount evaluation runs for indexed lookup and pagination.';
comment on column public.discount_proposals.payment_summary is 'Precomputed TOD payment-check summary (total, counted, late, partlyPaid, unpaid, excludedTonnes, excluded) maintained from the latest proposal_evaluations row.';
