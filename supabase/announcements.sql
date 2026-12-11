-- Announcements shown as a scrolling notification strip on the booking site.
-- Run once in the Supabase SQL Editor. Safe to re-run.
-- Anyone (including anonymous visitors) can read LIVE announcements; only the
-- admin-booking function (operators, service role) can create, change or delete them.

create table if not exists public.announcements (
  id uuid primary key default gen_random_uuid(),
  message text not null check (char_length(btrim(message)) between 1 and 300),
  category text not null default 'general'
    check (category in ('general', 'workshop', 'maintenance', 'important')),
  link_url text check (link_url is null or link_url ~* '^https?://'),
  active boolean not null default true,
  starts_at timestamptz not null default now(),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null
);

alter table public.announcements enable row level security;

drop policy if exists "Anyone can read live announcements" on public.announcements;
create policy "Anyone can read live announcements"
  on public.announcements for select
  to anon, authenticated
  using (active and starts_at <= now() and (expires_at is null or expires_at > now()));
