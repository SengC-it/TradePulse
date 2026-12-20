-- Synthetic, rollback-only. Run after the delivery and feedback fixtures.
begin;
set local role service_role;
set local timezone='UTC';
do $$
declare
  t timestamptz := date_trunc('day',now())-interval '1 day'+interval '16 hours 15 minutes';
  k text := 'daily-review:'||to_char(t+interval '8 hours','YYYY-MM-DD');
  r jsonb; s jsonb; finished jsonb; rid uuid;
  token1 uuid := gen_random_uuid(); token2 uuid := gen_random_uuid(); scan uuid;
  h timestamptz := date_trunc('hour',t)-interval '1 hour';
  key text := 'hourly-1h:'||to_char(h,'YYYY-MM-DD"T"HH24:MI:SS".000Z"');
  rows10 jsonb; a jsonb; snap text; payload_text text;
begin
  if exists(select 1 from pg_proc p where p.proname in ('tp_seed_reviews','tp_confirm_delivery','tp_claim_review_attempt',
    'tp_review_inputs','tp_alert_context','tp_scan_coverage','tp_review_coverage','tp_record_evaluations',
    'tp_save_review','tp_finish_review','tp_archive_scan_attempt','tp_archive_review_attempt')
    and (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute')))
    then raise exception 'Non-service access to private evidence'; end if;
  if (select count(*) from public.tp_scan_coverage(h,744,'baseline-001') where issue='MISSING')<>744
    then raise exception 'Missing scan denominator'; end if;
  if (select count(*) from public.tp_review_coverage(t+interval '15 minutes') where issue='MISSING')<>31
    or (select max(planned) from public.tp_review_coverage(t+interval '14 minutes 59 seconds'))<>t-interval '1 day'
    then raise exception 'Invalid review denominator or grace boundary'; end if;
  if public.tp_alert_context('baseline-001',t) is not null then raise exception 'Invented review point'; end if;
  scan := (public.tp_begin_advisory_scan(key,h+interval '5 minutes',h+interval '5 minutes',token1)->>'scanId')::uuid;
  if public.tp_begin_advisory_scan(key,h+interval '10 minutes',h+interval '10 minutes',token2)->>'action'<>'SKIP_IN_PROGRESS'
    then raise exception 'Did not respect lease'; end if;
  -- Active DB leases use wall time. Only fixture clocks are advanced for this test.
  update public.tp_scan_runs set lease_expires_at=now()+interval '5 minutes' where id=scan;
  select jsonb_agg(jsonb_build_object('scan_run_id',scan,'strategy_version','baseline-001',
    'evaluated_at',h+interval '5 minutes','symbol',sym,'direction',d,'formal_signal',false,
    'status','NO_ELIGIBLE_CANDIDATE') order by sym,d) into rows10
    from unnest(array['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','BNBUSDT']) sym
    cross join unnest(array['LONG','SHORT']) d;
  begin
    perform public.tp_record_evaluations(scan,token1,rows10-0);
    raise exception 'Incomplete evaluation accepted';
  exception when raise_exception then if sqlerrm<>'INCOMPLETE_EVALUATIONS' then raise; end if; end;
  perform public.tp_record_evaluations(scan,token1,jsonb_set(rows10,'{0,status}','"INVALID"'));
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'INVALID_EVALUATIONS'
    then raise exception 'Ten including INVALID passed'; end if;
  update public.tp_scan_runs set lease_expires_at=h+interval '15 minutes' where id=scan;
  if public.tp_begin_advisory_scan(key,h+interval '22 minutes',h+interval '22 minutes',token2)->>'action'<>'RUN'
    then raise exception 'No recovery after 10-minute lease'; end if;
  if not exists(select 1 from public.tp_system_events where operation='scan-attempt' and scan_id=scan
    and jsonb_array_length(metadata->'evaluations')=10 and metadata::text like '%INVALID%')
    then raise exception 'Prior evaluation attempt lost'; end if;
  update public.tp_scan_runs set lease_expires_at=now()+interval '5 minutes' where id=scan;
  begin
    perform public.tp_record_evaluations(scan,token1,rows10);
    raise exception 'Old owner overwrote evaluations';
  exception when raise_exception then if sqlerrm<>'SCAN_OWNERSHIP_LOST' then raise; end if; end;
  perform public.tp_record_evaluations(scan,token2,rows10);
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'INVALID_EVALUATIONS'
    then raise exception 'Reused observation clock'; end if;
  update public.tp_signal_evaluations set evaluated_at=h+interval '22 minutes' where scan_run_id=scan;
  update public.tp_signal_evaluations set status='FORMAL_SIGNAL',formal_signal=true,grade='A',score=85,
    entry_reference=100,stop_reference=98,take_profit_reference=104
    where scan_run_id=scan and symbol='BTCUSDT' and direction='LONG';
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'DELIVERY_MISMATCH'
    then raise exception 'Unregistered candidate passed'; end if;
  select payload::jsonb->'testAdvisory' into a from public.tp_advisory_snapshots
    where payload::jsonb ? 'testAdvisory' limit 1;
  payload_text := jsonb_build_object('strategyVersion','baseline-001','market',jsonb_build_object(
    'serverTime',jsonb_build_object('serverTime',(extract(epoch from h+interval '22 minutes')*1000)::bigint)))::text;
  snap := encode(sha256(convert_to(payload_text,'UTF8')),'hex');
  insert into public.tp_advisory_snapshots(id,strategy_version,payload) values(snap,'baseline-001',payload_text);
  a := a||jsonb_build_object('signal_id','review-coverage','strategy_snapshot_id',snap,
    'signal_time',h-interval '1 millisecond','signal_valid_until',h+interval '1 hour'-interval '1 millisecond',
    'data_freshness',jsonb_build_object('status','FRESH','ageMs',1320001,
      'candleCloseTime',to_char(h-interval '1 millisecond','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'sourceServerTime',to_char(h+interval '22 minutes','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  -- A self-consistent freshness object attached to another snapshot is still invalid.
  begin
    perform public.tp_claim_advisory(a||jsonb_build_object('data_freshness',jsonb_build_object(
      'status','FRESH','ageMs',1260001,
      'candleCloseTime',to_char(h-interval '1 millisecond','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'sourceServerTime',to_char(h+interval '21 minutes','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))),
      scan,token2,h+interval '22 minutes');
    update public.tp_signal_advisories set delivery_status='SENT',sent_at=h+interval '23 minutes',
      email_message_id='<fixture>' where signal_id='review-coverage';
    if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'DELIVERY_MISMATCH'
      then raise exception 'Unrelated original snapshot passed'; end if;
    raise exception using errcode='TST01',message='rollback mismatch fixture';
  exception when sqlstate 'TST01' then null; end;
  perform public.tp_claim_advisory(a,scan,token2,h+interval '22 minutes');
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'STALE_PENDING'
    then raise exception 'Old pending undetected'; end if;
  update public.tp_signal_advisories set delivery_status='UNKNOWN' where signal_id='review-coverage';
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'UNKNOWN'
    then raise exception 'Uncertain send passed'; end if;
  if public.tp_confirm_delivery('review-coverage',token2,h+interval '23 minutes','<test>')
    then raise exception 'Unknown delivery automatically converted to sent'; end if;
  -- Reset this synthetic case only, then model SMTP acceptance and a lost database response.
  update public.tp_signal_advisories set delivery_status='PENDING' where signal_id='review-coverage';
  if public.tp_confirm_delivery('review-coverage',token2,h+interval '23 minutes','<test>')
    then raise exception 'Accepted without a delivery start'; end if;
  if not public.tp_start_advisory_delivery('review-coverage',scan,token2,h+interval '22 minutes')
    then raise exception 'Delivery start rejected'; end if;
  if not public.tp_confirm_delivery('review-coverage',token2,h+interval '23 minutes','<test>')
    then raise exception 'First acceptance failed'; end if;
  if not public.tp_confirm_delivery('review-coverage',token2,h+interval '23 minutes','<test>')
    or public.tp_confirm_delivery('review-coverage',token2,h+interval '23 minutes','<new-id>')
    or public.tp_confirm_delivery('review-coverage',token2,h+interval '24 minutes','<test>')
    or public.tp_confirm_delivery('review-coverage',token1,h+interval '23 minutes','<test>')
    then raise exception 'Receipt idempotency or ownership mismatch'; end if;
  update public.tp_scan_runs set status='SUCCEEDED',completed_at=h+interval '24 minutes',signals_generated=1,
    symbols_completed=5,symbols_requested=5 where id=scan;
  if not exists(select 1 from public.tp_scan_coverage(h,1,'baseline-001')
    where issue is null and evaluations=10 and sent=1 and formal_candidates=1 and attempts=2
      and planned=h+interval '5 minutes' and started=h+interval '22 minutes' and observed=started
      and accepted_at[1]=h+interval '23 minutes') then raise exception 'Clean retry not accounted for'; end if;
  update public.tp_scan_runs set completed_at=h+interval '22 minutes 50 seconds' where id=scan;
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'DELIVERY_MISMATCH'
    then raise exception 'Acceptance after scan completion passed'; end if;
  update public.tp_scan_runs set completed_at=h+interval '24 minutes' where id=scan;
  update public.tp_signal_evaluations set score=84 where scan_run_id=scan and formal_signal;
  if (select issue from public.tp_scan_coverage(h,1,'baseline-001')) is distinct from 'DELIVERY_MISMATCH'
    then raise exception 'Score mismatch passed'; end if;
  if (select issue from public.tp_scan_coverage(h,1,'other-version')) is distinct from 'INVALID_EVALUATIONS'
    then raise exception 'Version mismatch passed'; end if;

  -- Scope the synthetic review ledger to one known SENT row.
  update public.tp_signal_advisories set delivery_status='UNKNOWN' where signal_id<>'review-coverage' and delivery_status='SENT';
  r := public.tp_claim_review_attempt(k,t,t,t+interval '10 minutes');
  rid := (r->>'runId')::uuid;
  if (r->>'attempt')::int<>1 or (select count(*) from public.tp_review_inputs())<>1
    then raise exception 'Bad first review'; end if;
  if public.tp_claim_review_attempt(k,t,t+interval '1 minute',t+interval '11 minutes')->>'action'<>'SKIP_IN_PROGRESS'
    then raise exception 'Concurrent review not fenced'; end if;
  r := public.tp_claim_review_attempt(k,t+interval '12 minutes',t+interval '12 minutes',now()+interval '5 minutes');
  if (r->>'attempt')::int<>2 or (r->>'runId')::uuid<>rid or
    not exists(select 1 from public.tp_system_events where operation='review-attempt' and metadata->>'runKey'=k)
    then raise exception 'No review takeover history'; end if;
  begin
    perform public.tp_seed_reviews(rid,1,array['review-coverage']);
    raise exception 'Old owner seeded reviews';
  exception when raise_exception then if sqlerrm<>'REVIEW_OWNERSHIP_LOST' then raise; end if; end;
  if public.tp_seed_reviews(rid,2,array['review-coverage','missing'])<>1
    then raise exception 'Review was not seeded'; end if;
  if public.tp_seed_reviews(rid,2,array['review-coverage'])<>0 then raise exception 'Existing review re-seeded'; end if;
  s := jsonb_build_object('signal_id','review-coverage','review_version','daily-review-001',
    'status','OPEN','entry_candle_time',h+interval '24 minutes','last_evaluated_candle_time',t);
  finished := jsonb_build_object('status','SUCCEEDED','coverage_through',t+interval '12 minutes'-interval '1 millisecond',
    'completed_at',t+interval '13 minutes','advisories_considered',1,'reviews_created',1,'reviews_updated',1,'reviews_resolved',1);
  if public.tp_save_review(rid,1,s,t+interval '12 minutes') or public.tp_finish_review(rid,1,finished)
    then raise exception 'Late owner accepted'; end if;
  if not public.tp_save_review(rid,2,s,t+interval '12 minutes') then raise exception 'Valid write failed'; end if;
  if public.tp_save_review(rid,2,s||jsonb_build_object('last_evaluated_candle_time',t-interval '1 minute'),t+interval '12 minutes')
    or public.tp_save_review(rid,2,s||jsonb_build_object('last_evaluated_candle_time',t+interval '12 minutes'),t+interval '12 minutes')
    or public.tp_save_review(rid,2,s||'{"signal_id":"missing"}',t+interval '12 minutes')
    then raise exception 'Regression, forming bar or zero-row write accepted'; end if;
  begin
    perform public.tp_finish_review(rid,2,finished);
    raise exception 'Insufficient coverage passed';
  exception when raise_exception then if sqlerrm<>'REVIEW_COVERAGE_INCOMPLETE' then raise; end if; end;
  s := s||jsonb_build_object('status','SL','exit_reference',98,'result_r',-1,'stop_gap_r',1.5,
    'exit_candle_time',t+interval '1 minute','last_evaluated_candle_time',t+interval '1 minute');
  if not public.tp_save_review(rid,2,s,t+interval '12 minutes') then raise exception 'Terminal save failed'; end if;
  if public.tp_save_review(rid,2,s||'{"status":"TP","result_r":2}',t+interval '12 minutes')
    or exists(select 1 from public.tp_review_inputs()) then raise exception 'Terminal review mutated or reloaded'; end if;
  if not public.tp_finish_review(rid,2,finished) then raise exception 'Review did not complete'; end if;
  if public.tp_finish_review(rid,2,finished) then raise exception 'Duplicate completion passed'; end if;
  if (select count(*) from public.tp_review_coverage(t+interval '15 minutes') where issue is null)<>1 then raise exception 'Valid review missing'; end if;
  if (public.tp_alert_context('baseline-001',t+interval '2 hours') #>> '{counts,BTCUSDTLONG,active}')::int is distinct from 0
    then raise exception 'Bad context'; end if;
  -- Reproduce the mail example, including a fourth new row from the current batch.
  insert into public.tp_signal_advisories(signal_id,symbol,direction,strategy_id,strategy_version,
    signal_time,signal_valid_until,current_reference_price,suggested_entry_reference,stop_loss,take_profit,
    risk_reward,score,grade,recipient,scan_run_id,strategy_snapshot_id,delivery_status,sent_at)
  select 'context-'||i,'BTCUSDT','LONG','baseline-001','baseline-001',slot-interval '1 millisecond',
    slot+interval '1 hour'-interval '1 millisecond',100,100,98,104,2,85,'A','test@example.invalid',
    scan,snap,'SENT',slot+interval '5 minutes'
  from (select i,date_trunc('hour',t)+i*interval '1 hour' as slot from generate_series(-23,4) i where i not in (-1,0)) c;
  insert into public.tp_advisory_reviews(signal_id,review_version,status,entry_candle_time,last_evaluated_candle_time)
    select signal_id,'daily-review-001','OPEN',sent_at,t+interval '11 minutes'
    from public.tp_signal_advisories where signal_id like 'context--%';
  if (public.tp_alert_context('baseline-001',date_trunc('hour',t)+interval '4 hours'-interval '1 millisecond')
       #> '{counts,BTCUSDTLONG}') is distinct from '{"active":22,"recent":3}'::jsonb
    then raise exception 'Open, post-review or same-batch context mixed'; end if;
  update public.tp_review_runs set coverage_through=null where id=rid;
  if (select issue from public.tp_review_coverage(t+interval '15 minutes') where review_key=k) is distinct from 'MISSING_WATERMARK'
    or public.tp_alert_context('baseline-001',t+interval '2 hours') is not null then raise exception 'Legacy watermark invented'; end if;
end $$;
rollback;
