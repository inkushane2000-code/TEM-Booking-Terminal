-- Mailing list: per-person tick box, department, and a "tick only PIs who booked" helper.
-- Run once in the Supabase SQL Editor (after mailing.sql). Safe to re-run.

alter table public.mail_recipients add column if not exists department text not null default '' check (length(department) <= 120);
alter table public.mail_recipients add column if not exists selected boolean not null default true;

-- Ticks everyone whose name matches a PI that appears on a booking, and unticks the rest.
-- Operators only. Returns how many are now ticked.
create or replace function public.mail_tick_booked_pis()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare n integer;
begin
  if not public.is_operator() then raise exception 'Operators only'; end if;
  update public.mail_recipients m
     set selected = exists (
       select 1 from public.bookings b
       where b.status <> 'cancelled'
         and coalesce(b.pi_name, '') <> ''
         and public.name_matches(regexp_replace(m.name, '^(prof\.?|dr\.?)\s+', '', 'i'), b.pi_name)
         and public.name_matches(b.pi_name, regexp_replace(m.name, '^(prof\.?|dr\.?)\s+', '', 'i'))
     );
  select count(*) into n from public.mail_recipients where selected;
  return n;
end;
$$;
revoke all on function public.mail_tick_booked_pis() from public, anon;
grant execute on function public.mail_tick_booked_pis() to authenticated;
