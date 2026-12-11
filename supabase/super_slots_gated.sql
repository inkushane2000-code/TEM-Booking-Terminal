-- Reserved (Super User) slots for today and the next two days are revealed ONLY to a
-- listed Super User, checked on the server. Everyone else's schedule feed no longer
-- contains this week's bookings at all (not even the reserved ones).
-- Run once in the Supabase SQL Editor (after hide_current_week.sql). Safe to re-run.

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
    and b.session_date >= t.today + (8 - extract(isodow from t.today)::int);
$$;
revoke all on function public.booked_slots() from public, anon;
grant execute on function public.booked_slots() to authenticated;

-- Which reserved slots are taken for today..+2 days. No names are returned.
create or replace function public.super_slots(p_name text, p_pi text)
returns table (id uuid, instrument_id text, session_date date, slot smallint)
language sql
stable
security definer
set search_path = public
as $$
  with t as (select (public.booking_clock() at time zone 'Asia/Kolkata')::date as today)
  select b.id, b.instrument_id, b.session_date, b.slot
  from public.bookings b, t
  where public.is_super_user(p_name, p_pi)
    and b.status = 'confirmed'
    and b.slot in (0, 6)
    and b.session_date between t.today and t.today + 2;
$$;
revoke all on function public.super_slots(text, text) from public, anon;
grant execute on function public.super_slots(text, text) to authenticated;
