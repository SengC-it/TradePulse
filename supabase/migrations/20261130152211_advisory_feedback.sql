create table public.tp_advisory_feedback (
  signal_id text not null references public.tp_signal_advisories(signal_id),
  user_id uuid not null references auth.users(id) on delete cascade,
  event text not null check (event in ('SEEN','ADOPTED','SKIPPED')),
  reason text check (reason in ('PRICE_MOVED','RELATED_SIGNAL','TIMING','OTHER')),
  recorded_at timestamptz not null default now(),
  primary key (user_id, signal_id, event)
);
alter table public.tp_advisory_feedback enable row level security;
revoke all on public.tp_advisory_feedback from public, anon, authenticated;
grant select on public.tp_advisory_feedback to authenticated;
create policy tp_read_own_feedback on public.tp_advisory_feedback for select to authenticated
using (user_id = (select auth.uid()) and exists (
  select 1 from public.tp_authorized_users au where au.user_id = (select auth.uid()) and au.enabled
));
grant select, insert on public.tp_advisory_feedback to service_role;
