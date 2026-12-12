-- Automatic clean-up: old user forms and junk uploads are emailed to the admin as a backup, then deleted.
-- Run once in the Supabase SQL Editor (after the retention function is deployed, see supabase/RETENTION.md).
-- Safe to re-run: it keeps the existing secret and settings and replaces the schedule.

create extension if not exists pg_net;
create extension if not exists pg_cron;

-- Settings and the secret shared by the schedule and the function (never leaves the database).
insert into public.app_config (key, value)
values ('retention_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;
insert into public.app_config (key, value) values ('retention_days', '60') on conflict (key) do nothing;

-- What each run did, shown in the operator console (Mail tab).
create table if not exists public.retention_log (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  source text not null default 'schedule' check (source in ('schedule', 'manual')),
  retention_days int not null,
  files_found int not null default 0,
  bytes_found bigint not null default 0,
  backup_mails int not null default 0,
  files_deleted int not null default 0,
  status text not null check (status in ('ok', 'nothing_to_do', 'backup_failed', 'delete_failed')),
  note text
);
alter table public.retention_log enable row level security;
drop policy if exists "Operators read retention log" on public.retention_log;
create policy "Operators read retention log" on public.retention_log for select to authenticated using (public.is_operator());
revoke all on public.retention_log from anon, authenticated;
grant select on public.retention_log to authenticated;

-- Files that are due: (1) forms whose bookings are all older than p_days, (2) uploads no booking uses
-- and that are older than p_orphan_days. Only the Edge Function (service role) can call this.
create or replace function public.retention_candidates(p_days int, p_orphan_days int default 2)
returns table (kind text, path text, size bigint, uploaded timestamptz, booking_codes text, session_from date, session_to date, users text)
language sql
stable
security definer
set search_path = public, storage
as $$
  select 'expired_form'::text, b.form_path,
         coalesce(max((o.metadata->>'size')::bigint), 0), min(o.created_at),
         string_agg(b.booking_code::text, ', ' order by b.session_date), min(b.session_date), max(b.session_date),
         string_agg(distinct b.user_name, ', ')
  from public.bookings b
  left join storage.objects o on o.bucket_id = 'signed-forms' and o.name = b.form_path
  where b.form_path not in ('operator-entry', 'expired')
  group by b.form_path
  having max(b.session_date) < (now() at time zone 'Asia/Kolkata')::date - p_days
  union all
  select 'orphan_upload'::text, o.name, coalesce((o.metadata->>'size')::bigint, 0), o.created_at, null, null, null, null
  from storage.objects o
  where o.bucket_id = 'signed-forms'
    and o.created_at < now() - make_interval(days => p_orphan_days)
    and not exists (select 1 from public.bookings b where b.form_path = o.name)
  order by 1, 4;
$$;
revoke all on function public.retention_candidates(int, int) from public, anon, authenticated;
grant execute on function public.retention_candidates(int, int) to service_role;

-- After the files are gone: mark their bookings (the booking record itself stays) and sweep small junk tables.
create or replace function public.retention_finish(p_paths text[])
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare n integer;
begin
  update public.bookings set form_path = 'expired' where form_path = any(p_paths);
  get diagnostics n = row_count;
  delete from public.super_pin_ok where expires_at < now() - interval '1 day';
  delete from public.super_pin_attempts where locked_until is null and (last_fail_at is null or last_fail_at < now() - interval '1 day');
  return n;
end;
$$;
revoke all on function public.retention_finish(text[]) from public, anon, authenticated;
grant execute on function public.retention_finish(text[]) to service_role;

-- Every night at 03:00 IST (21:30 UTC). Each run handles a small batch, so a busy week never overloads the function.
select cron.schedule(
  'retention-cleanup',
  '30 21 * * *',
  $job$
  select net.http_post(
    url := 'https://feyaopefxbyhglbkqsch.supabase.co/functions/v1/retention',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-retention-secret', (select value from public.app_config where key = 'retention_secret')
    ),
    body := '{"action":"run"}'::jsonb,
    timeout_milliseconds := 150000
  );
  $job$
);
