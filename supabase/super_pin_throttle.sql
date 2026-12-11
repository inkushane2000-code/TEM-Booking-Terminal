-- Super User PIN: limit wrong guesses.
-- After 6 wrong PINs for a listed Super User (counted within 15 minutes of each other),
-- PIN checks for that person are refused for 30 minutes. A correct PIN resets the count.
-- Bookings no longer receive the PIN: they need a successful (rate-limited) check in the last 60 minutes.
-- Run once in the Supabase SQL Editor (after super_user_pin.sql). Safe to re-run.

create table if not exists public.super_pin_attempts (
  su_id uuid primary key references public.super_users(id) on delete cascade,
  fails int not null default 0,
  last_fail_at timestamptz,
  locked_until timestamptz
);
create table if not exists public.super_pin_ok (
  uid uuid not null,
  su_id uuid not null references public.super_users(id) on delete cascade,
  expires_at timestamptz not null,
  primary key (uid, su_id)
);
alter table public.super_pin_attempts enable row level security;  -- no policies: functions only
alter table public.super_pin_ok enable row level security;

-- Which listed Super User (if any) this name + PI belongs to. Internal only.
create or replace function public.super_user_match(p_name text, p_pi text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select su.id from public.super_users su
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
  order by su.id
  limit 1;
$$;
revoke all on function public.super_user_match(text, text) from public, anon, authenticated;

create or replace function public.is_super_user(p_name text, p_pi text, p_pin text)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_hash text;
  v_fails int;
  v_last timestamptz;
  v_locked timestamptz;
begin
  if coalesce(p_pin, '') = '' or auth.uid() is null then return false; end if;
  v_id := public.super_user_match(p_name, p_pi);
  if v_id is null then return false; end if;

  insert into public.super_pin_attempts (su_id) values (v_id) on conflict (su_id) do nothing;
  select fails, last_fail_at, locked_until into v_fails, v_last, v_locked
    from public.super_pin_attempts where su_id = v_id for update;
  if v_locked is not null and v_locked > now() then return false; end if;
  if v_last is null or v_last < now() - interval '15 minutes' then v_fails := 0; end if;

  select pin_hash into v_hash from public.super_user_pin where id = 1;
  if v_hash is not null and v_hash = crypt(p_pin, v_hash) then
    update public.super_pin_attempts set fails = 0, last_fail_at = null, locked_until = null where su_id = v_id;
    insert into public.super_pin_ok (uid, su_id, expires_at) values (auth.uid(), v_id, now() + interval '60 minutes')
      on conflict (uid, su_id) do update set expires_at = excluded.expires_at;
    return true;
  end if;

  v_fails := v_fails + 1;
  if v_fails >= 6 then
    update public.super_pin_attempts set fails = 0, last_fail_at = now(), locked_until = now() + interval '30 minutes' where su_id = v_id;
  else
    update public.super_pin_attempts set fails = v_fails, last_fail_at = now() where su_id = v_id;
  end if;
  return false;
end;
$$;
revoke all on function public.is_super_user(text, text, text) from public, anon;
grant execute on function public.is_super_user(text, text, text) to authenticated;

-- Minutes left on a lock for this name + PI (0 when not locked).
create or replace function public.super_pin_locked(p_name text, p_pi text)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select greatest(0, ceil(extract(epoch from (a.locked_until - now())) / 60))::int
    from public.super_pin_attempts a
    where a.su_id = public.super_user_match(p_name, p_pi) and a.locked_until > now()
  ), 0);
$$;
revoke all on function public.super_pin_locked(text, text) from public, anon;
grant execute on function public.super_pin_locked(text, text) to authenticated;

-- Reads must now be volatile because is_super_user writes the attempt counter.
create or replace function public.super_slots(p_name text, p_pi text, p_pin text)
returns table (id uuid, instrument_id text, session_date date, slot smallint)
language plpgsql
volatile
security definer
set search_path = public
as $$
declare v_today date := (public.booking_clock() at time zone 'Asia/Kolkata')::date;
begin
  if not public.is_super_user(p_name, p_pi, p_pin) then return; end if;  -- checked once, not per row
  return query
    select b.id, b.instrument_id, b.session_date, b.slot
    from public.bookings b
    where b.status = 'confirmed' and b.slot in (0, 6)
      and b.session_date between v_today and v_today + 2;
end;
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
    -- The PIN itself is only ever checked by is_super_user() (rate limited); a booking needs a recent successful check.
    if not exists (
      select 1 from public.super_pin_ok k
      where k.uid = auth.uid() and k.expires_at > now()
        and k.su_id = public.super_user_match(new.user_name, new.pi_name)
    ) then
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
