-- Watchdog: a bot that checks every automated job and mail, twice a day, and emails the admin when something is wrong.
-- Run once in the Supabase SQL editor (after retention_monthly.sql), then deploy the watchdog function (supabase/WATCHDOG.md).
insert into public.app_config (key, value)
values ('watchdog_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

create table if not exists public.watchdog_log (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  source text not null default 'schedule' check (source in ('schedule', 'manual')),
  status text not null check (status in ('ok', 'warn', 'fail')),
  checks jsonb not null default '[]',
  emailed boolean not null default false,
  note text
);
alter table public.watchdog_log enable row level security;
drop policy if exists "Operators read watchdog log" on public.watchdog_log;
create policy "Operators read watchdog log" on public.watchdog_log for select to authenticated using (public.is_operator());
revoke all on public.watchdog_log from anon, authenticated;
grant select on public.watchdog_log to authenticated;

-- All database-side checks. Returns [{key,label,status:ok|warn|fail,detail}].
create or replace function public.watchdog_checks()
returns jsonb
language plpgsql
security definer
set search_path = public, cron
as $$
declare
  out jsonb := '[]'::jsonb;
  ist timestamp := now() at time zone 'Asia/Kolkata';
  r record;
  n int; m int; d date; codes text; lim interval; last_run record;
  e_re text := '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$';
  k int; last_at timestamptz;
begin
  -- 1. scheduled jobs exist, are active, and ran recently
  for r in select * from (values ('booking-reminders', 26), ('iisc-holiday-sync', 14), ('retention-cleanup', 26), ('watchdog-morning', 26), ('watchdog-evening', 26), ('data-backup-weekly', 180), ('booking-reminders-retry', 26), ('booking-confirm-sweep', 1), ('heal-jobs', 3)) as t(job, hrs) loop
    select j.jobid, j.active into last_run from cron.job j where j.jobname = r.job;
    if not found then
      out := out || jsonb_build_object('key', 'job:' || r.job, 'label', 'Schedule ' || r.job, 'status', case when (r.job like 'watchdog%' or r.job like 'data-backup%' or r.job in ('booking-reminders-retry', 'booking-confirm-sweep', 'heal-jobs')) then 'ok' else 'fail' end, 'detail', case when (r.job like 'watchdog%' or r.job like 'data-backup%' or r.job in ('booking-reminders-retry', 'booking-confirm-sweep', 'heal-jobs')) then 'not scheduled yet' else 'the scheduled job is missing' end);
      continue;
    end if;
    if not last_run.active then
      out := out || jsonb_build_object('key', 'job:' || r.job, 'label', 'Schedule ' || r.job, 'status', 'fail', 'detail', 'the job is switched off');
      continue;
    end if;
    select s.status, s.start_time, s.return_message into last_run from cron.job_run_details s join cron.job j on j.jobid = s.jobid where j.jobname = r.job order by s.start_time desc limit 1;
    if not found then
      out := out || jsonb_build_object('key', 'job:' || r.job, 'label', 'Schedule ' || r.job, 'status', case when (r.job like 'watchdog%' or r.job like 'data-backup%' or r.job in ('booking-reminders-retry', 'booking-confirm-sweep', 'heal-jobs')) then 'ok' else 'warn' end, 'detail', 'no run yet');
    elsif last_run.start_time < now() - make_interval(hours => r.hrs) then
      out := out || jsonb_build_object('key', 'job:' || r.job, 'label', 'Schedule ' || r.job, 'status', 'fail', 'detail', 'last ran ' || to_char(last_run.start_time at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' IST, which is too long ago');
    elsif last_run.status <> 'succeeded' then
      out := out || jsonb_build_object('key', 'job:' || r.job, 'label', 'Schedule ' || r.job, 'status', 'fail', 'detail', 'last run failed: ' || left(coalesce(last_run.return_message, ''), 120));
    else
      out := out || jsonb_build_object('key', 'job:' || r.job, 'label', 'Schedule ' || r.job, 'status', 'ok', 'detail', 'ran ' || to_char(last_run.start_time at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' IST');
    end if;
  end loop;

  -- 2. confirmation mails to people who booked (sent by their browser right after booking)
  select count(*), count(*) filter (where confirm_mail_at is null), string_agg(booking_code::text, ', ') filter (where confirm_mail_at is null)
    into n, m, codes
  from public.bookings
  where status = 'confirmed' and form_path <> 'operator-entry' and email ~ e_re
    and created_at between now() - interval '24 hours' and now() - interval '15 minutes';
  out := out || jsonb_build_object('key', 'confirm', 'label', 'Booking confirmation mails (last 24 h)',
    'status', case when m = 0 then 'ok' when m = n and n >= 3 then 'fail' else 'warn' end,
    'detail', case when n = 0 then 'no new bookings' when m = 0 then n || ' of ' || n || ' sent'
      else m || ' of ' || n || ' not sent (' || left(codes, 100) || '); a person may have closed the page before the mail went' end);

  -- 3. reminder mails: tomorrow's sessions after 18:30 IST, otherwise today's
  d := case when ist::time >= time '18:30' then ist::date + 1 else ist::date end;
  select count(*), count(*) filter (where remind_mail_at is null) into n, m
  from public.bookings
  where session_date = d and status = 'confirmed' and email ~ e_re
    and created_at < (((d - 1)::timestamp + time '17:30') at time zone 'Asia/Kolkata');
  out := out || jsonb_build_object('key', 'remind', 'label', 'Reminder mails for ' || to_char(d, 'DD Mon'),
    'status', case when m = 0 then 'ok' else 'fail' end,
    'detail', case when n = 0 then 'no sessions' when m = 0 then n || ' of ' || n || ' sent' else m || ' of ' || n || ' not sent' end);

  -- 4. retention (backup + clean-up)
  select * into last_run from public.retention_log order by ran_at desc limit 1;
  if found and last_run.status in ('backup_failed', 'delete_failed') and last_run.ran_at > now() - interval '3 days' then
    out := out || jsonb_build_object('key', 'retention', 'label', 'Backup and clean-up', 'status', 'fail', 'detail', 'last run ' || last_run.status || ': ' || coalesce(left(last_run.note, 150), ''));
  else
    select count(*) into n from public.retention_candidates(60, 2) where kind = 'expired_form';
    select count(*) into m from public.retention_log where status = 'ok' and ran_at > now() - interval '54 hours';
    select count(*) into k from public.retention_log where status = 'ok' and ran_at > now() - interval '30 hours';
    out := out || jsonb_build_object('key', 'retention', 'label', 'Backup and clean-up',
      'status', case when n = 0 then 'ok' when k > 0 then 'ok' when m > 0 then 'warn' else 'fail' end,
      'detail', case when n = 0 then 'nothing is due; forms from ' || public.retention_cutoff() || ' onward are kept' else n || ' forms due; ' || case when k > 0 then 'a backup ran in the last 30 h' else 'no successful backup in the last 30 h' end end);
  end if;

  -- 5. holiday list sync
  select max(checked_at) into last_at from public.holiday_sync_log;
  select count(*), string_agg(year::text || ' ' || status, ', ') into n, codes from public.holiday_sync_log where year >= extract(year from ist)::int and status in ('failed', 'needs_review')
    and not exists (select 1 from public.holidays h where extract(year from h.holiday_date)::int = year); -- a year that was loaded by hand is fine
  out := out || jsonb_build_object('key', 'holidays', 'label', 'IISc holiday list sync',
    'status', case when last_at is null or last_at < now() - interval '40 hours' then 'fail' when n > 0 then 'warn' else 'ok' end,
    'detail', case when last_at is null then 'never ran' when last_at < now() - interval '40 hours' then 'last checked ' || to_char(last_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' IST'
      when n > 0 then 'needs attention: ' || codes else 'checked ' || to_char(last_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' IST' end);

  -- 5b. calendar readiness for the new year: from 15 Dec next year's holidays should be loaded; from 5 Jan this year's must be
  select count(*) into n from public.holidays where holiday_date >= make_date(extract(year from ist)::int + 1, 1, 1) and holiday_date < make_date(extract(year from ist)::int + 2, 1, 1);
  select count(*) into m from public.holidays where holiday_date >= make_date(extract(year from ist)::int, 1, 1) and holiday_date < make_date(extract(year from ist)::int + 1, 1, 1);
  out := out || jsonb_build_object('key', 'calendar', 'label', 'Holiday calendar for the new year',
    'status', case when extract(month from ist) = 1 and extract(day from ist) >= 5 and m < 8 then 'fail'
                   when extract(month from ist) = 12 and extract(day from ist) >= 28 and n < 8 then 'fail'
                   when extract(month from ist) = 12 and extract(day from ist) >= 15 and n < 8 then 'warn' else 'ok' end,
    'detail', case when extract(month from ist) = 12 and n < 8 then 'next year has ' || n || ' holidays loaded so far; the daily IISc check keeps looking; if the list is published but scanned, press Read IISc''s list in Operator Console > Holidays'
                   when extract(month from ist) = 1 and m < 8 then 'this year has only ' || m || ' holidays loaded; January bookings are not holiday-protected' else m || ' holidays this year, ' || n || ' next year' end);

  -- 5d. weekly data backup (bookings, PIs, holidays...)
  begin
    select * into last_run from public.data_backup_log order by ran_at desc limit 1;
    if not found then
      out := out || jsonb_build_object('key', 'databackup', 'label', 'Weekly data backup', 'status', 'warn', 'detail', 'no backup has run yet (the first is Sunday 02:00 IST, or press Run backup now in Operator Console > System)');
    elsif last_run.status = 'failed' and last_run.ran_at > now() - interval '3 days' then
      out := out || jsonb_build_object('key', 'databackup', 'label', 'Weekly data backup', 'status', 'fail', 'detail', 'last run failed: ' || coalesce(left(last_run.note, 150), ''));
    elsif last_run.ran_at < now() - interval '9 days' then
      out := out || jsonb_build_object('key', 'databackup', 'label', 'Weekly data backup', 'status', 'fail', 'detail', 'last backup was ' || to_char(last_run.ran_at at time zone 'Asia/Kolkata', 'DD Mon') || ', over 9 days ago');
    else
      out := out || jsonb_build_object('key', 'databackup', 'label', 'Weekly data backup', 'status', 'ok', 'detail', 'last backup ' || to_char(last_run.ran_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' IST, ' || coalesce((last_run.tables->>'bookings'), '?') || ' bookings');
    end if;
  exception when undefined_table then
    out := out || jsonb_build_object('key', 'databackup', 'label', 'Weekly data backup', 'status', 'warn', 'detail', 'not set up yet (run supabase/data_backup.sql)');
  end;

  -- 5h. the web calls the schedules made in the last 6 hours: an error answer (wrong secret, function not deployed) is a failure even though the job "succeeded"
  begin
    select count(*) filter (where status_code >= 400 or error_msg is not null),
           string_agg(distinct coalesce(status_code::text, 'no answer'), ', ') filter (where status_code >= 400 or error_msg is not null)
      into n, codes
    from net._http_response where created > now() - interval '6 hours';
    out := out || jsonb_build_object('key', 'httpcalls', 'label', 'Scheduled calls to the background services (6 h)',
      'status', case when n >= 3 then 'fail' when n > 0 then 'warn' else 'ok' end,
      'detail', case when n = 0 then 'all answered normally' else n || ' call(s) failed (' || codes || ')' end);
  exception when others then null;
  end;

  -- 5e. capacity: database and file storage against the free-plan limits (500 MB database, 1 GB files)
  select pg_database_size(current_database()) / 1048576 into n;
  out := out || jsonb_build_object('key', 'dbsize', 'label', 'Database size', 'status', case when n > 450 then 'fail' when n > 350 then 'warn' else 'ok' end,
    'detail', n || ' MB of 500 MB' || case when n > 350 then '; free space is running out (ask the admin about the paid plan, or remove old data)' else '' end);
  begin
    select coalesce(sum((metadata->>'size')::bigint), 0) / 1048576 into m from storage.objects where bucket_id = 'signed-forms';
    out := out || jsonb_build_object('key', 'storage', 'label', 'Uploaded forms storage', 'status', case when m > 900 then 'fail' when m > 700 then 'warn' else 'ok' end,
      'detail', m || ' MB of 1024 MB');
  exception when others then null;
  end;

  -- 5f. the console must stay reachable: at least two operator/admin accounts exist
  select count(*) into n from public.profiles where role in ('operator', 'admin');
  out := out || jsonb_build_object('key', 'operators', 'label', 'Operator accounts', 'status', case when n = 0 then 'fail' when n = 1 then 'warn' else 'ok' end,
    'detail', case when n >= 2 then n || ' accounts can sign in to the console' else 'only ' || n || ' account can sign in; add a second operator so the console is never locked out (see HANDOVER.md)' end);

  -- 5g. things the self-repair had to fix in the last day (informational)
  begin
    select count(*), string_agg(distinct kind, ', ') into n, codes from public.heal_log where ran_at > now() - interval '24 hours' and kind <> 'error';
    select count(*) into m from public.heal_log where ran_at > now() - interval '24 hours' and kind = 'error';
    out := out || jsonb_build_object('key', 'selfrepair', 'label', 'Self-repair (last 24 h)', 'status', case when m > 0 then 'warn' else 'ok' end,
      'detail', case when m > 0 then 'the repair run itself hit an error; see System > Self-repair log' when n > 0 then 'repaired automatically: ' || codes else 'nothing needed repair' end);
  exception when undefined_table then null;
  end;

  -- 6. operator broadcast mails that had failures
  select coalesce(sum(failed), 0) into n from public.mail_log where created_at > now() - interval '3 days';
  out := out || jsonb_build_object('key', 'broadcast', 'label', 'Operator broadcast mails (3 days)', 'status', case when n > 0 then 'warn' else 'ok' end, 'detail', case when n > 0 then n || ' recipients failed' else 'no failures' end);

  return out;
end;
$$;
revoke all on function public.watchdog_checks() from public, anon, authenticated;
grant execute on function public.watchdog_checks() to service_role;

-- 09:00 IST (03:30 UTC) and 19:00 IST (13:30 UTC): after the 03:00 clean-up and the 18:00 reminders.
do $$ begin
  if exists (select 1 from cron.job where jobname = 'watchdog-morning') then perform cron.unschedule('watchdog-morning'); end if;
  if exists (select 1 from cron.job where jobname = 'watchdog-evening') then perform cron.unschedule('watchdog-evening'); end if;
end $$;
select cron.schedule('watchdog-morning', '30 3 * * *', $job$
  select net.http_post(url := 'https://feyaopefxbyhglbkqsch.supabase.co/functions/v1/watchdog',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-watchdog-secret', (select value from public.app_config where key = 'watchdog_secret')),
    body := '{"action":"run"}'::jsonb, timeout_milliseconds := 60000);
$job$);
select cron.schedule('watchdog-evening', '30 13 * * *', $job$
  select net.http_post(url := 'https://feyaopefxbyhglbkqsch.supabase.co/functions/v1/watchdog',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-watchdog-secret', (select value from public.app_config where key = 'watchdog_secret')),
    body := '{"action":"run"}'::jsonb, timeout_milliseconds := 60000);
$job$);
