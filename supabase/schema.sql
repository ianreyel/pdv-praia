-- Dados opcionais para ambiente de demonstração.
-- Antes deste arquivo, execute supabase/migrations/20260101000001_auth_rbac_rls.sql.
-- Crie as contas pelo Supabase Auth e os perfis com o UUID correspondente.
begin;

do $$
begin
  if to_regprocedure('pdv_private.get_my_role()') is null then
    raise exception 'Execute a migration 20260101000001_auth_rbac_rls.sql antes dos dados iniciais.';
  end if;
end
$$;

insert into public.pdv_tables (id, number, name, status) values
  ('mesa-1', 1, 'Mesa 1', 'free'),
  ('mesa-2', 2, 'Mesa 2', 'free'),
  ('mesa-3', 3, 'Mesa 3', 'free'),
  ('mesa-4', 4, 'Mesa 4', 'free')
on conflict (id) do nothing;

-- O seed também pode ser usado logo após a 001. Se a 004 já foi aplicada,
-- configurar somente os pratos inseridos agora, sem sobrescrever o cadastro.
do $$
declare
  new_dishes text[];
begin
  with inserted as (
    insert into public.pdv_products (id, category, name, price, available, stock) values
      ('p-peixe-1', 'peixes', 'Peixe 1', 25.00, true, null),
      ('p-peixe-2', 'peixes', 'Peixe 2', 30.00, true, null),
      ('p-peixe-3', 'peixes', 'Peixe 3', 35.00, true, null),
      ('p-peixe-4', 'peixes', 'Peixe 4', 25.00, true, null),
      ('p-prato-1', 'pratos', 'Prato 1', 35.00, true, null),
      ('p-prato-2', 'pratos', 'Prato 2', 40.00, true, null),
      ('p-prato-3', 'pratos', 'Prato 3', 45.00, true, null),
      ('p-prato-4', 'pratos', 'Prato 4', 50.00, true, null),
      ('p-prato-5', 'pratos', 'Prato 5', 55.00, true, null),
      ('p-bebida-1', 'bebidas', 'Bebida 1', 8.00, true, null),
      ('p-bebida-2', 'bebidas', 'Bebida 2', 10.00, true, null),
      ('p-bebida-3', 'bebidas', 'Bebida 3', 12.00, true, null),
      ('p-drink-1', 'drinks', 'Drink 1', 20.00, true, null),
      ('p-drink-2', 'drinks', 'Drink 2', 25.00, true, null),
      ('p-drink-3', 'drinks', 'Drink 3', 28.00, true, null)
    on conflict (id) do nothing
    returning id, category
  )
  select array_agg(id) into new_dishes from inserted where category = 'pratos';

  if new_dishes is not null and exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'pdv_products' and column_name = 'goes_to_kitchen'
  ) then
    update public.pdv_products set goes_to_kitchen = true where id = any(new_dishes);
  end if;
end
$$;

commit;
