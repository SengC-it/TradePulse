insert into auth.users(id) values ('10000000-0000-4000-8000-000000000001'), ('10000000-0000-4000-8000-000000000002');
insert into public.tp_authorized_users(user_id,access_level,enabled)
values ('10000000-0000-4000-8000-000000000001','OWNER',true);
insert into public.tp_advisory_feedback(signal_id,user_id,event)
select signal_id,'10000000-0000-4000-8000-000000000001','SEEN'
from public.tp_signal_advisories limit 1;
set role authenticated;
select set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
do $$ begin
  if (select count(*) from public.tp_advisory_feedback) <> 1 then raise exception 'Owner feedback missing'; end if;
  if has_table_privilege(current_user,'public.tp_advisory_feedback','INSERT') then raise exception 'Unverified browser write permitted'; end if;
end $$;
select set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000002',false);
do $$ begin
  if exists (select 1 from public.tp_advisory_feedback) then raise exception 'Other user feedback visible'; end if;
end $$;
reset role;
