-- Self-healing: the database repairs its own scheduled jobs and re-starts jobs that did not finish, without anyone doing anything.
-- Run once in the Supabase SQL editor (after data_backup.sql and watchdog.sql). Safe to re-run.
-- What it does every hour (job "heal-jobs"), entirely inside the database so it keeps working even if an Edge Function is down:
--   1. recreates any scheduled job that is missing, switched off or changed (all jobs are defined in heal_cron_jobs below)
--   2. re-starts work that should have happened but did not: reminder mails, the weekly data backup, the clean-up, the holiday sync
--   3. tidies up: stale locks, old job history and old logs
-- Everything it does is written to heal_log (shown in Operator Console > System > Self-repair log).

create table if not exists public.heal_log (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  kind text not null,
  detail text
);
alter table public.heal_log enable row level security;
drop policy if exists "Operators read heal log" on public.heal_log;
create policy "Operators read heal log" on public.heal_log for select to authenticated using (public.is_operator());
revoke all on public.heal_log from anon, authenticated;
grant select on public.heal_log to authenticated;

-- One place that knows how to call an Edge Function with its secret.
create or replace function public.edge_call(p_fn text, p_header text, p_secret_key text, p_body jsonb default '{}'::jsonb)
returns bigint
language sql
security definer
set search_path = public, extensions
as $$
  select net.http_post(
    url := 'https://feyaopefxbyhglbkqsch.supabase.co/functions/v1/' || p_fn,
    headers := jsonb_build_object('Content-Type', 'application/json', p_header, (select value from public.app_config where key = p_secret_key)),
    body := p_body,
    timeout_milliseconds := 150000);
$$;
revoke all on function public.edge_call(text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.edge_call(text, text, text, jsonb) to service_role;

-- The full list of scheduled jobs. Edit here, then run heal_cron_jobs() (or wait an hour).
create or replace function public.heal_cron_jobs()
returns text[]
language plpgsql
security definer
set search_path = public, cron
as $$
declare
  fixed text[] := '{}';
  s record;
  cur record;
begin
  for s in select * from (values
    ('booking-reminders',      '30 12 * * *',  $c$select public.edge_call('booking-mail', 'x-mail-secret', 'mail_secret', '{"action":"remind"}'::jsonb)$c$),
    ('booking-reminders-retry','30 14 * * *',  $c$select public.edge_call('booking-mail', 'x-mail-secret', 'mail_secret', '{"action":"remind"}'::jsonb)$c$),
    ('booking-confirm-sweep',  '*/10 * * * *', $c$select public.edge_call('booking-mail', 'x-mail-secret', 'mail_secret', '{"action":"sweep"}'::jsonb)$c$),
    ('iisc-holiday-sync',      '30 1,13 * * *',$c$select public.edge_call('sync-holidays', 'x-sync-secret', 'holiday_sync_secret', '{}'::jsonb)$c$),
    ('retention-cleanup',      '30 21 * * *',  $c$select public.edge_call('retention', 'x-retention-secret', 'retention_secret', '{"action":"run"}'::jsonb)$c$),
    ('data-backup-weekly',     '30 20 * * 6',  $c$select public.edge_call('data-backup', 'x-backup-secret', 'backup_secret', '{"action":"run"}'::jsonb)$c$),
    ('watchdog-morning',       '30 3 * * *',   $c$select public.edge_call('watchdog', 'x-watchdog-secret', 'watchdog_secret', '{"action":"run"}'::jsonb)$c$),
    ('watchdog-evening',       '30 13 * * *',  $c$select public.edge_call('watchdog', 'x-watchdog-secret', 'watchdog_secret', '{"action":"run"}'::jsonb)$c$),
    ('heal-jobs',              '7 * * * *',    $c$select public.heal_run()$c$)
  ) as t(name, sched, cmd) loop
    select j.jobid, j.schedule, j.command, j.active into cur from cron.job j where j.jobname = s.name;
    if not found or not cur.active or cur.schedule <> s.sched or btrim(cur.command) <> btrim(s.cmd) then
      perform cron.schedule(s.name, s.sched, s.cmd);
      perform cron.alter_job((select jobid from cron.job where jobname = s.name), active := true);
      fixed := fixed || s.name;
    end if;
  end loop;
  return fixed;
end;
$$;
revoke all on function public.heal_cron_jobs() from public, anon, authenticated;
grant execute on function public.heal_cron_jobs() to service_role;

-- The hourly repair run. Every step is its own block: one failing step is logged and never stops the others.
create or replace function public.heal_run()
returns jsonb
language plpgsql
security definer
set search_path = public, cron
as $$
declare
  acts text[] := '{}';
  fixed text[];
  ist timestamp := now() at time zone 'Asia/Kolkata';
  n int; last_ok timestamptz; last_try timestamptz; d date; tries int;
  e_re text := '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$';
begin
  -- 1. scheduled jobs
  begin
    fixed := public.heal_cron_jobs();
    if array_length(fixed, 1) > 0 then
      insert into public.heal_log (kind, detail) values ('jobs', 'Re-created or re-enabled: ' || array_to_string(fixed, ', '));
      acts := acts || ('jobs: ' || array_to_string(fixed, ', '));
    end if;
  exception when others then insert into public.heal_log (kind, detail) values ('error', 'jobs: ' || left(sqlerrm, 250));
  end;

  -- 2a. reminders for tomorrow still unsent after 18:30 IST (at most 3 extra tries a day)
  begin
    if ist::time >= time '18:30' then
      d := ist::date + 1;
      select count(*) into n from public.bookings where session_date = d and status = 'confirmed' and email ~ e_re and remind_mail_at is null
        and created_at < (((d - 1)::timestamp + time '17:30') at time zone 'Asia/Kolkata');
      select count(*), max(ran_at) into tries, last_try from public.heal_log where kind = 'reminders' and ran_at > now() - interval '20 hours';
      if n > 0 and tries < 3 and (last_try is null or last_try < now() - interval '40 minutes') then
        perform public.edge_call('booking-mail', 'x-mail-secret', 'mail_secret', '{"action":"remind"}'::jsonb);
        insert into public.heal_log (kind, detail) values ('reminders', n || ' reminder mail(s) for ' || d || ' were not sent; asked the mail service to send them again');
        acts := acts || 'reminders';
      end if;
    end if;
  exception when others then insert into public.heal_log (kind, detail) values ('error', 'reminders: ' || left(sqlerrm, 250));
  end;

  -- 2b. weekly data backup overdue (more than 9 days), once it has run at least once
  begin
    select max(ran_at) into last_ok from public.data_backup_log where status = 'ok';
    select max(ran_at) into last_try from public.heal_log where kind = 'data-backup';
    if (last_ok is null or last_ok < now() - interval '9 days') and (last_try is null or last_try < now() - interval '12 hours')
       and exists (select 1 from public.data_backup_log) then
      perform public.edge_call('data-backup', 'x-backup-secret', 'backup_secret', '{"action":"run"}'::jsonb);
      insert into public.heal_log (kind, detail) values ('data-backup', 'The weekly data backup was overdue; started it again');
      acts := acts || 'data-backup';
    end if;
  exception when undefined_table then null;
            when others then insert into public.heal_log (kind, detail) values ('error', 'data-backup: ' || left(sqlerrm, 250));
  end;

  -- 2c. holiday sync has not checked for 30 hours
  begin
    select max(checked_at) into last_ok from public.holiday_sync_log;
    select max(ran_at) into last_try from public.heal_log where kind = 'holiday-sync';
    if (last_ok is null or last_ok < now() - interval '30 hours') and (last_try is null or last_try < now() - interval '6 hours') then
      perform public.edge_call('sync-holidays', 'x-sync-secret', 'holiday_sync_secret', '{}'::jsonb);
      insert into public.heal_log (kind, detail) values ('holiday-sync', 'The IISc holiday check had not run for 30 hours; started it again');
      acts := acts || 'holiday-sync';
    end if;
  exception when others then insert into public.heal_log (kind, detail) values ('error', 'holiday-sync: ' || left(sqlerrm, 250));
  end;

  -- 2d. old forms are due for backup and clean-up but no successful run in 54 hours
  begin
    select count(*) into n from public.retention_candidates(60, 2) where kind = 'expired_form';
    select max(ran_at) into last_ok from public.retention_log where status = 'ok';
    select max(ran_at) into last_try from public.heal_log where kind = 'retention';
    if n > 0 and (last_ok is null or last_ok < now() - interval '54 hours') and (last_try is null or last_try < now() - interval '12 hours') then
      perform public.edge_call('retention', 'x-retention-secret', 'retention_secret', '{"action":"run"}'::jsonb);
      insert into public.heal_log (kind, detail) values ('retention', n || ' old form(s) are due and no clean-up succeeded for 54 hours; started it again');
      acts := acts || 'retention';
    end if;
  exception when others then insert into public.heal_log (kind, detail) values ('error', 'retention: ' || left(sqlerrm, 250));
  end;

  -- 2e. the check bot itself has been silent for 30 hours: start it (it emails the admin if something is wrong)
  begin
    select max(ran_at) into last_ok from public.watchdog_log;
    select max(ran_at) into last_try from public.heal_log where kind = 'watchdog';
    if last_ok is not null and last_ok < now() - interval '30 hours' and (last_try is null or last_try < now() - interval '6 hours') then
      perform public.edge_call('watchdog', 'x-watchdog-secret', 'watchdog_secret', '{"action":"run"}'::jsonb);
      insert into public.heal_log (kind, detail) values ('watchdog', 'The check bot had been silent for 30 hours; started it again');
      acts := acts || 'watchdog';
    end if;
  exception when others then insert into public.heal_log (kind, detail) values ('error', 'watchdog: ' || left(sqlerrm, 250));
  end;

  -- 3. tidy up: a clean-up lock older than an hour, old job history and old logs
  begin
    delete from public.app_config where key = 'retention_lock' and (value is null or value::timestamptz < now() - interval '1 hour');
    delete from cron.job_run_details where end_time < now() - interval '14 days';
    delete from public.heal_log where ran_at < now() - interval '180 days';
    delete from public.retention_log where ran_at < now() - interval '2 years';
    begin delete from public.data_backup_log where ran_at < now() - interval '2 years'; exception when undefined_table then null; end;
  exception when others then insert into public.heal_log (kind, detail) values ('error', 'tidy: ' || left(sqlerrm, 250));
  end;

  return jsonb_build_object('actions', to_jsonb(acts));
end;
$$;
revoke all on function public.heal_run() from public, anon, authenticated;
grant execute on function public.heal_run() to service_role;

-- Start it: heal_cron_jobs creates every job, including the hourly "heal-jobs" itself.
select public.heal_cron_jobs();
