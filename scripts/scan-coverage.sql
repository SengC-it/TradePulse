-- One row per complete UTC hour in the last 31 days. Change the two bounds to replay a past incident.
with bounds as (
  select date_trunc('hour', now()) - interval '31 days' as first_hour, date_trunc('hour', now()) as end_hour
), hours as (
  select generate_series(first_hour, end_hour - interval '1 hour', interval '1 hour') as slot from bounds
)
select h.slot, coalesce(r.status, 'MISSING') as scan_status, r.id as scan_id,
       e.evaluations, e.formal_candidates, a.registered, a.sent, a.failed, a.unknown,
       r.completed_at, r.error_code
from hours h
left join public.tp_scan_runs r on r.run_key = 'hourly-1h:' || to_char(h.slot at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')
left join lateral (
  select count(*) evaluations, count(*) filter (where formal_signal) formal_candidates
  from public.tp_signal_evaluations where scan_run_id = r.id
) e on true
left join lateral (
  select count(*) registered, count(*) filter(where delivery_status='SENT') sent,
         count(*) filter(where delivery_status='FAILED') failed, count(*) filter(where delivery_status='UNKNOWN') unknown
  from public.tp_signal_advisories where scan_run_id = r.id
) a on true
order by h.slot;
