-- Housekeeping: fill the booking audit log with history that predates the audit trigger.
-- Run once in the Supabase SQL Editor. Safe to re-run (it only adds rows that are missing).
-- Entries added here are marked "backfilled": true, and use the booking's own times.

-- 1. A 'created' entry for every booking that has none.
insert into public.booking_audit_logs (booking_id, actor_id, action, details, created_at)
select b.id, b.user_id, 'created',
       jsonb_build_object('instrument', b.instrument_id, 'date', b.session_date, 'slot', b.slot,
                          'code', b.booking_code, 'role', 'unknown', 'backfilled', true),
       b.created_at
from public.bookings b
where not exists (select 1 from public.booking_audit_logs l where l.booking_id = b.id and l.action = 'created');

-- 2. A 'cancelled' entry for every cancelled booking that has none (time = when it was cancelled, if known).
insert into public.booking_audit_logs (booking_id, actor_id, action, details, created_at)
select b.id, b.user_id, 'cancelled',
       jsonb_build_object('instrument', b.instrument_id, 'date', b.session_date, 'slot', b.slot,
                          'code', b.booking_code, 'role', 'unknown', 'backfilled', true),
       coalesce(b.cancelled_at, b.created_at)
from public.bookings b
where b.status = 'cancelled'
  and not exists (select 1 from public.booking_audit_logs l where l.booking_id = b.id and l.action = 'cancelled');

-- Check (run separately):
-- select action, count(*) from public.booking_audit_logs group by 1;

-- ---------------------------------------------------------------------------------------------
-- Read-only checks to run separately (the editor shows only the last result of a run).
-- ---------------------------------------------------------------------------------------------
-- A. Uploaded forms that no booking uses and are older than a day (candidates for clean-up):
-- select count(*) as files, pg_size_pretty(sum((o.metadata->>'size')::bigint)) as size
-- from storage.objects o
-- where o.bucket_id = 'signed-forms' and o.created_at < now() - interval '1 day'
--   and not exists (select 1 from public.bookings b where b.form_path = o.name);
--
-- B. Bookings whose form file is missing (the facility should contact these users):
-- select b.booking_code, b.session_date, b.slot, b.user_name, b.status
-- from public.bookings b
-- where b.form_path <> 'operator-entry'
--   and not exists (select 1 from storage.objects o where o.bucket_id = 'signed-forms' and o.name = b.form_path);
--
-- Deleting the files in (A) is not done from SQL: removing rows from storage.objects leaves the stored
-- files behind. Ask Claude to remove them with the Supabase CLI, which deletes the real files.
