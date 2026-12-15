-- Monthly retention: a month's user forms stay downloadable until the 15th of the month after next, then they are
-- emailed to the admin as a backup and deleted from storage.
--   December forms -> backed up and removed on 15 February; January forms -> 15 March; and so on.
-- Run once in the Supabase SQL Editor (after retention.sql). The nightly schedule is unchanged; it simply finds nothing
-- until the 15th. Redeploy the retention function too (supabase/RETENTION.md).
-- Rule: on or after the 15th, every form whose bookings are all before the 1st of LAST month is due;
--       before the 15th, everything before the 1st of the month before last.
create or replace function public.retention_cutoff()
returns date
language sql
stable
as $$
  select (date_trunc('month', (now() at time zone 'Asia/Kolkata')::date)
          - make_interval(months => case when extract(day from (now() at time zone 'Asia/Kolkata')::date) >= 15 then 1 else 2 end))::date;
$$;
grant execute on function public.retention_cutoff() to service_role;

-- Same signature as before (p_days is now ignored) so nothing else has to change.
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
  having max(b.session_date) < public.retention_cutoff()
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
