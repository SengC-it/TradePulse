-- Export the JSON array into .tmp/b2/cohort.json. No A3 data.
select json_agg(a order by t,symbol,direction) from (
select symbol,direction,grade,round(extract(epoch from signal_time)*1000)::bigint t,round(extract(epoch from sent_at)*1000)::bigint sent,round(extract(epoch from signal_valid_until)*1000)::bigint expiry,suggested_entry_reference::double precision entry,stop_loss::double precision stop
from tp_signal_advisories
where delivery_status='SENT' and strategy_version='baseline-001' and signal_time>='2026-08-23 00:00Z' and signal_time<'2026-12-01 00:00Z'
) a;
