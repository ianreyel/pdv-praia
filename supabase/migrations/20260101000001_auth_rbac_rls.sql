-- C2. Executar como proprietário das tabelas no Supabase.
-- Provisionar os usuários no Auth e o primeiro perfil admin pelo SQL Editor.
-- A tabela de logins antiga será descartada, sem reutilizar suas senhas.
begin;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  login text unique not null check (btrim(login) <> ''),
  name text not null check (btrim(name) <> ''),
  role text not null check (role in ('admin', 'caixa', 'atendente', 'cozinha')),
  active boolean not null default true
);

-- Suporta tanto uma base nova quanto o schema original do protótipo.
create table if not exists public.pdv_tables (
  id text primary key,
  number int not null,
  name text not null,
  status text not null default 'free'
);

create table if not exists public.pdv_products (
  id text primary key,
  category text not null,
  name text not null,
  price numeric(10,2) not null default 0,
  available boolean not null default true,
  stock int
);

create table if not exists public.pdv_orders (
  id text primary key,
  table_id text not null,
  table_name text not null,
  items jsonb not null,
  note text default '',
  attendant text default 'Atendente',
  total numeric(10,2) not null default 0,
  kitchen_status text not null default 'pending',
  bill_status text not null default 'open',
  created_at timestamptz not null default now(),
  updated_at timestamptz
);

create table if not exists public.pdv_sales (
  id text primary key,
  table_id text not null,
  table_name text not null,
  payment_method text not null,
  total numeric(10,2) not null default 0,
  order_count int not null default 1,
  items jsonb not null,
  closed_at timestamptz not null default now()
);

-- Remover uma mesa nunca pode apagar o histórico de pedidos por cascata.
alter table public.pdv_orders
  drop constraint if exists pdv_orders_table_id_fkey,
  add constraint pdv_orders_table_id_fkey foreign key (table_id)
    references public.pdv_tables(id) on delete restrict;

-- Apenas a identidade do turno para a política de leitura. As RPCs vêm na C3.
create table if not exists public.pdv_shifts (
  id uuid primary key default gen_random_uuid(),
  opened_at timestamptz not null default now(),
  closed_at timestamptz check (closed_at >= opened_at)
);

create unique index if not exists pdv_shifts_one_open
  on public.pdv_shifts ((1)) where closed_at is null;

-- Vendas legadas sem turno permanecem visíveis somente à administração.
alter table public.pdv_sales
  add column if not exists shift_id uuid references public.pdv_shifts(id);

create index if not exists pdv_sales_shift_idx on public.pdv_sales (shift_id);

drop table if exists public.pdv_users;

-- O proprietário consulta profiles sem reentrar nas políticas da própria tabela.
-- Manter pdv_private fora dos schemas expostos pela API.
create schema if not exists pdv_private;
revoke all on schema pdv_private from public, anon, authenticated;
grant usage on schema pdv_private to authenticated;

create or replace function pdv_private.get_my_role()
returns text
language sql stable security definer
set search_path = ''
as $$
  select p.role from public.profiles as p
  where p.id = auth.uid() and p.active
$$;

revoke all on function pdv_private.get_my_role() from public, anon, authenticated;
grant execute on function pdv_private.get_my_role() to authenticated;

alter table public.profiles enable row level security;
alter table public.pdv_tables enable row level security;
alter table public.pdv_products enable row level security;
alter table public.pdv_orders enable row level security;
alter table public.pdv_sales enable row level security;
alter table public.pdv_shifts enable row level security;

-- Políticas permissivas são combinadas por OR. Substituir as dos clientes
-- do PDV, preservando restrições adicionais e políticas exclusivas de outros papéis.
do $$
declare
  pol record;
begin
  for pol in
    select tablename, policyname from pg_catalog.pg_policies
    where schemaname = 'public'
      and permissive = 'PERMISSIVE'
      and roles && array['public', 'anon', 'authenticated']::name[]
      and tablename in ('profiles', 'pdv_tables', 'pdv_products',
                        'pdv_orders', 'pdv_sales', 'pdv_shifts')
  loop
    execute format('drop policy %I on public.%I', pol.policyname, pol.tablename);
  end loop;
end
$$;

-- Remover também privilégios padrão do Supabase que não passam por RLS, como TRUNCATE.
revoke all on public.profiles, public.pdv_tables, public.pdv_products,
  public.pdv_orders, public.pdv_sales, public.pdv_shifts from public, anon, authenticated;

grant select on public.profiles, public.pdv_tables, public.pdv_products,
  public.pdv_orders, public.pdv_sales, public.pdv_shifts to authenticated;
grant insert, update (login, name, role, active), delete on public.profiles to authenticated;
grant insert, update, delete on public.pdv_products to authenticated;
-- A ocupação da mesa é exclusiva das RPCs de pedido e fechamento.
grant insert (id, number, name), update (number, name), delete on public.pdv_tables to authenticated;

create policy profiles_read_self on public.profiles for select to authenticated
  using (id = (select auth.uid()) and (select pdv_private.get_my_role()) is not null);

create policy profiles_admin on public.profiles for all to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin')
  with check ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin');

create policy tables_read on public.pdv_tables for select to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) in ('caixa', 'atendente'));

create policy tables_admin on public.pdv_tables for all to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin')
  with check ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin');

create policy products_read on public.pdv_products for select to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) in ('caixa', 'atendente'));

create policy products_admin on public.pdv_products for all to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin')
  with check ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin');

-- Pedidos, vendas e turnos não admitem DML direto pelos clientes, inclusive admin.
create policy orders_read on public.pdv_orders for select to authenticated
  using ((select auth.uid()) is not null and (
    (select pdv_private.get_my_role()) in ('admin', 'caixa', 'atendente')
    or ((select pdv_private.get_my_role()) = 'cozinha'
        and bill_status = 'open' and kitchen_status in ('pending', 'preparing', 'ready'))
  ));

create policy shifts_read on public.pdv_shifts for select to authenticated
  using ((select auth.uid()) is not null and (
    (select pdv_private.get_my_role()) = 'admin'
    or ((select pdv_private.get_my_role()) = 'caixa' and closed_at is null and opened_at <= now())
  ));

create policy sales_read on public.pdv_sales for select to authenticated
  using ((select auth.uid()) is not null and (
    (select pdv_private.get_my_role()) = 'admin'
    or ((select pdv_private.get_my_role()) = 'caixa' and shift_id in (
      select s.id from public.pdv_shifts as s
      where s.closed_at is null and s.opened_at <= now()
    ))
  ));

commit;
