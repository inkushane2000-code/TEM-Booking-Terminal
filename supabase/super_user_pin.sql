-- Super User PIN: a shared PIN (set by an operator in the console) is now required
-- together with the listed name and PI. The PIN is stored only as a bcrypt hash.
-- Run once in the Supabase SQL Editor (after super_slots_gated.sql). Safe to re-run.
-- After running it, open Operator Console > Super Users, enter the PIN, press "Set PIN".
-- Until a PIN is set, nobody can book Super User slots.

create table if not exists public.super_user_pin (
  id int primary key default 1 check (id = 1),
  pin_hash text,
  updated_at timestamptz not null default now()
);
alter table public.super_user_pin enable row level security;  -- no policies: only the functions below can touch it

alter table public.bookings add column if not exists super_pin text;  -- carried to the trigger, then cleared; never stored

create or replace function public.set_super_user_pin(p_pin text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.is_operator() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,8}$' then raise exception 'PIN must be 4 to 8 digits.' using errcode = '22023'; end if;
  insert into public.super_user_pin (id, pin_hash, updated_at) values (1, crypt(p_pin, gen_salt('bf')), now())
  on conflict (id) do update set pin_hash = excluded.pin_hash, updated_at = now();
end;
$$;
revoke all on function public.set_super_user_pin(text) from public, anon;
grant execute on function public.set_super_user_pin(text) to authenticated;

create or replace function public.super_user_pin_status()
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select case when public.is_operator() then (select updated_at from public.super_user_pin where pin_hash is not null) end;
$$;
revoke all on function public.super_user_pin_status() from public, anon;
grant execute on function public.super_user_pin_status() to authenticated;

-- Replace the 2-argument checks with ones that also need the PIN.
drop function if exists public.super_slots(text, text);
drop function if exists public.is_super_user(text, text);

create or replace function public.is_super_user(p_name text, p_pi text, p_pin text)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select coalesce(p_pin, '') <> ''
    and exists (select 1 from public.super_user_pin k where k.pin_hash is not null and k.pin_hash = crypt(p_pin, k.pin_hash))
    and exists (
      select 1 from public.super_users su
      where su.active
        and public.name_matches(su.name, p_name)
        and (
          exists (
            select 1 from public.resolve_pi(su.pi_initials) a
            join public.resolve_pi(p_pi) b on b.id = a.id
          )
          or public.pi_key(p_pi) = lower(trim(su.pi_initials))
          or exists (
            select 1 from public.resolve_pi(p_pi) r
            where position(lower(trim(su.pi_initials)) in public.pi_initials_of(r.name)) > 0
          )
        )
    );
$$;
revoke all on function public.is_super_user(text, text, text) from public, anon;
grant execute on function public.is_super_user(text, text, text) to authenticated;

create or replace function public.super_slots(p_name text, p_pi text, p_pin text)
returns table (id uuid, instrument_id text, session_date date, slot smallint)
language sql
stable
security definer
set search_path = public
as $$
  with t as (select (public.booking_clock() at time zone 'Asia/Kolkata')::date as today)
  select b.id, b.instrument_id, b.session_date, b.slot
  from public.bookings b, t
  where public.is_super_user(p_name, p_pi, p_pin)
    and b.status = 'confirmed'
    and b.slot in (0, 6)
    and b.session_date between t.today and t.today + 2;
$$;
revoke all on function public.super_slots(text, text, text) from public, anon;
grant execute on function public.super_slots(text, text, text) to authenticated;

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
  v_start timestamp;
  v_pin text := new.super_pin;
begin
  new.super_pin := null; -- never stored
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

  -- Super User slots: listed people only, from 24 hours before the session.
  if new.slot in (0, 6) then
    if not public.is_super_user(new.user_name, new.pi_name, v_pin) then
      raise exception 'SUPER_USER_SLOT: 9:30–10:30 AM and 12:30–1:30 PM are reserved for Super Users. Check your name, PI and Super User PIN.'
        using errcode = '23514';
    end if;
    v_start := new.session_date + case new.slot when 0 then time '09:30' else time '12:30' end;
    if v_now < v_start - interval '24 hours' then
      raise exception 'SUPER_USER_WINDOW: Super User slots open 24 hours before the session (%).',
        to_char(v_start - interval '24 hours', 'FMDy FMDD Mon, FMHH12:MI AM') using errcode = '23514';
    end if;
    if v_now >= v_start then
      raise exception 'SUPER_USER_WINDOW: This session has already started.' using errcode = '23514';
    end if;
    if nullif(trim(coalesce(new.institution, '')), '') is null then
      raise exception 'INSTITUTION_REQUIRED: Enter your institution.' using errcode = '23514';
    end if;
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
