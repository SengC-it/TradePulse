-- Read-only. 31 most recent due reviews by the Shanghai calendar, grace until 00:30.
select * from public.tp_review_coverage(now()) order by planned;
