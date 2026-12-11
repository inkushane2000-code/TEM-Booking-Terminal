-- Round 3 hardening. DRAFT: review, then run once in the Supabase SQL Editor
-- AFTER schema.sql. Safe to re-run. See ROUND3.md for the rollout order.
--
-- 1. Users can no longer promote themselves (profiles.role).
-- 2. Bookings: a client cannot choose pi_id; the signed form must really exist
--    in the user's own storage folder.
-- 3. New-PI spam is capped per session; PI names are length-limited.
-- 4. Signed-form bucket: size/type limits and a delete policy for own files.
-- 5. Sessions can no longer be cancelled after they start (server-side).
-- 6. Audit log is actually written (bookings and maintenance).

-- ---------------------------------------------------------------- 1. profiles
create or replace function public.my_role()
returns text
language sql
stable
security definer
set search_path = public
as $$ select role from public.profiles where id = auth.uid(); $$;

drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
  on public.profiles for update
  to authenticated
  using (id = auth.uid())
  with check (id = auth.uid() and role is not distinct from public.my_role());

-- ---------------------------------------------------------------- 2. bookings
-- Students never pick pi_id (the trigger resolves it from the typed name), and
-- form_path must be a file already uploaded under their own user-id folder.
-- Operator entries go through the admin-booking function (service role).
drop policy if exists "Users can create their own bookings" on public.bookings;
create policy "Users can create their own bookings"
  on public.bookings for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and status = 'confirmed'
    and slot <> 0
    and pi_id is null
    and form_path like auth.uid()::text || '/%'
    and exists (
      select 1 from storage.objects o
      where o.bucket_id = 'signed-forms' and o.name = bookings.form_path
    )
  );

-- ------------------------------------------------------------ 3. PI spam caps
alter table public.pis add column if not exists created_by uuid;

create or replace function public.assign_pi_and_enforce_limits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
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

  if new.status = 'confirmed' and not v_exempt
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
$$;

-- --------------------------------------------------------- 4. signed-form bucket
update storage.buckets
set file_size_limit = 10485760,  -- 10 MB
    allowed_mime_types = array[
      'application/pdf', 'image/jpeg', 'image/png', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ]
where id = 'signed-forms';

-- Lets the page remove an upload when the booking insert fails.
drop policy if exists "Users delete their own signed forms" on storage.objects;
create policy "Users delete their own signed forms"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'signed-forms'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not exists (select 1 from public.bookings b where b.form_path = objects.name)
  );

-- ------------------------------------------------------- 5. no late cancellation
create or replace function public.prevent_late_cancellation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_start timestamptz;
begin
  if old.status = 'confirmed' and new.status = 'cancelled'
     and not (coalesce(auth.role(), '') = 'service_role' or public.is_operator()) then
    v_start := (new.session_date::timestamp
      + (array['09:30','10:30','11:30','14:00','15:00','16:00'])[new.slot + 1]::time)
      at time zone 'Asia/Kolkata';
    if v_start <= now() then
      raise exception 'LATE_CANCEL: This session has already started. Please contact the facility.'
        using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_no_late_cancel on public.bookings;
create trigger bookings_no_late_cancel
  before update of status on public.bookings
  for each row execute function public.prevent_late_cancellation();

-- ---------------------------------------------------------------- 6. audit log
create or replace function public.audit_booking_changes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.booking_audit_logs (booking_id, actor_id, action, details)
    values (new.id, auth.uid(), 'created',
      jsonb_build_object('instrument', new.instrument_id, 'date', new.session_date, 'slot', new.slot,
                         'code', new.booking_code, 'role', coalesce(auth.role(), 'unknown')));
  elsif old.status is distinct from new.status and new.status = 'cancelled' then
    insert into public.booking_audit_logs (booking_id, actor_id, action, details)
    values (new.id, auth.uid(), 'cancelled',
      jsonb_build_object('instrument', new.instrument_id, 'date', new.session_date, 'slot', new.slot,
                         'code', new.booking_code, 'role', coalesce(auth.role(), 'unknown')));
  end if;
  return null;
end;
$$;

drop trigger if exists bookings_audit on public.bookings;
create trigger bookings_audit
  after insert or update of status on public.bookings
  for each row execute function public.audit_booking_changes();

create or replace function public.audit_maintenance_changes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare r public.maintenance_slots;
begin
  r := case when tg_op = 'DELETE' then old else new end;
  insert into public.booking_audit_logs (actor_id, action, details)
  values (auth.uid(),
          case when tg_op = 'DELETE' then 'maintenance_removed' else 'maintenance_added' end,
          jsonb_build_object('instrument', r.instrument_id, 'date', r.session_date, 'slot', r.slot,
                             'role', coalesce(auth.role(), 'unknown')));
  return null;
end;
$$;

drop trigger if exists maintenance_audit on public.maintenance_slots;
create trigger maintenance_audit
  after insert or delete on public.maintenance_slots
  for each row execute function public.audit_maintenance_changes();
