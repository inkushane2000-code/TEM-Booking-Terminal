-- FIX: student bookings were rejected by row-level security ("new row violates
-- row-level security policy for table bookings"). The insert policy required
-- pi_id IS NULL, but the PI-assignment trigger fills pi_id in BEFORE the policy
-- is checked, so every student insert failed. Instead, the trigger now ignores
-- any pi_id a student sends (so it can't be spoofed) and the policy drops that clause.
-- Run once in the Supabase SQL Editor. Safe to re-run.

drop policy if exists "Users can create their own bookings" on public.bookings;
create policy "Users can create their own bookings"
  on public.bookings for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and status = 'confirmed'
    and form_path like auth.uid()::text || '/%'
    and exists (
      select 1 from storage.objects o
      where o.bucket_id = 'signed-forms' and o.name = bookings.form_path
    )
  );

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
  -- Students never choose pi_id: always resolve it from the typed name (operators/service role may set it).
  if tg_op = 'INSERT' and not v_exempt then new.pi_id := null; end if;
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
