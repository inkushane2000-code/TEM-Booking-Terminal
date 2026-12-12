-- Undo supabase/db_permissions.sql: give the public and signed-in roles their original (broad) privileges back.
-- Row-level security is untouched either way.
begin;
grant all on all tables in schema public to anon, authenticated;
grant execute on function public.cast_vote to anon;
grant execute on function public.poll_view to anon;
grant execute on function public.active_polls to anon;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated;
commit;
