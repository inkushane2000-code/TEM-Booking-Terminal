-- Super Users: the PI is now the PI's full name (initials still work).
-- Run once in the Supabase SQL Editor, after super_users.sql. Safe to re-run.

alter table public.super_users drop constraint if exists super_users_pi_initials_check;
alter table public.super_users
  add constraint super_users_pi_initials_check check (length(trim(pi_initials)) between 1 and 80);

-- Replace the initials with full PI names (as in the PI Directory).
update public.super_users set pi_initials = 'Somnath Dutta'          where lower(trim(pi_initials)) = 'sd';
update public.super_users set pi_initials = 'Vidya Mangala Prasad'   where lower(trim(pi_initials)) = 'vmp';
update public.super_users set pi_initials = 'Saravanan Palani'       where lower(trim(pi_initials)) = 'sp';
update public.super_users set pi_initials = 'Dipankar Nandi'         where lower(trim(pi_initials)) = 'dn';
update public.super_users set pi_initials = 'Tanweer Hussain'        where lower(trim(pi_initials)) = 'th';
update public.super_users set pi_initials = 'Subba Rao Gangi Setty'  where lower(trim(pi_initials)) = 'gs';

-- Match: the typed name contains the listed name, and the typed PI is the same
-- PI as the listed one (full name, a spelling, or an alias such as "SD").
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
revoke all on function public.is_super_user(text, text) from public, anon;
grant execute on function public.is_super_user(text, text) to authenticated;
