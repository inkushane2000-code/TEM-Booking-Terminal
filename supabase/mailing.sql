-- Mail platform: the facility's mailing list (PIs and others) and a log of what was sent.
-- Run once in the Supabase SQL Editor. Safe to re-run.
-- Only operators can read or change these tables; sending goes through the
-- `send-mail` Edge Function, which reads the list on the server.

create table if not exists public.mail_recipients (
  id uuid primary key default gen_random_uuid(),
  name text not null default '' check (length(name) <= 120),
  email text not null check (email ~* '^[^\s@]+@[^\s@]+\.[^\s@]+$' and length(email) <= 200),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists mail_recipients_email on public.mail_recipients (lower(trim(email)));

create table if not exists public.mail_log (
  id bigint generated always as identity primary key,
  subject text not null,
  body text not null,
  recipients int not null default 0,
  failed int not null default 0,
  kind text not null default 'broadcast' check (kind in ('broadcast', 'test')),
  sent_by uuid references auth.users(id) on delete set null,
  sent_by_email text,
  created_at timestamptz not null default now()
);

alter table public.mail_recipients enable row level security;
alter table public.mail_log enable row level security;

drop policy if exists "Operators manage mail recipients" on public.mail_recipients;
create policy "Operators manage mail recipients"
  on public.mail_recipients for all
  to authenticated
  using (public.is_operator())
  with check (public.is_operator());

drop policy if exists "Operators read mail log" on public.mail_log;
create policy "Operators read mail log"
  on public.mail_log for select
  to authenticated
  using (public.is_operator());
