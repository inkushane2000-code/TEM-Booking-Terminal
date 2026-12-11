-- Super Users: forgive small spelling differences in the name
-- (Subhajit / Subajit / Subajth, Aparajitha / Aparajita ...).
-- Run once in the Supabase SQL Editor, after super_users_pi_names.sql. Safe to re-run.
--
-- A typed word matches a listed word when they are equal, or start with the same
-- letter and have the same consonant skeleton (vowels, h and y ignored, doubled
-- letters merged, w~v, c~k). The PI must still match, so this stays tight.

create or replace function public.name_skeleton(t text)
returns text
language sql
immutable
as $$
  select regexp_replace(
           regexp_replace(
             regexp_replace(translate(lower(coalesce(t, '')), 'wc', 'vk'), '[^a-z]', '', 'g'),
             '[aeiouhy]', '', 'g'),
           '(.)\1+', '\1', 'g');
$$;

create or replace function public.name_matches(p_listed text, p_typed text)
returns boolean
language sql
immutable
as $$
  select coalesce(array_length(public.pi_tokens(p_listed), 1), 0) > 0
     and not exists (
       select 1 from unnest(public.pi_tokens(p_listed)) l(tok)
       where not exists (
         select 1 from unnest(public.pi_tokens(p_typed)) t(tok)
         where t.tok = l.tok
            or (left(t.tok, 1) = left(l.tok, 1)
                and length(public.name_skeleton(l.tok)) >= 2
                and public.name_skeleton(t.tok) = public.name_skeleton(l.tok))
       )
     );
$$;

-- Correct the spelling on the list (matching works either way).
update public.super_users set name = 'Subhajit' where lower(trim(name)) = 'subajth';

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
revoke all on function public.is_super_user(text, text) from public, anon;
grant execute on function public.is_super_user(text, text) to authenticated;
