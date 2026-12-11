-- New time slot: 12:30 PM - 1:30 PM on every day, reserved for Super Users.
-- It is stored as slot 6 so existing bookings (slots 0-5) keep their numbers;
-- the website shows it in time order between 11:30 AM and 2:00 PM.
-- Run once in the Supabase SQL Editor. Safe to run again.

-- 1. Allow slot 6 in the tables.
do $$
declare r record;
begin
  -- Drop whichever CHECK constraints currently restrict the slot column (names can differ).
  for r in
    select c.conrelid::regclass as tbl, c.conname
    from pg_constraint c
    where c.contype = 'c'
      and c.conrelid in ('public.bookings'::regclass, 'public.maintenance_slots'::regclass)
      and (pg_get_constraintdef(c.oid) ilike '%(slot >= 0)%' or pg_get_constraintdef(c.oid) ilike '%slot%between%')
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end $$;
alter table public.bookings add constraint bookings_slot_check check (slot between 0 and 6);
alter table public.maintenance_slots add constraint maintenance_slots_slot_check check (slot between 0 and 6);

-- 2. Students can never insert into the two reserved slots (0 = 9:30 AM, 6 = 12:30 PM).
--    Operators book for Super Users through the Operator Console.
drop policy if exists "Users can create their own bookings" on public.bookings;
create policy "Users can create their own bookings"
  on public.bookings for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and status = 'confirmed'
    and slot not in (0, 6)
    and pi_id is null
    and form_path like auth.uid()::text || '/%'
    and exists (
      select 1 from storage.objects o
      where o.bucket_id = 'signed-forms' and o.name = bookings.form_path
    )
  );

-- 3. Same rule inside the booking-rules trigger (second line of defence).
create or replace function public.enforce_booking_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamp := public.booking_clock() at time zone 'Asia/Kolkata';
  v_open timestamp;
  v_monday date;
  v_dow int := extract(isodow from new.session_date);
begin
  if nullif(trim(coalesce(new.institution, '')), '') is not null or new.email ~* '(@|\.)iisc\.ac\.in\s*$' then
    new.user_category := case
      when new.email ~* '(@|\.)iisc\.ac\.in\s*$' or public.is_iisc_institution(new.institution) then 'iisc'
      else 'external' end;
  end if;
  if new.status <> 'confirmed'
     or coalesce(auth.role(), '') = 'service_role' or public.is_operator() then
    return new;
  end if;
  -- An existing booking that is not being moved is left alone.
  if tg_op = 'UPDATE' and old.status = 'confirmed'
     and new.session_date = old.session_date and new.slot = old.slot
     and new.user_category is not distinct from old.user_category then
    return new;
  end if;

  -- Most recent Friday 12:00 IST at or before now; the window closes Sunday 11:00.
  v_open := date_trunc('day', v_now)
            - make_interval(days => (extract(isodow from v_now)::int + 2) % 7)
            + interval '12 hours';
  if v_open > v_now then v_open := v_open - interval '7 days'; end if;
  v_monday := (v_open + interval '3 days')::date;
  if v_now > v_open + interval '1 day 23 hours' then
    raise exception 'BOOKING_WINDOW: Booking is closed. The window opens on Friday at 12:00 noon and closes on Sunday at 11:00 AM.'
      using errcode = '23514';
  end if;
  if new.session_date < v_monday or new.session_date > v_monday + 4 then
    raise exception 'BOOKING_WINDOW: Only % – % can be booked in this window.',
      to_char(v_monday, 'FMDD Mon'), to_char(v_monday + 4, 'FMDD Mon') using errcode = '23514';
  end if;

  if new.slot in (0, 6) then
    raise exception 'SUPER_USER_SLOT: 9:30–10:30 AM and 12:30–1:30 PM are reserved for Super Users.' using errcode = '23514';
  end if;
  if new.slot = 5 and v_dow in (3, 5) then
    raise exception 'ADMIN_BREAK: 4:00–5:00 PM on % is the administrative break.',
      to_char(new.session_date, 'FMDay') using errcode = '23514';
  end if;
  if nullif(trim(coalesce(new.institution, '')), '') is null then
    raise exception 'INSTITUTION_REQUIRED: Enter your institution.' using errcode = '23514';
  end if;
  if new.slot = 5 and v_dow in (1, 2) and new.user_category <> 'external' then
    raise exception 'EXTERNAL_ONLY: 4:00–5:00 PM on Monday and Tuesday is reserved for external (non-IISc) users.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
