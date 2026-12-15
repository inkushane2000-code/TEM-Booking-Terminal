-- Tighten database permissions (least privilege).
-- Until now the public (signed-out) and signed-in roles held every privilege on every table, with
-- row-level security as the only barrier. This removes them and grants back only what the site uses.
-- Row-level security stays on and unchanged. Run once in the Supabase SQL Editor. Safe to re-run.
-- To undo: run supabase/db_permissions_rollback.sql.
--
-- What the site needs (from the code and the policies):
--   signed-out visitors : read live announcements
--   signed-in users     : read bookings (own), holidays, instruments, maintenance slots, PIs, own profile;
--                         create bookings; cancel their own booking (only status + cancelled_at can change)
--   operators (signed in): read audit and mail logs; manage the mailing list and Super Users directly.
--                         Everything else operators do goes through the Edge Functions (service role).
--   Never reachable from the browser: app_config, super_user_pin, super_pin_attempts, super_pin_ok,
--                         pi_aliases, polls tables (RPCs only), holiday_dismissals, holiday_sync_log.

begin;

revoke all on all tables in schema public from anon, authenticated;

grant select on public.announcements to anon, authenticated;

grant select on
  public.bookings, public.holidays, public.instruments, public.maintenance_slots, public.pis,
  public.profiles, public.booking_audit_logs, public.mail_log
  to authenticated;

grant insert on public.bookings to authenticated;
grant update (status, cancelled_at) on public.bookings to authenticated;

grant select, insert, update, delete on public.mail_recipients, public.super_users to authenticated;

-- Polls are used through functions only; signed-out visitors have no reason to call them.
revoke execute on function public.cast_vote from anon;
revoke execute on function public.poll_view from anon;
revoke execute on function public.active_polls from anon;

-- Tables created from now on start with no browser access; grant what each new table needs explicitly.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;

-- Log tables created by later setup files: operators read them in the console (RLS limits rows to operators).
do $$
declare t text;
begin
  foreach t in array array['retention_log','watchdog_log','data_backup_log','heal_log'] loop
    if to_regclass('public.' || t) is not null then
      execute format('grant select on public.%I to authenticated', t);
    end if;
  end loop;
end $$;

commit;

-- Check (run separately; should list only the grants above):
-- select table_name, grantee, string_agg(privilege_type, ', ' order by privilege_type)
-- from information_schema.role_table_grants
-- where table_schema = 'public' and grantee in ('anon', 'authenticated') group by 1, 2 order by 1, 2;
