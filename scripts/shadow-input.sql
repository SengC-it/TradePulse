-- Export the JSON value. No account, recipient or credential fields.
select coalesce(jsonb_agg(to_jsonb(a) order by a.signal_time, a.signal_id), '[]'::jsonb) as alerts
from (
  select signal_id, symbol, direction, signal_time, sent_at, signal_valid_until,
         score, suggested_entry_reference, stop_loss
  from public.tp_signal_advisories
  where delivery_status = 'SENT' and strategy_version = 'baseline-001'
    and signal_time >= '2026-12-01 00:00Z' and signal_time < '2027-03-01 00:00Z'
) a;
