-- Hide this week's (and past) bookings from students.
-- The public schedule (booked_slots) now returns only:
--   * the upcoming bookable week and anything later (the next Monday onwards), and
--   * Super User slots (9:30 AM / 12:30 PM) for today and the next two days, so
--     a Super User can see whether tomorrow's reserved slot is free.
-- Students still see their own bookings (that reads the bookings table, not this).
-- Operators are unaffected (they read bookings directly through the admin function).
-- Run once in the Supabase SQL Editor. Safe to re-run.

create or replace function public.booked_slots()
returns table (id uuid, instrument_id text, session_date date, slot smallint, user_name text)
language sql
stable
security definer
set search_path = public
as $$
  with t as (select (public.booking_clock() at time zone 'Asia/Kolkata')::date as today)
  select b.id, b.instrument_id, b.session_date, b.slot, b.user_name
  from public.bookings b, t
  where b.status = 'confirmed'
    and (
      b.session_date >= t.today + (8 - extract(isodow from t.today)::int)
      or (b.slot in (0, 6) and b.session_date between t.today and t.today + 2)
    );
$$;
revoke all on function public.booked_slots() from public, anon;
grant execute on function public.booked_slots() to authenticated;
