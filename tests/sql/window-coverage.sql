-- Synthetic month, isolated inside a rollback-only test database transaction.
begin;
set local role service_role;
set local timezone='UTC';
insert into public.tp_scan_runs(run_key,scheduled_for,started_at,completed_at,status,
  symbols_requested,symbols_completed,attempt_count)
select 'hourly-1h:'||to_char(t,'YYYY-MM-DD"T"HH24:MI:SS".000Z"'),t+interval '5 minutes',
  t+interval '5 minutes',t+interval '5 minutes 30 seconds','SUCCEEDED',5,5,1
from generate_series('2026-06-01 00:00Z'::timestamptz,'2026-07-01 23:00Z','1 hour') t;

insert into public.tp_signal_evaluations(scan_run_id,strategy_version,evaluated_at,symbol,direction,status,formal_signal)
select r.id,'baseline-001',r.started_at+interval '1 second',s,d,'NO_ELIGIBLE_CANDIDATE',false
from public.tp_scan_runs r
cross join unnest(array['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','BNBUSDT']) s
cross join unnest(array['LONG','SHORT']) d
where r.started_at>='2026-06-01 00:00Z' and r.started_at<'2026-07-02 00:00Z';

insert into public.tp_review_runs(run_key,scheduled_for,started_at,completed_at,status,coverage_through)
select 'daily-review:'||to_char(t+interval '8 hours','YYYY-MM-DD'),t,t,t+interval '1 minute',
  'SUCCEEDED',t-interval '1 millisecond'
from generate_series('2026-06-01 16:15Z'::timestamptz,'2026-07-01 16:15Z','1 day') t;

-- Prove non-UTC session settings do not alter either schedule.
set local timezone='America/New_York';
do $$
begin
  if not (select count(*)=744 and count(distinct slot)=744 and count(issue)=0 and sum(evaluations)=7440
    from public.tp_scan_coverage('2026-07-01 23:45Z',744,'baseline-001'))
    then raise exception 'Full month of valid evaluations was not green'; end if;
  if not (select count(*)=31 and count(distinct review_key)=31 and count(issue)=0
    from public.tp_review_coverage('2026-07-02 00:00Z'))
    then raise exception 'Full month of daily reviews was not green'; end if;
end $$;

-- Reproduce a continuous outage and four independent failure modes.
delete from public.tp_scan_runs where started_at>='2026-06-05 04:00Z' and started_at<'2026-06-07 13:00Z';
update public.tp_signal_evaluations set status='INVALID' where evaluated_at='2026-06-01 00:05:01Z'
  and symbol='BTCUSDT' and direction='LONG';
update public.tp_signal_evaluations set evaluated_at=evaluated_at+interval '1 hour'
  where evaluated_at='2026-06-01 01:05:01Z' and symbol='ETHUSDT' and direction='SHORT';
update public.tp_scan_runs set symbols_completed=4 where started_at='2026-06-01 02:05Z';
update public.tp_scan_runs set status='FAILED' where started_at='2026-06-01 03:05Z';

delete from public.tp_review_runs where scheduled_for='2026-06-01 16:15Z';
update public.tp_review_runs set completed_at=scheduled_for+interval '16 minutes' where scheduled_for='2026-06-02 16:15Z';
update public.tp_review_runs set coverage_through=null where scheduled_for='2026-06-03 16:15Z';
update public.tp_review_runs set coverage_through=scheduled_for-interval '1 minute' where scheduled_for='2026-06-04 16:15Z';
update public.tp_review_runs set status='FAILED' where scheduled_for='2026-06-05 16:15Z';

do $$
begin
  if not (select count(*)=744 and count(issue)=61 and count(*) filter(where issue='MISSING')=57
    and min(slot) filter(where issue='MISSING')='2026-06-05 04:00Z'
    and max(slot) filter(where issue='MISSING')='2026-06-07 12:00Z'
    and count(*) filter(where issue='INVALID_EVALUATIONS')=2
    and count(*) filter(where issue='SCAN_MISMATCH')=1 and count(*) filter(where issue='FAILED')=1
    from public.tp_scan_coverage('2026-07-01 23:00Z',744,'baseline-001'))
    then raise exception 'Wrong scan outage, reason or denominator'; end if;
  if not (select count(*)=31 and count(issue)=5
    and array_agg(issue order by planned) filter(where issue is not null)=
      array['MISSING','LATE','MISSING_WATERMARK','STALE_WATERMARK','FAILED']
    from public.tp_review_coverage('2026-07-02 00:00Z'))
    then raise exception 'Wrong daily review issues or denominator'; end if;
end $$;
rollback;
