-- Runs only in the local isolated database created by verify-signal-quality-db.mjs.
set role service_role;
do $$
declare
  a jsonb; payload_text text; snapshot_id text; run1 jsonb; run2 jsonb;
  t1 uuid := '10000000-0000-4000-8000-000000000001';
  t2 uuid := '10000000-0000-4000-8000-000000000002';
  changed integer;
begin
  if (select count(*) from public.tp_signal_advisories where signal_id in ('legacy-pending','legacy-uncertain') and delivery_status='UNKNOWN' and strategy_snapshot_id is null) <> 2
    then raise exception 'Ambiguous legacy data not preserved as unknown'; end if;
  if not exists(select 1 from public.tp_signal_advisories where signal_id='legacy-sent' and delivery_status='SENT' and strategy_snapshot_id is null)
    then raise exception 'Legacy sent evidence changed'; end if;
  a := jsonb_build_object('signal_id','concurrent-signal','symbol','BTCUSDT','direction','LONG',
    'strategy_id','baseline-001','strategy_version','baseline-001','signal_time','2026-10-17T23:59:59Z',
    'signal_valid_until','2026-10-18T01:00:00Z','current_reference_price',100,
    'suggested_entry_reference',100,'stop_loss',98,'take_profit',104,'risk_reward',2,
    'score',85,'grade','A','market_regime','{}'::jsonb,'data_freshness','{}'::jsonb,'recipient','test@example.invalid');
  -- Test advisory embedded for cross-process fixtures; application snapshots contain actual strategy/input evidence.
  payload_text := jsonb_build_object('strategyVersion','baseline-001','testAdvisory',a)::text;
  snapshot_id := encode(sha256(convert_to(payload_text,'UTF8')),'hex');
  a := a || jsonb_build_object('strategy_snapshot_id', snapshot_id);
  -- Avoid circular hash: cross-process fixture gets snapshot id separately below.
  insert into public.tp_advisory_snapshots(id,strategy_version,payload) values(snapshot_id,'baseline-001',payload_text);
  begin
    update public.tp_advisory_snapshots set payload=payload where id=snapshot_id;
    raise exception 'Snapshot update was allowed';
  exception when insufficient_privilege then null;
  when raise_exception then
    if sqlerrm <> 'Advisory snapshots are immutable' then raise; end if;
  end;
  begin
    insert into public.tp_advisory_snapshots(id,strategy_version,payload) values(repeat('0',64),'baseline-001',payload_text);
    raise exception 'Invalid hash was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.tp_advisory_snapshots(id,strategy_version,payload)
    values(encode(sha256(convert_to('{}','UTF8')),'hex'),'baseline-001','{}');
    raise exception 'Missing strategy version was accepted';
  exception when check_violation then null;
  end;
  run1 := public.tp_begin_advisory_scan('ownership','2026-10-18Z','2026-10-18Z',t1);
  if public.tp_claim_advisory(a || '{"signal_id":"legacy-auth"}',(run1->>'scanId')::uuid,t1,'2026-10-18Z') <> 'SKIPPED_UNKNOWN' then raise exception 'Legacy signal without snapshot retried'; end if;
  if public.tp_claim_advisory(a || '{"signal_id":"legacy-sent"}',(run1->>'scanId')::uuid,t1,'2026-10-18Z') <> 'SKIPPED_DUPLICATE' then raise exception 'Legacy sent retried'; end if;
  begin
    perform public.tp_claim_advisory((a - 'strategy_snapshot_id') || '{"signal_id":"no-snapshot"}',(run1->>'scanId')::uuid,t1,'2026-10-18Z');
    raise exception 'New signal without snapshot accepted';
  exception when raise_exception then
    if sqlerrm <> 'Matching strategy snapshot required' then raise; end if;
  end;
  if public.tp_claim_advisory(a || '{"signal_id":"safe-recovery"}',(run1->>'scanId')::uuid,t1,'2026-10-18Z') <> 'CLAIMED' then raise exception 'Initial claim failed'; end if;
  update public.tp_scan_runs set status='PARTIAL' where id=(run1->>'scanId')::uuid;
  run2 := public.tp_begin_advisory_scan('ownership','2026-10-18Z','2026-10-18T00:03Z',t2);
  if public.tp_start_advisory_delivery('safe-recovery',(run1->>'scanId')::uuid,t1,'2026-10-18T00:03Z') then raise exception 'Old owner started send'; end if;
  if public.tp_claim_advisory(a || '{"signal_id":"safe-recovery"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:03Z') <> 'RETRY_CLAIMED' then raise exception 'Safe unstarted recovery failed'; end if;
  if not public.tp_start_advisory_delivery('safe-recovery',(run2->>'scanId')::uuid,t2,'2026-10-18T00:03Z') then raise exception 'Owner could not start'; end if;
  if public.tp_start_advisory_delivery('safe-recovery',(run2->>'scanId')::uuid,t2,'2026-10-18T00:03Z') then raise exception 'Same send started twice'; end if;
  update public.tp_signal_advisories set delivery_status='SENT' where signal_id='safe-recovery' and delivery_token=t1;
  get diagnostics changed = row_count;
  if changed <> 0 then raise exception 'Old sender could finalize'; end if;
  update public.tp_scan_runs set status='SUCCEEDED' where id=(run1->>'scanId')::uuid and execution_token=t1;
  get diagnostics changed = row_count;
  if changed <> 0 then raise exception 'Old scan could finalize'; end if;
  if public.tp_claim_advisory(a || '{"signal_id":"safe-recovery"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:06Z') <> 'SKIPPED_UNKNOWN' then raise exception 'Started crashed send retried'; end if;
  if public.tp_claim_advisory(a || '{"signal_id":"safe-recovery"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:06Z') <> 'SKIPPED_UNKNOWN' then raise exception 'Unknown send retried'; end if;
  begin
    update public.tp_signal_advisories set stop_loss=97 where signal_id='safe-recovery';
    raise exception 'Signal evidence update was allowed';
  exception when raise_exception then
    if sqlerrm <> 'Advisory evidence is immutable' then raise; end if;
  end;
  begin
    perform public.tp_claim_advisory(a,(run1->>'scanId')::uuid,t1,'2026-10-18T00:06Z');
    raise exception 'Old scan claimed a signal';
  exception when raise_exception then
    if sqlerrm <> 'SCAN_OWNERSHIP_LOST' then raise; end if;
  end;
  if public.tp_claim_advisory(a || '{"signal_id":"expired"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:06Z') <> 'CLAIMED' then raise exception 'Fixture failed'; end if;
  if public.tp_start_advisory_delivery('expired',(run2->>'scanId')::uuid,t2,'2026-10-18T01:00Z') then raise exception 'Expired scan/signal started'; end if;
  if public.tp_claim_advisory(a || '{"signal_id":"rejected"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:06Z') <> 'CLAIMED' then raise exception 'Fixture failed'; end if;
  update public.tp_signal_advisories set delivery_status='FAILED' where signal_id='rejected';
  if public.tp_claim_advisory(a || '{"signal_id":"rejected","stop_loss":97}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:07Z') <> 'SKIPPED_CHANGED' then raise exception 'Changed geometry retried'; end if;
  if public.tp_claim_advisory(a || '{"signal_id":"rejected"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:07Z') <> 'RETRY_CLAIMED' then raise exception 'Definite rejection retry failed'; end if;
  update public.tp_signal_advisories set delivery_status='FAILED' where signal_id='rejected';
  if public.tp_claim_advisory(a || '{"signal_id":"rejected"}',(run2->>'scanId')::uuid,t2,'2026-10-18T00:08Z') <> 'SKIPPED_DUPLICATE' then raise exception 'Attempt cap bypassed'; end if;
  perform public.tp_begin_advisory_scan('expired-lease','2026-10-18Z','2026-10-18Z',t1);
  if public.tp_begin_advisory_scan('expired-lease','2026-10-18Z','2026-10-18T00:11Z',t2)->>'action' <> 'RUN' then raise exception 'Expired scan lease not recoverable'; end if;
  if not exists(select 1 from public.tp_scan_runs where run_key='expired-lease' and execution_token=t2 and attempt_count=2) then raise exception 'Wrong recovered owner'; end if;
  update public.tp_scan_runs set status='SUCCEEDED' where run_key='expired-lease';
  if public.tp_begin_advisory_scan('expired-lease','2026-10-18Z','2026-10-18T00:12Z',t1)->>'action' <> 'SKIP_COMPLETED' then raise exception 'Completed scan rerun'; end if;
end $$;
reset role;
do $$ begin
  begin
    update public.tp_advisory_snapshots set payload=payload;
    raise exception 'Owner bypassed snapshot immutability';
  exception when raise_exception then
    if sqlerrm <> 'Advisory snapshots are immutable' then raise; end if;
  end;
  if has_table_privilege('anon','public.tp_advisory_snapshots','SELECT')
    or has_table_privilege('authenticated','public.tp_advisory_snapshots','INSERT')
    or has_function_privilege('authenticated','public.tp_begin_advisory_scan(text,timestamptz,timestamptz,uuid)','EXECUTE')
    or has_function_privilege('anon','public.tp_claim_advisory(jsonb,uuid,uuid,timestamptz)','EXECUTE') then
    raise exception 'Evidence or RPC exposed to browser roles';
  end if;
  if not (select relrowsecurity from pg_class where oid='public.tp_advisory_snapshots'::regclass) then raise exception 'RLS missing'; end if;
end $$;
