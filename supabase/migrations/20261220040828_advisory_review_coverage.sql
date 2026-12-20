-- Service-only reconciliation. Keep existing signal identities and daily-review-001 outcomes.
alter table public.tp_review_runs add column coverage_through timestamptz;
alter table public.tp_advisory_reviews add column stop_gap_r numeric check (stop_gap_r >= 0);
create index tp_advisories_scan_idx on public.tp_signal_advisories(scan_run_id);

-- attempt_count is monotonic for each run, including takeovers of the same UUID.
create function public.tp_claim_review_attempt(p_run_key text, p_scheduled_for timestamptz,
  p_now timestamptz, p_lease_expires_at timestamptz) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare result jsonb;
begin
  result := public.tp_claim_review_run(p_run_key,p_scheduled_for,p_now,p_lease_expires_at);
  return result || jsonb_build_object('attempt',
    (select attempt_count from public.tp_review_runs where id=(result->>'runId')::uuid));
end $$;

create function public.tp_save_review(p_run_id uuid, p_attempt integer, p_state jsonb, p_at timestamptz)
returns boolean language plpgsql security invoker set search_path = public as $$
declare s public.tp_advisory_reviews;
begin
  perform 1 from public.tp_review_runs where id=p_run_id and attempt_count=p_attempt
    and status='RUNNING' and lease_expires_at>clock_timestamp() for update;
  if not found then return false; end if;
  s := jsonb_populate_record(null::public.tp_advisory_reviews,p_state);
  if p_at is null or p_at>clock_timestamp()+interval '1 minute'
     or (s.last_evaluated_candle_time is null and s.status<>'NO_ENTRY')
     or date_trunc('minute',s.last_evaluated_candle_time)<>s.last_evaluated_candle_time
     or s.exit_candle_time>s.last_evaluated_candle_time or s.entry_candle_time>s.last_evaluated_candle_time
     or s.entry_candle_time>s.exit_candle_time or (s.status in ('TP','SL') and s.result_r is null)
     or (s.status<>'SL' and s.stop_gap_r is not null) then return false; end if;
  update public.tp_advisory_reviews r set status=s.status,entry_candle_time=s.entry_candle_time,
    exit_candle_time=s.exit_candle_time,exit_reference=s.exit_reference,result_r=s.result_r,
    last_evaluated_candle_time=s.last_evaluated_candle_time,reason=s.reason,updated_at=p_at,stop_gap_r=s.stop_gap_r
  where r.signal_id=s.signal_id and r.review_version=s.review_version
    and r.status in ('OPEN','WAITING_ENTRY')
    and exists (
      select 1 from public.tp_signal_advisories a where a.signal_id=r.signal_id and a.delivery_status='SENT'
      and a.sent_at is not null and (s.entry_candle_time is null
        or (s.entry_candle_time>=a.sent_at and s.entry_candle_time<=a.signal_valid_until))
      and (s.status<>'NO_ENTRY' or (p_at>a.signal_valid_until and
        (date_trunc('minute',a.sent_at+interval '59.999999 seconds')>a.signal_valid_until
          or s.last_evaluated_candle_time>=date_trunc('minute',a.signal_valid_until)))))
    and (r.status<>'OPEN' or (s.status in ('OPEN','TP','SL','AMBIGUOUS') and r.entry_candle_time=s.entry_candle_time))
    and (r.last_evaluated_candle_time is null or s.last_evaluated_candle_time>r.last_evaluated_candle_time
      or (s.status='NO_ENTRY' and s.last_evaluated_candle_time=r.last_evaluated_candle_time))
    and (s.last_evaluated_candle_time is null or s.last_evaluated_candle_time+interval '1 minute'<=p_at);
  return found;
end $$;

-- Only active and never-reviewed alerts are needed. Keep the input ordered and paginable.
create function public.tp_review_inputs() returns setof public.tp_signal_advisories
language sql stable security invoker set search_path = public as $$
  select a.* from public.tp_signal_advisories a
  left join public.tp_advisory_reviews r using(signal_id)
  where a.delivery_status='SENT' and a.sent_at is not null
    and (r.status is null or r.status in ('WAITING_ENTRY','OPEN'))
$$;

create function public.tp_seed_reviews(p_run_id uuid,p_attempt integer,p_ids text[]) returns integer
language plpgsql security invoker set search_path = public as $$
declare n integer;
begin
  perform 1 from public.tp_review_runs where id=p_run_id and attempt_count=p_attempt
    and status='RUNNING' and lease_expires_at>clock_timestamp() for update;
  if not found then raise exception 'REVIEW_OWNERSHIP_LOST'; end if;
  if cardinality(p_ids)>200 then raise exception 'REVIEW_BATCH_TOO_LARGE'; end if;
  insert into public.tp_advisory_reviews(signal_id,review_version,status)
  select a.signal_id,'daily-review-001','WAITING_ENTRY' from public.tp_signal_advisories a
  where a.signal_id=any(p_ids) and a.delivery_status='SENT' and a.sent_at is not null
    and not exists(select 1 from public.tp_advisory_reviews r where r.signal_id=a.signal_id)
  on conflict(signal_id) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- No successful watermark without evidence for every SENT due at the captured start.
create function public.tp_finish_review(p_run_id uuid, p_attempt integer, p_summary jsonb)
returns boolean language plpgsql security invoker set search_path = public as $$
declare run public.tp_review_runs; s public.tp_review_runs;
begin
  select * into run from public.tp_review_runs where id=p_run_id and status='RUNNING'
    and attempt_count=p_attempt and lease_expires_at>clock_timestamp() for update;
  if not found then return false; end if;
  s := jsonb_populate_record(null::public.tp_review_runs,p_summary);
  if s.status not in ('SUCCEEDED','FAILED','PARTIAL') or s.completed_at is null
     or s.completed_at<run.started_at or s.completed_at>clock_timestamp()+interval '1 minute' then return false; end if;
  if s.status='SUCCEEDED' and (
    s.coverage_through is null or s.coverage_through>clock_timestamp() or s.coverage_through>s.completed_at
    or s.coverage_through+interval '1 millisecond' <> date_trunc('minute',s.coverage_through+interval '1 millisecond')
    or s.coverage_through < date_trunc('minute',run.started_at)-interval '1 millisecond'
    or exists (
      select 1 from public.tp_signal_advisories a left join public.tp_advisory_reviews r using(signal_id)
      where a.delivery_status='SENT' and (a.sent_at is null or (a.sent_at<=run.started_at and
        (r.signal_id is null or (r.status in ('OPEN','WAITING_ENTRY')
          and date_trunc('minute',a.sent_at + interval '59.999999 seconds') + interval '1 minute'
              <= s.coverage_through+interval '1 millisecond'
          and (r.last_evaluated_candle_time is null or
            r.last_evaluated_candle_time < date_trunc('minute',s.coverage_through))))))
    )) then raise exception 'REVIEW_COVERAGE_INCOMPLETE'; end if;
  update public.tp_review_runs set status=s.status,completed_at=s.completed_at,
    coverage_through=case when s.status='SUCCEEDED' then s.coverage_through end,
    lease_expires_at=null,advisories_considered=s.advisories_considered,reviews_created=s.reviews_created,
    reviews_updated=s.reviews_updated,reviews_resolved=s.reviews_resolved,error_code=s.error_code
  where id=p_run_id and lease_expires_at>clock_timestamp();
  return found;
end $$;

-- One short, consistent read for optional email context. Missing watermarks stay unknown.
create function public.tp_alert_context(p_version text,p_signal_time timestamptz)
returns jsonb language sql stable security invoker set search_path = public as $$
  with last_run as (
    select coverage_through,started_at from public.tp_review_runs
    order by started_at desc limit 1
  ), counts as (
    select a.symbol||a.direction as k,
      count(*) filter(where r.status='OPEN') as active,
      count(*) filter(where a.sent_at>l.coverage_through) as recent
    from public.tp_signal_advisories a left join public.tp_advisory_reviews r using(signal_id)
    cross join last_run l
    where a.strategy_version=p_version and a.delivery_status='SENT' and a.signal_time<p_signal_time
    group by 1
  )
  select jsonb_build_object('through',coverage_through,
    'counts',coalesce((select jsonb_object_agg(k,jsonb_build_object('active',active,'recent',recent)) from counts),'{}'::jsonb))
  from last_run where coverage_through is not null
$$;

create function public.tp_archive_review_attempt() returns trigger
language plpgsql security invoker set search_path=public as $$
begin
  if new.attempt_count>old.attempt_count then
    insert into public.tp_system_events(level,operation,status,error_code,metadata)
      values('WARN','review-attempt',old.status,old.error_code,jsonb_build_object(
        'runKey',old.run_key,'attempt',old.attempt_count,'scheduledFor',old.scheduled_for,
        'startedAt',old.started_at,'completedAt',old.completed_at,'leaseUntil',old.lease_expires_at,
        'considered',old.advisories_considered,'updated',old.reviews_updated,'resolved',old.reviews_resolved));
    new.coverage_through := null;
  end if;
  return new;
end $$;
create trigger tp_review_history before update of attempt_count on public.tp_review_runs
for each row execute function public.tp_archive_review_attempt();

-- Preserve prior attempts before reusing a scan key. Never put tokens or recipients in telemetry.
create function public.tp_archive_scan_attempt() returns trigger
language plpgsql security invoker set search_path = public as $$
begin
  if new.attempt_count>old.attempt_count then
    insert into public.tp_system_events(level,operation,status,error_code,scan_id,metadata)
    values ('WARN','scan-attempt',old.status,old.error_code,old.id,jsonb_build_object(
      'attempt',old.attempt_count,'scheduledFor',old.scheduled_for,'startedAt',old.started_at,
      'completedAt',old.completed_at,'leaseUntil',old.lease_expires_at,
      'evaluations',(select jsonb_agg(jsonb_build_array(symbol,direction,status,reason_code,evaluated_at,score))
        from public.tp_signal_evaluations where scan_run_id=old.id),
      'delivery',(select jsonb_agg(jsonb_build_array(symbol,direction,delivery_status,sent_at,attempt_count,
        strategy_snapshot_id,failure_reason))
        from public.tp_signal_advisories where scan_run_id=old.id)));
  end if;
  return new;
end $$;
create trigger tp_scan_history before update of attempt_count on public.tp_scan_runs
for each row execute function public.tp_archive_scan_attempt();

-- After SMTP acceptance, allow only the original acknowledgment to be retried.
create function public.tp_confirm_delivery(p_signal_id text,p_token uuid,p_sent_at timestamptz,p_message_id text)
returns boolean language plpgsql security invoker set search_path=public as $$
begin
  if p_sent_at is null or nullif(trim(p_message_id),'') is null then return false; end if;
  update public.tp_signal_advisories set delivery_status='SENT',sent_at=p_sent_at,
    email_message_id=p_message_id,failure_reason=null
  where signal_id=p_signal_id and delivery_token=p_token and delivery_status='PENDING'
    and delivery_started_at is not null and delivery_started_at<=p_sent_at;
  if found then return true; end if;
  return exists(select 1 from public.tp_signal_advisories where signal_id=p_signal_id
    and delivery_token=p_token and delivery_status='SENT' and sent_at=p_sent_at and email_message_id=p_message_id);
end $$;

-- Serialize evaluation replacement against lease takeover.
create function public.tp_record_evaluations(p_scan uuid,p_token uuid,p_rows jsonb)
returns integer language plpgsql security invoker set search_path = public as $$
declare n integer;
begin
  perform 1 from public.tp_scan_runs where id=p_scan and execution_token=p_token
    and status='RUNNING' and lease_expires_at>clock_timestamp() for update;
  if not found then raise exception 'SCAN_OWNERSHIP_LOST'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows)<>10
    then raise exception 'INCOMPLETE_EVALUATIONS'; end if;
  insert into public.tp_signal_evaluations(scan_run_id,strategy_version,evaluated_at,symbol,direction,status,
    reason_code,symbol_regime,btc_regime,score,grade,formal_signal,entry_reference,stop_reference,
    take_profit_reference,score_breakdown)
  select p_scan,strategy_version,evaluated_at,symbol,direction,status,
    reason_code,symbol_regime,btc_regime,score,grade,formal_signal,entry_reference,stop_reference,
    take_profit_reference,score_breakdown
  from jsonb_populate_recordset(null::public.tp_signal_evaluations,p_rows) where scan_run_id=p_scan
  on conflict(scan_run_id,symbol,direction) do update set
    strategy_version=excluded.strategy_version,evaluated_at=excluded.evaluated_at,status=excluded.status,
    reason_code=excluded.reason_code,symbol_regime=excluded.symbol_regime,btc_regime=excluded.btc_regime,
    score=excluded.score,grade=excluded.grade,formal_signal=excluded.formal_signal,
    entry_reference=excluded.entry_reference,stop_reference=excluded.stop_reference,
    take_profit_reference=excluded.take_profit_reference,score_breakdown=excluded.score_breakdown;
  get diagnostics n = row_count;
  if n<>10 then raise exception 'INCOMPLETE_EVALUATIONS'; end if;
  return n;
end $$;

-- One row even for a missing UTC hour. Only public market references, no message IDs in the output.
create function public.tp_scan_coverage(p_last timestamptz,p_hours integer,p_version text)
returns table(slot timestamptz, scan_status text, scan_id uuid, planned timestamptz, started timestamptz,
  observed timestamptz, completed timestamptz, attempts integer, evaluations bigint, formal_candidates bigint,
  registered bigint, sent bigint, failed bigint, pending bigint, uncertain bigint, accepted_at timestamptz[],
  issue text, error_code text)
language sql stable security invoker set search_path=public set timezone='UTC' as $$
  with slots as (
    select date_trunc('hour',p_last)-n*interval '1 hour' h
    from generate_series(0,least(p_hours,744)-1) n
  )
  select h,coalesce(r.status,'MISSING'),r.id,h+interval '5 minutes',r.started_at,e.obs,r.completed_at,r.attempt_count,
    e.n,e.formal,a.n,a.sent,a.failed,a.pending,a.uncertain,a.times,
    case when r.id is null then 'MISSING'
         when r.status not in ('RUNNING','SUCCEEDED') then r.status
         when r.status='RUNNING' and coalesce(r.lease_expires_at<=now(),true) then 'ABANDONED'
         when date_trunc('hour',r.scheduled_for)<>h or date_trunc('hour',r.started_at)<>h then 'SLOT_MISMATCH'
         when e.n<>10 or e.bad>0 or e.clocks<>1 then 'INVALID_EVALUATIONS'
         when a.stale>0 then 'STALE_PENDING'
         when a.pending>0 then 'PENDING'
         when a.uncertain>0 then 'UNKNOWN'
         when a.failed>0 then 'FAILED_DELIVERY'
         when a.n<>e.formal or a.sent<>e.formal or e.unmatched>0 then 'DELIVERY_MISMATCH'
         when r.status='SUCCEEDED' and (r.completed_at is null or r.completed_at<r.started_at
           or r.symbols_completed<>5 or r.symbols_requested<>5 or r.signals_generated<>e.formal) then 'SCAN_MISMATCH'
         else null end,r.error_code
  from slots left join public.tp_scan_runs r on r.run_key='hourly-1h:'||to_char(h,'YYYY-MM-DD"T"HH24:MI:SS".000Z"')
  cross join lateral (
    select count(*) n,min(ev.evaluated_at) obs,count(distinct ev.evaluated_at) clocks,
      count(*) filter(where ev.formal_signal) formal,
      count(*) filter(where ev.status='INVALID' or ev.strategy_version<>p_version
        or ev.evaluated_at<r.started_at-interval '1 minute'
        or ev.evaluated_at>coalesce(r.completed_at,now())+interval '1 minute'
        or date_trunc('hour',ev.evaluated_at)<>h or ev.formal_signal<>(ev.status='FORMAL_SIGNAL')) bad,
      count(*) filter(where ev.formal_signal and not exists (
        select 1 from public.tp_signal_advisories x join public.tp_advisory_snapshots s
          on s.id=x.strategy_snapshot_id and s.strategy_version=x.strategy_version
        cross join lateral (select case when (x.data_freshness->>'ageMs') ~ '^[0-9]{1,7}$'
          then (x.data_freshness->>'ageMs')::integer end as age_ms) f
        where x.scan_run_id=r.id and x.symbol=ev.symbol and x.direction=ev.direction
          and x.strategy_version=ev.strategy_version and x.signal_time=h-interval '1 millisecond'
          and x.signal_valid_until=x.signal_time+interval '1 hour'
          and x.delivery_status='SENT' and x.sent_at>=x.signal_time and x.sent_at<x.signal_valid_until
          and x.sent_at<=coalesce(r.completed_at,now()+interval '1 minute')
          and (x.delivery_started_at is null or x.delivery_started_at<=x.sent_at)
          and nullif(trim(x.email_message_id),'') is not null
          and x.data_freshness->>'status'='FRESH' and f.age_ms between 1 and 3599999
          and x.data_freshness->>'candleCloseTime'=to_char(x.signal_time,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          and x.data_freshness->>'sourceServerTime'=
            to_char(x.signal_time+f.age_ms*interval '1 millisecond','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          -- A retry may observe a newer clock. Match the immutable original to its own snapshot.
          and s.payload::json #>> '{market,serverTime,serverTime}'=
            ((extract(epoch from x.signal_time)*1000)::bigint+f.age_ms)::text
          and x.current_reference_price=ev.entry_reference
          and x.score=ev.score and x.grade=ev.grade and x.suggested_entry_reference=ev.entry_reference
          and x.stop_loss=ev.stop_reference and x.take_profit=ev.take_profit_reference)) unmatched
    from public.tp_signal_evaluations ev where ev.scan_run_id=r.id
  ) e cross join lateral (
    select count(*) n,count(*) filter(where delivery_status='SENT') sent,
      count(*) filter(where delivery_status='FAILED') failed,count(*) filter(where delivery_status='PENDING') pending,
      count(*) filter(where delivery_status='UNKNOWN') uncertain,
      count(*) filter(where delivery_status='PENDING' and coalesce(delivery_lease_expires_at<=now(),true)) stale,
      array_agg(sent_at order by sent_at) filter(where delivery_status='SENT') times
    from public.tp_signal_advisories where scan_run_id=r.id
  ) a order by h
$$;

-- Independent Shanghai daily plan. An old success without a watermark is unverified.
create function public.tp_review_coverage(p_as_of timestamptz)
returns table(planned timestamptz,review_key text,review_status text,attempts integer,started timestamptz,
  completed timestamptz,coverage_through timestamptz,issue text,error_code text)
language sql stable security invoker set search_path=public set timezone='UTC' as $$
  with expected as (
    select date_trunc('day',p_as_of-interval '16 hours 30 minutes')+
      interval '16 hours 15 minutes'-i*interval '1 day' t from generate_series(0,30) i
  ), slots as (
    select t, 'daily-review:'||to_char(t+interval '8 hours','YYYY-MM-DD') k from expected
  )
  select t,k,coalesce(r.status,'MISSING'),r.attempt_count,r.started_at,r.completed_at,r.coverage_through,
    case when r.id is null then 'MISSING'
         when r.status='RUNNING' and coalesce(r.lease_expires_at<=p_as_of,true) then 'ABANDONED'
         when r.status<>'SUCCEEDED' then r.status
         when r.started_at<t or r.scheduled_for<t or r.scheduled_for>=t+interval '45 minutes'
           or r.completed_at is null or r.completed_at<r.started_at or r.completed_at>p_as_of then 'SLOT_MISMATCH'
         when r.coverage_through is null then 'MISSING_WATERMARK'
         when r.coverage_through<t-interval '1 millisecond' or r.coverage_through>r.completed_at then 'STALE_WATERMARK'
         when r.completed_at>t+interval '15 minutes' then 'LATE'
         else null end,r.error_code
  from slots left join public.tp_review_runs r on r.run_key=k order by t
$$;

revoke all on function public.tp_claim_review_attempt(text,timestamptz,timestamptz,timestamptz),
  public.tp_save_review(uuid,integer,jsonb,timestamptz),
  public.tp_review_inputs(),
  public.tp_seed_reviews(uuid,integer,text[]),
  public.tp_confirm_delivery(text,uuid,timestamptz,text),
  public.tp_finish_review(uuid,integer,jsonb),
  public.tp_alert_context(text,timestamptz),
  public.tp_archive_review_attempt(),
  public.tp_review_coverage(timestamptz),
  public.tp_archive_scan_attempt(),
  public.tp_record_evaluations(uuid,uuid,jsonb),
  public.tp_scan_coverage(timestamptz,integer,text)
  from public,anon,authenticated;
grant execute on function public.tp_claim_review_attempt(text,timestamptz,timestamptz,timestamptz),
  public.tp_save_review(uuid,integer,jsonb,timestamptz),
  public.tp_review_inputs(),
  public.tp_seed_reviews(uuid,integer,text[]),
  public.tp_confirm_delivery(text,uuid,timestamptz,text),
  public.tp_finish_review(uuid,integer,jsonb),
  public.tp_alert_context(text,timestamptz),
  public.tp_archive_review_attempt(),
  public.tp_review_coverage(timestamptz),
  public.tp_archive_scan_attempt(),
  public.tp_record_evaluations(uuid,uuid,jsonb),
  public.tp_scan_coverage(timestamptz,integer,text)
  to service_role;
