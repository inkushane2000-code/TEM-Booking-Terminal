-- Weekly emailed copy of the facility data (bookings, PIs, holidays, settings). Run once in the Supabase SQL editor,
-- then deploy the data-backup function and re-run supabase/watchdog.sql (see supabase/DATA_BACKUP.md).
insert into public.app_config (key, value)
values ('backup_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

create table if not exists public.data_backup_log (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  source text not null default 'schedule' check (source in ('schedule', 'manual')),
  status text not null check (status in ('ok', 'failed')),
  tables jsonb not null default '{}',
  bytes bigint not null default 0,
  note text
);
alter table public.data_backup_log enable row level security;
drop policy if exists "Operators read data backup log" on public.data_backup_log;
create policy "Operators read data backup log" on public.data_backup_log for select to authenticated using (public.is_operator());
revoke all on public.data_backup_log from anon, authenticated;
grant select on public.data_backup_log to authenticated;

-- Every Sunday 02:00 IST (Saturday 20:30 UTC).
do $$ begin
  if exists (select 1 from cron.job where jobname = 'data-backup-weekly') then perform cron.unschedule('data-backup-weekly'); end if;
end $$;
select cron.schedule('data-backup-weekly', '30 20 * * 6', $job$
  select net.http_post(url := 'https://feyaopefxbyhglbkqsch.supabase.co/functions/v1/data-backup',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-backup-secret', (select value from public.app_config where key = 'backup_secret')),
    body := '{"action":"run"}'::jsonb, timeout_milliseconds := 120000);
$job$);
