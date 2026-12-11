-- Super Users: named people (with their PI's initials) who may book the reserved
-- slots, 9:30-10:30 AM (slot 0) and 12:30-1:30 PM (slot 6), starting 24 hours
-- before the session. Those slots are outside the weekly Friday-Sunday cycle
-- and do not count toward a PI's daily/weekly limits.
-- Run once in the Supabase SQL Editor (after slot_1230.sql). Safe to re-run.

-- 1. The list --------------------------------------------------------------
create table if not exists public.super_users (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 2 and 80),
  pi_initials text not null check (length(trim(pi_initials)) between 1 and 12),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists super_users_name_pi
  on public.super_users (lower(trim(name)), lower(trim(pi_initials)));

alter table public.super_users enable row level security;
drop policy if exists "Operators manage super users" on public.super_users;
create policy "Operators manage super users"
  on public.super_users for all
  to authenticated
  using (public.is_operator())
  with check (public.is_operator());

insert into public.super_users (name, pi_initials)
select v.name, v.pi from (values
  ('Subajth', 'SD'),
  ('Murtaj', 'VMP'),
  ('Freya', 'SP'),
  ('Aparajitha', 'DN'),
  ('Sahil', 'TH'),
  ('Jeet', 'GS')
) as v(name, pi)
where not exists (
  select 1 from public.super_users s
  where lower(trim(s.name)) = lower(v.name) and lower(trim(s.pi_initials)) = lower(v.pi)
);

-- 2. Matching: does this booker (name + PI) appear on the list? -------------
-- Name: every word of the listed name appears in the typed name.
-- PI: the typed PI is the listed initials ("SD", "SD lab"), or resolves to a
-- PI whose name initials contain them (Vidya Mangala Prasad = VMP).
create or replace function public.pi_initials_of(p_name text)
returns text
language sql
immutable
as $$
  select coalesce(string_agg(left(tok, 1), '' order by ord), '')
  from unnest(public.pi_tokens(p_name)) with ordinality as t(tok, ord);
$$;

create or replace function public.is_super_user(p_name text, p_pi text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.super_users su
    where su.active
      and public.pi_name_matches(public.pi_tokens(su.name), public.pi_tokens(p_name))
      and (
        public.pi_key(p_pi) = lower(trim(su.pi_initials))
        or exists (
          select 1 from public.resolve_pi(p_pi) r
          where position(lower(trim(su.pi_initials)) in public.pi_initials_of(r.name)) > 0
        )
      )
  );
$$;
revoke all on function public.is_super_user(text, text) from public, anon;
grant execute on function public.is_super_user(text, text) to authenticated;

-- 3. Students may now insert slots 0 and 6; the trigger decides who. --------
drop policy if exists "Users can create their own bookings" on public.bookings;
create policy "Users can create their own bookings"
  on public.bookings for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and status = 'confirmed'
    and pi_id is null
    and form_path like auth.uid()::text || '/%'
    and exists (
      select 1 from storage.objects o
      where o.bucket_id = 'signed-forms' and o.name = bookings.form_path
    )
  );

-- 4. Booking rules: Super User slots open 24 h before the session. ----------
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

  -- Super User slots: listed people only, from 24 hours before the session.
  if new.slot in (0, 6) then
    if not public.is_super_user(new.user_name, new.pi_name) then
      raise exception 'SUPER_USER_SLOT: 9:30–10:30 AM and 12:30–1:30 PM are reserved for Super Users.'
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

-- 5. PI limits ignore Super User slots. ------------------------------------
CREATE OR REPLACE FUNCTION public.assign_pi_and_enforce_limits()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_pi uuid;
  v_matches int;
  v_week date;
  v_day_used int;
  v_week_used int;
  v_new_recent int;
  v_exempt boolean := coalesce(auth.role(), '') = 'service_role' or public.is_operator();
begin
  -- Resolve the PI when none is given, or when the typed name changed.
  if new.pi_id is null
     or (tg_op = 'UPDATE' and new.pi_name is distinct from old.pi_name and new.pi_id is not distinct from old.pi_id) then
    select count(*), min(r.id::text)::uuid into v_matches, v_pi from public.resolve_pi(new.pi_name) r;
    if v_matches > 1 then
      raise exception 'PI_AMBIGUOUS: "%" matches more than one PI. Please choose your PI from the list.', new.pi_name
        using errcode = '23514';
    elsif v_matches = 0 then
      if public.pi_key(new.pi_name) = '' then
        raise exception 'PI_REQUIRED: Please enter your PI''s name.' using errcode = '23514';
      end if;
      if not v_exempt then
        if length(trim(new.pi_name)) > 80 then
          raise exception 'PI_NAME_LONG: PI names are limited to 80 characters.' using errcode = '23514';
        end if;
        -- A session may introduce at most 2 unknown PIs per week.
        select count(*) into v_new_recent from public.pis
          where status = 'new' and created_by = auth.uid() and created_at > now() - interval '7 days';
        if v_new_recent >= 2 then
          raise exception 'PI_NEW_LIMIT: Please pick your PI from the list. If your PI is missing, contact the facility.'
            using errcode = '23514';
        end if;
      end if;
      insert into public.pis (name, status, created_by)
      values (regexp_replace(trim(new.pi_name), '\s+', ' ', 'g'), 'new', auth.uid())
      returning id into v_pi;
    end if;
    new.pi_id := v_pi;
  end if;

  -- Store the directory spelling so every booking for a PI reads the same.
  select p.name into new.pi_name from public.pis p where p.id = new.pi_id;
  if new.pi_name is null then
    raise exception 'PI_UNKNOWN: The selected PI no longer exists.' using errcode = '23514';
  end if;

  -- Super User slots (9:30 AM and 12:30 PM) sit outside the weekly cycle and do not count toward PI limits.
  if new.status = 'confirmed' and not v_exempt and new.slot not in (0, 6)
     and (tg_op = 'INSERT'
          or old.status is distinct from new.status
          or old.session_date is distinct from new.session_date
          or old.pi_id is distinct from new.pi_id) then
    v_week := date_trunc('week', new.session_date)::date;
    -- Serialise concurrent bookings for the same PI and week.
    perform pg_advisory_xact_lock(hashtextextended('pi:' || new.pi_id::text || ':' || v_week::text, 0));
    select count(*) filter (where b.session_date = new.session_date), count(*)
      into v_day_used, v_week_used
      from public.bookings b
      where b.pi_id = new.pi_id and b.status = 'confirmed'
        and b.session_date between v_week and v_week + 6
        and b.slot not in (0, 6)
        and b.id <> new.id;
    if v_day_used >= 3 then
      raise exception 'PI_DAY_LIMIT: % already has 3 slots on %, the daily maximum per PI.',
        new.pi_name, to_char(new.session_date, 'FMDay DD Mon') using errcode = '23514';
    end if;
    if v_week_used >= 5 then
      raise exception 'PI_WEEK_LIMIT: % already has 5 slots this week, the weekly maximum per PI.',
        new.pi_name using errcode = '23514';
    end if;
  end if;
  return new;
end;
$function$;

create or replace function public.pi_usage(p_pi uuid, p_from date, p_to date)
returns table (session_date date, used int)
language sql
stable
security definer
set search_path = public
as $$
  select b.session_date, count(*)::int
  from public.bookings b
  where b.pi_id = p_pi and b.status = 'confirmed' and b.session_date between p_from and p_to
    and b.slot not in (0, 6)
  group by b.session_date;
$$;
