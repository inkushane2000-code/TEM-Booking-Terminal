-- Polls: operators ask a question, users vote, the option with the most votes wins.
-- Run once in the Supabase SQL Editor. Safe to re-run.
-- One vote per email address per poll. Raw votes (names, emails) are private: only the
-- admin-booking function (operators) can read them. The public page uses the three
-- functions at the bottom, which only ever return counts.

create table if not exists public.polls (
  id uuid primary key default gen_random_uuid(),
  question text not null check (char_length(btrim(question)) between 3 and 200),
  description text check (description is null or char_length(description) <= 500),
  status text not null default 'open' check (status in ('open', 'closed')),
  users_only boolean not null default false,   -- only people who already have a booking may vote
  closes_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null
);

create table if not exists public.poll_options (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.polls(id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 120),
  position smallint not null default 0,
  unique (id, poll_id)
);

create table if not exists public.poll_votes (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.polls(id) on delete cascade,
  option_id uuid not null,
  voter_name text not null check (char_length(btrim(voter_name)) between 1 and 100),
  voter_email text not null check (char_length(voter_email) <= 254),   -- stored lower-case
  created_at timestamptz not null default now(),
  unique (poll_id, voter_email),
  foreign key (option_id, poll_id) references public.poll_options (id, poll_id) on delete cascade
);

-- No policies on purpose: nobody reads or writes these tables directly except the
-- service role (admin-booking) and the security-definer functions below.
alter table public.polls enable row level security;
alter table public.poll_options enable row level security;
alter table public.poll_votes enable row level security;

-- Open polls for the booking page (counts are never included here).
create or replace function public.active_polls()
returns table (id uuid, question text, description text, users_only boolean, closes_at timestamptz, options jsonb)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.question, p.description, p.users_only, p.closes_at,
    (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'label', o.label) order by o.position, o.label), '[]'::jsonb)
       from public.poll_options o where o.poll_id = p.id)
  from public.polls p
  where p.status = 'open' and (p.closes_at is null or p.closes_at > now())
  order by p.created_at desc
  limit 3;
$$;

-- What this visitor may see for one poll. Results are shown once they have voted, or when the poll is closed.
create or replace function public.poll_view(p_poll uuid, p_email text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_poll public.polls;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_my uuid;
  v_closed boolean;
  v_results jsonb;
begin
  select * into v_poll from public.polls where id = p_poll;
  if not found then return null; end if;
  if v_email <> '' then
    select option_id into v_my from public.poll_votes where poll_id = p_poll and voter_email = v_email;
  end if;
  v_closed := v_poll.status = 'closed' or (v_poll.closes_at is not null and v_poll.closes_at <= now());
  if v_my is not null or v_closed then
    select jsonb_agg(jsonb_build_object('option_id', o.id, 'label', o.label,
             'votes', (select count(*) from public.poll_votes v where v.option_id = o.id)) order by o.position, o.label)
      into v_results from public.poll_options o where o.poll_id = p_poll;
  end if;
  return jsonb_build_object('voted', v_my is not null, 'my_option', v_my, 'closed', v_closed,
    'results', v_results, 'total', (select count(*) from public.poll_votes where poll_id = p_poll));
end;
$$;

create or replace function public.cast_vote(p_poll uuid, p_option uuid, p_name text, p_email text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_poll public.polls;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text := btrim(coalesce(p_name, ''));
begin
  if v_name = '' or char_length(v_name) > 100 then
    raise exception 'POLL_NAME: Please enter your name.' using errcode = '23514';
  end if;
  if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' or char_length(v_email) > 254 then
    raise exception 'POLL_EMAIL: Please enter a valid email address.' using errcode = '23514';
  end if;
  select * into v_poll from public.polls where id = p_poll;
  if not found or v_poll.status <> 'open' or (v_poll.closes_at is not null and v_poll.closes_at <= now()) then
    raise exception 'POLL_CLOSED: This poll is closed.' using errcode = '23514';
  end if;
  if not exists (select 1 from public.poll_options where id = p_option and poll_id = p_poll) then
    raise exception 'POLL_OPTION: Please choose one of the options.' using errcode = '23514';
  end if;
  if v_poll.users_only and not exists (select 1 from public.bookings b where lower(btrim(b.email)) = v_email) then
    raise exception 'POLL_USERS_ONLY: Only people who have booked with the facility can vote in this poll. Use the email address from your booking.'
      using errcode = '23514';
  end if;
  begin
    insert into public.poll_votes (poll_id, option_id, voter_name, voter_email) values (p_poll, p_option, v_name, v_email);
  exception when unique_violation then
    raise exception 'POLL_ALREADY_VOTED: This email address has already voted in this poll.' using errcode = '23514';
  end;
end;
$$;

revoke all on function public.active_polls() from public;
revoke all on function public.poll_view(uuid, text) from public;
revoke all on function public.cast_vote(uuid, uuid, text, text) from public;
grant execute on function public.active_polls() to anon, authenticated;
grant execute on function public.poll_view(uuid, text) to anon, authenticated;
grant execute on function public.cast_vote(uuid, uuid, text, text) to anon, authenticated;
