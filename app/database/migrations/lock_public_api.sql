-- ============================================================
-- Close the public Data API.
--
-- Every server here (the app, LoadNodeServer through the app's server-env
-- bundle, GoUpload) reaches the database with the service role key; nothing
-- uses the anon key or Supabase Auth. But Supabase gives anon and
-- authenticated EXECUTE on every new function and full rights on every new
-- table, many functions run as their owner and take a p_user_id, and files had
-- policies letting anyone read, insert, update or delete any row. Anyone
-- holding the anon key could act as any user through /rest/v1. This takes all
-- of that back and stops new tables and functions from being handed out.
--
-- The service role bypasses row level security, so the app doesn't notice.
-- Run in the Supabase SQL editor; safe to run again. The last statement lists
-- whatever anon can still reach, and should come back empty.
-- ============================================================

drop policy if exists "Allow public read access" on public.files;
drop policy if exists "Allow public insert access" on public.files;
drop policy if exists "Allow public update access" on public.files;
drop policy if exists "Allow public delete access" on public.files;

do $$
declare
  r record;
begin
  -- Functions this schema owns; extension functions (pgvector) are left alone.
  for r in
    select p.oid::regprocedure as fn
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke all on routine %s from public, anon, authenticated', r.fn);
    execute format('grant execute on routine %s to service_role', r.fn);
  end loop;

  -- "all tables" below skips materialized views.
  for r in
    select c.oid::regclass as rel
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'm'
  loop
    execute format('revoke all on %s from anon, authenticated', r.rel);
    execute format('grant select on %s to service_role', r.rel);
  end loop;
end $$;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- New objects. Postgres lets everyone run new functions by a database wide
-- default, which a rule for one schema can't take back.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke all on functions from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public grant execute on functions to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;

select 'function' as kind, p.oid::regprocedure::text as name
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  and (has_function_privilege('anon', p.oid, 'execute')
       or has_function_privilege('authenticated', p.oid, 'execute'))
union all
select 'table or view', c.oid::regclass::text
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
  and (has_table_privilege('anon', c.oid, 'select, insert, update, delete')
       or has_table_privilege('authenticated', c.oid, 'select, insert, update, delete'))
union all
select 'open policy', tablename || ': ' || policyname
from pg_policies
where schemaname = 'public'
  and coalesce(qual, '') !~ 'auth\.'
  and coalesce(with_check, '') !~ 'auth\.';

-- Undo, only if something breaks right after running this:
--   grant execute on all functions in schema public to anon, authenticated;
--   grant all on all tables in schema public to anon, authenticated;
--   grant all on all sequences in schema public to anon, authenticated;
--   alter default privileges grant execute on functions to public;
