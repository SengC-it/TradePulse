-- Synthetic pre-upgrade records; never populated from production data.
insert into public.tp_scan_runs(id,run_key,scheduled_for,status)
values('90000000-0000-4000-8000-000000000001','legacy-fixture','2026-10-18Z','PARTIAL');
insert into public.tp_signal_advisories(signal_id,symbol,direction,strategy_id,strategy_version,
  signal_time,signal_valid_until,current_reference_price,suggested_entry_reference,stop_loss,
  take_profit,risk_reward,score,grade,market_regime,data_freshness,recipient,scan_run_id,
  delivery_status,attempt_count,failure_reason)
select signal_id,'BTCUSDT','LONG','baseline-001','baseline-001','2026-10-17T23:59:59Z',
  '2026-10-18T01:00Z',100,100,98,104,2,85,'A','{}','{}','test@example.invalid',
  '90000000-0000-4000-8000-000000000001',status,1,reason
from (values('legacy-pending','PENDING',null),('legacy-uncertain','FAILED','SMTP_DELIVERY_FAILED'),
  ('legacy-auth','FAILED','SMTP_AUTH_FAILED'),('legacy-sent','SENT',null)) v(signal_id,status,reason);
