-- SQ-20261018: notification evidence and fenced delivery. No trading APIs/tables.
create table public.tp_advisory_snapshots (
  id text primary key check (id ~ '^[0-9a-f]{64}$'),
  strategy_version text not null references public.tp_strategy_versions(version),
  payload text not null,
  captured_at timestamptz not null default now(),
  check (jsonb_typeof(payload::jsonb) = 'object'),
  check ((payload::jsonb ->> 'strategyVersion') is not distinct from strategy_version),
  check (encode(sha256(convert_to(payload, 'UTF8')), 'hex') = id)
);
alter table public.tp_advisory_snapshots enable row level security;
revoke all on public.tp_advisory_snapshots from anon, authenticated;
grant select, insert on public.tp_advisory_snapshots to service_role;

alter table public.tp_scan_runs add column execution_token uuid;
alter table public.tp_signal_advisories
  drop constraint tp_signal_advisories_delivery_status_check,
  add constraint tp_signal_advisories_delivery_status_check
    check (delivery_status in ('PENDING', 'SENT', 'FAILED', 'UNKNOWN')),
  add column strategy_snapshot_id text references public.tp_advisory_snapshots(id),
  add column delivery_token uuid,
  add column delivery_started_at timestamptz,
  add column delivery_lease_expires_at timestamptz;
create index tp_signal_advisories_snapshot_idx on public.tp_signal_advisories(strategy_snapshot_id);
create index tp_signal_advisories_pending_lease_idx on public.tp_signal_advisories(delivery_lease_expires_at)
  where delivery_status = 'PENDING';

-- Legacy PENDING and generic failure do not prove non-delivery. Never fabricate evidence.
update public.tp_signal_advisories
set delivery_status = 'UNKNOWN', failure_reason = 'LEGACY_DELIVERY_UNCERTAIN'
where delivery_status = 'PENDING'
   or (delivery_status = 'FAILED' and coalesce(failure_reason, '') not in
       ('EMAIL_CONFIGURATION_INVALID', 'SMTP_AUTH_FAILED', 'ADVISORY_EXPIRED_BEFORE_SEND'));

create function public.tp_protect_advisory_evidence() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_table_name = 'tp_advisory_snapshots' then
    raise exception 'Advisory snapshots are immutable';
  end if;
  if tg_op = 'DELETE' then raise exception 'Advisory evidence is immutable'; end if;
  if tg_op = 'INSERT' then
    if new.strategy_snapshot_id is null or not exists (
      select 1 from public.tp_advisory_snapshots s
      where s.id = new.strategy_snapshot_id and s.strategy_version = new.strategy_version
    ) then raise exception 'Matching strategy snapshot required'; end if;
  elsif (to_jsonb(new) - array['delivery_status','attempt_count','last_attempt_at',
    'email_message_id','failure_reason','sent_at','last_failure_at','scan_run_id',
    'delivery_token','delivery_started_at','delivery_lease_expires_at']) is distinct from
    (to_jsonb(old) - array['delivery_status','attempt_count','last_attempt_at',
    'email_message_id','failure_reason','sent_at','last_failure_at','scan_run_id',
    'delivery_token','delivery_started_at','delivery_lease_expires_at']) then
    raise exception 'Advisory evidence is immutable';
  end if;
  return new;
end $$;
create trigger tp_snapshot_immutable before update or delete on public.tp_advisory_snapshots
for each row execute function public.tp_protect_advisory_evidence();
create trigger tp_advisory_evidence_immutable before insert or update or delete on public.tp_signal_advisories
for each row execute function public.tp_protect_advisory_evidence();

-- Retire the legacy unfenced retry RPC.
drop function public.tp_retry_signal_advisory(text, uuid, timestamptz);

create function public.tp_begin_advisory_scan(p_run_key text, p_scheduled_for timestamptz,
  p_now timestamptz, p_token uuid) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare r public.tp_scan_runs; new_id uuid;
begin
  insert into public.tp_scan_runs(run_key, scheduled_for, started_at, last_attempt_at,
    lease_expires_at, attempt_count, status, execution_token)
  values(p_run_key, p_scheduled_for, p_now, p_now, p_now + interval '10 minutes', 1, 'RUNNING', p_token)
  on conflict (run_key) do nothing returning id into new_id;
  if new_id is not null then
    return jsonb_build_object('action','RUN','scanId',new_id,'executionToken',p_token);
  end if;
  select * into strict r from public.tp_scan_runs where run_key = p_run_key for update;
  if r.status = 'SUCCEEDED' then
    return jsonb_build_object('action','SKIP_COMPLETED','scanId',r.id);
  elsif r.status = 'RUNNING' and r.lease_expires_at > p_now then
    return jsonb_build_object('action','SKIP_IN_PROGRESS','scanId',r.id);
  end if;
  update public.tp_scan_runs set status = 'RUNNING', started_at = p_now,
    last_attempt_at = p_now, lease_expires_at = p_now + interval '10 minutes',
    attempt_count = attempt_count + 1, execution_token = p_token,
    completed_at = null, error_code = null, error_message = null where id = r.id;
  return jsonb_build_object('action','RUN','scanId',r.id,'executionToken',p_token);
end $$;

create function public.tp_claim_advisory(p_advisory jsonb, p_scan_id uuid, p_token uuid,
  p_now timestamptz) returns text
language plpgsql security invoker set search_path = public as $$
declare a public.tp_signal_advisories; previous public.tp_signal_advisories; inserted text;
begin
  perform 1 from public.tp_scan_runs where id = p_scan_id and execution_token = p_token
    and status = 'RUNNING' and lease_expires_at > p_now for update;
  if not found then raise exception 'SCAN_OWNERSHIP_LOST'; end if;
  a := jsonb_populate_record(null::public.tp_signal_advisories, p_advisory);
  if a.signal_valid_until <= p_now then return 'SKIPPED_EXPIRED'; end if;
  insert into public.tp_signal_advisories(signal_id,symbol,direction,strategy_id,strategy_version,
    signal_time,signal_valid_until,current_reference_price,suggested_entry_reference,stop_loss,
    take_profit,risk_reward,score,grade,market_regime,data_freshness,recipient,scan_run_id,
    strategy_snapshot_id,delivery_status,attempt_count,last_attempt_at,delivery_token,delivery_lease_expires_at)
  values(a.signal_id,a.symbol,a.direction,a.strategy_id,a.strategy_version,a.signal_time,
    a.signal_valid_until,a.current_reference_price,a.suggested_entry_reference,a.stop_loss,
    a.take_profit,a.risk_reward,a.score,a.grade,a.market_regime,a.data_freshness,a.recipient,p_scan_id,
    a.strategy_snapshot_id,'PENDING',1,p_now,p_token,p_now + interval '2 minutes')
  on conflict (signal_id) do nothing returning signal_id into inserted;
  if inserted is not null then return 'CLAIMED'; end if;
  select * into strict previous from public.tp_signal_advisories where signal_id = a.signal_id for update;
  if previous.delivery_status = 'SENT' then return 'SKIPPED_DUPLICATE'; end if;
  if previous.strategy_snapshot_id is null then
    update public.tp_signal_advisories set delivery_status = 'UNKNOWN',
      failure_reason = 'LEGACY_EVIDENCE_UNAVAILABLE' where signal_id = a.signal_id;
    return 'SKIPPED_UNKNOWN';
  end if;
  if previous.delivery_status = 'PENDING' and previous.delivery_started_at is not null
    and previous.delivery_lease_expires_at <= p_now then
    update public.tp_signal_advisories set delivery_status = 'UNKNOWN',
      failure_reason = 'DELIVERY_LEASE_EXPIRED_AFTER_START' where signal_id = a.signal_id;
    return 'SKIPPED_UNKNOWN';
  end if;
  if previous.delivery_status = 'UNKNOWN' then return 'SKIPPED_UNKNOWN'; end if;
  if not (previous.delivery_status = 'FAILED' and previous.attempt_count < 2
    or previous.delivery_status = 'PENDING' and previous.delivery_started_at is null
       and previous.delivery_lease_expires_at <= p_now) then return 'SKIPPED_DUPLICATE'; end if;
  -- A retry cannot email recalculated prices under an older immutable identity.
  if row(previous.symbol,previous.direction,previous.strategy_version,previous.signal_time,
      previous.signal_valid_until,previous.current_reference_price,previous.suggested_entry_reference,
      previous.stop_loss,previous.take_profit,previous.risk_reward,previous.score,previous.grade,
      previous.market_regime,previous.recipient)
    is distinct from row(a.symbol,a.direction,a.strategy_version,a.signal_time,a.signal_valid_until,
      a.current_reference_price,a.suggested_entry_reference,a.stop_loss,a.take_profit,a.risk_reward,
      a.score,a.grade,a.market_regime,a.recipient) then return 'SKIPPED_CHANGED'; end if;
  update public.tp_signal_advisories set delivery_status = 'PENDING',
    attempt_count = attempt_count + 1, last_attempt_at = p_now, scan_run_id = p_scan_id,
    delivery_token = p_token, delivery_started_at = null,
    delivery_lease_expires_at = p_now + interval '2 minutes', failure_reason = null
  where signal_id = a.signal_id;
  return 'RETRY_CLAIMED';
end $$;

create function public.tp_start_advisory_delivery(p_signal_id text, p_scan_id uuid,
  p_token uuid, p_now timestamptz) returns boolean
language plpgsql security invoker set search_path = public as $$
begin
  perform 1 from public.tp_scan_runs where id = p_scan_id and execution_token = p_token
    and status = 'RUNNING' and lease_expires_at > p_now for update;
  if not found then return false; end if;
  update public.tp_signal_advisories set delivery_started_at = p_now
  where signal_id = p_signal_id and scan_run_id = p_scan_id and delivery_token = p_token
    and delivery_status = 'PENDING' and delivery_started_at is null
    and signal_valid_until > p_now and delivery_lease_expires_at > p_now;
  return found;
end $$;

revoke all on function public.tp_protect_advisory_evidence() from public, anon, authenticated;
revoke all on function public.tp_begin_advisory_scan(text,timestamptz,timestamptz,uuid) from public, anon, authenticated;
revoke all on function public.tp_claim_advisory(jsonb,uuid,uuid,timestamptz) from public, anon, authenticated;
revoke all on function public.tp_start_advisory_delivery(text,uuid,uuid,timestamptz) from public, anon, authenticated;
grant execute on function public.tp_begin_advisory_scan(text,timestamptz,timestamptz,uuid) to service_role;
grant execute on function public.tp_claim_advisory(jsonb,uuid,uuid,timestamptz) to service_role;
grant execute on function public.tp_start_advisory_delivery(text,uuid,uuid,timestamptz) to service_role;
