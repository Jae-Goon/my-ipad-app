-- Optional database-size meter for the ledger app.
-- Run once in Supabase SQL Editor. It only returns the database's total size
-- to signed-in users; it does not expose table contents.

create or replace function public.ledger_database_size_bytes()
returns bigint
language sql
security definer
set search_path = ''
as $$
  select pg_catalog.pg_database_size(pg_catalog.current_database())
  where auth.uid() is not null;
$$;

revoke all on function public.ledger_database_size_bytes() from public, anon;
grant execute on function public.ledger_database_size_bytes() to authenticated;

-- Deletes one completed year atomically, limited to the signed-in user's rows.
create or replace function public.ledger_delete_year(target_year integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  ledger_user uuid := auth.uid();
  expense_count integer;
  savings_count integer;
  amount_count integer;
  fixed_count integer;
  first_month text;
  next_month text;
begin
  if ledger_user is null then
    raise exception 'Authentication required';
  end if;
  if target_year < 2000 or target_year >= extract(year from pg_catalog.now())::integer then
    raise exception 'Only completed years can be deleted';
  end if;

  first_month := target_year::text || '-01';
  next_month := (target_year + 1)::text || '-01';

  delete from public.expense_entries
    where user_id = ledger_user
      and expense_date >= pg_catalog.make_date(target_year, 1, 1)
      and expense_date < pg_catalog.make_date(target_year + 1, 1, 1);
  get diagnostics expense_count = row_count;

  delete from public.savings_entries
    where user_id = ledger_user and month >= first_month and month < next_month;
  get diagnostics savings_count = row_count;

  delete from public.monthly_amounts
    where user_id = ledger_user and month >= first_month and month < next_month;
  get diagnostics amount_count = row_count;

  delete from public.fixed_expense_items
    where user_id = ledger_user and month >= first_month and month < next_month;
  get diagnostics fixed_count = row_count;

  return pg_catalog.jsonb_build_object(
    'expenses', expense_count,
    'savings', savings_count,
    'monthly_amounts', amount_count,
    'fixed_items', fixed_count
  );
end;
$$;

revoke all on function public.ledger_delete_year(integer) from public, anon;
grant execute on function public.ledger_delete_year(integer) to authenticated;
