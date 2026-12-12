-- Mails to the people who book: confirmation, cancellation, and a reminder the evening before.
-- Run once in the Supabase SQL editor, then deploy the booking-mail function.
alter table public.bookings
  add column if not exists confirm_mail_at timestamptz,
  add column if not exists cancel_mail_at timestamptz,
  add column if not exists remind_mail_at timestamptz;

-- Bookings that already exist should not get a "confirmed" mail or a cancellation mail now.
update public.bookings set confirm_mail_at = now() where confirm_mail_at is null;
update public.bookings set cancel_mail_at = now() where cancel_mail_at is null and status = 'cancelled';

insert into public.app_config (key, value)
values ('mail_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

-- 12:30 UTC = 6:00 PM IST: remind everyone who has a session tomorrow.
do $$ begin
  if exists (select 1 from cron.job where jobname = 'booking-reminders') then perform cron.unschedule('booking-reminders'); end if;
end $$;
select cron.schedule(
  'booking-reminders',
  '30 12 * * *',
  $job$
  select net.http_post(
    url := 'https://feyaopefxbyhglbkqsch.supabase.co/functions/v1/booking-mail',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-mail-secret', (select value from public.app_config where key = 'mail_secret')
    ),
    body := '{"action":"remind"}'::jsonb,
    timeout_milliseconds := 120000
  );
  $job$
);
