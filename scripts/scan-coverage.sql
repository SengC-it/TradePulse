-- Read-only. Preserve the original columns before adding timing and reconciliation details.
select slot,scan_status,scan_id,evaluations,formal_candidates,registered,sent,failed,
       uncertain as unknown,completed as completed_at,error_code,
       planned,started,observed,attempts,pending,accepted_at,
       case when issue is null and scan_status='RUNNING' then 'RUNNING' else issue end as issue
from public.tp_scan_coverage(now()-interval '1 hour',744,'baseline-001')
order by slot;
