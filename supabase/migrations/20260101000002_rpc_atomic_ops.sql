-- C3. Aplicar após a 001 com o mesmo proprietário. Cada chamada é uma transação.
begin;

alter table public.pdv_tables add column if not exists updated_at timestamptz not null default now();
alter table public.pdv_products add column if not exists updated_at timestamptz not null default now();

-- As chaves e os autores ficam nulos apenas em registros anteriores às RPCs.
alter table public.pdv_shifts
  add column if not exists idempotency_key uuid unique,
  add column if not exists closed_by uuid;
alter table public.pdv_sales
  add column if not exists idempotency_key uuid unique,
  add column if not exists closed_by uuid,
  add column if not exists status text not null default 'completed' check (status in ('completed', 'canceled')),
  add column if not exists canceled_by uuid,
  add column if not exists cancel_reason text;
alter table public.pdv_orders
  add column if not exists idempotency_key uuid unique,
  add column if not exists attendant_id uuid,
  add column if not exists attendant_name text,
  add column if not exists sale_id text references public.pdv_sales(id),
  add column if not exists canceled_by uuid,
  add column if not exists cancel_reason text;

create index if not exists pdv_orders_open_idx on public.pdv_orders (table_id, created_at, id)
  where bill_status = 'open';

create table if not exists public.pdv_audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid,
  action text not null,
  entity text not null,
  entity_id text not null,
  payload jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);
alter table public.pdv_audit_logs enable row level security;
revoke all on public.pdv_audit_logs from public, anon, authenticated;
grant select on public.pdv_audit_logs to authenticated;
drop policy if exists audit_admin_read on public.pdv_audit_logs;
create policy audit_admin_read on public.pdv_audit_logs for select to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin');

-- Ler e estabilizar o perfil durante a operação, inclusive em funções com privilégios do dono.
create or replace function pdv_private.require_actor(p_roles text[])
returns public.profiles language plpgsql set search_path = '' as $$
declare
  actor public.profiles;
begin
  select * into actor from public.profiles
    where id = auth.uid() and active and role = any(p_roles) for share;
  if not found then
    raise exception 'Acesso negado.' using errcode = '42501';
  end if;
  return actor;
end;
$$;

-- Serializar reenvios antes de procurar o resultado. Uma colisão de hash só causa espera.
create or replace function pdv_private.lock_request(p_key uuid)
returns void language plpgsql set search_path = '' as $$
begin
  if p_key is null then
    raise exception 'Chave de idempotência obrigatória.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_key::text, 0));
end;
$$;

-- Apenas código e quantidade entram no cálculo. Agrupar linhas repetidas antes da baixa.
create or replace function pdv_private.cart(p_items jsonb)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare
  result jsonb;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or p_items = '[]'::jsonb then
    raise exception 'Pedido sem itens válidos.' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) i
    where jsonb_typeof(i->'productId') is distinct from 'string' or btrim(i->>'productId') = ''
       or jsonb_typeof(i->'qty') is distinct from 'number'
  ) then
    raise exception 'Item inválido.' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) i
    where (i->>'qty')::numeric <= 0 or (i->>'qty')::numeric <> trunc((i->>'qty')::numeric)
       or (i->>'qty')::numeric > 2147483647
  ) then
    raise exception 'Quantidade inválida.' using errcode = '22023';
  end if;
  select jsonb_agg(jsonb_build_object('productId', product_id, 'qty', qty) order by product_id)
    into result from (
      select i->>'productId' as product_id, sum((i->>'qty')::numeric) as qty
      from jsonb_array_elements(p_items) i group by 1
    ) lines;
  return result;
end;
$$;

-- O carrinho já vem ordenado por id, para adquirir as travas sempre na mesma ordem.
-- Um pedido do protótipo já baixou o estoque, mas seu preço veio do navegador.
create or replace function pdv_private.price_cart(p_cart jsonb, p_debit boolean,
  out items jsonb, out total numeric)
language plpgsql set search_path = '' as $$
declare
  line jsonb;
  product public.pdv_products;
  qty numeric;
begin
  items := '[]'::jsonb;
  total := 0;
  for line in select value from jsonb_array_elements(p_cart) loop
    qty := (line->>'qty')::numeric;
    if qty > 2147483647 then
      raise exception 'Quantidade inválida.' using errcode = '22023';
    end if;
    select * into product from public.pdv_products where id = line->>'productId' for update;
    if not found or product.price not between 0 and 99999999.99 then
      raise exception 'Produto ou preço inválido.';
    end if;
    if p_debit then
      if not product.available or product.stock < qty then
        raise exception 'Produto indisponível ou estoque insuficiente.';
      end if;
      if product.stock is not null then
        update public.pdv_products set stock = stock - qty::int, available = stock > qty
          where id = product.id;
      end if;
    end if;
    total := total + product.price * qty;
    if total > 99999999.99 then
      raise exception 'Valor do pedido acima do limite.';
    end if;
    items := items || jsonb_build_object('productId', product.id, 'name', product.name,
      'category', product.category, 'price', product.price, 'qty', qty::int);
  end loop;
end;
$$;

create or replace function public.create_order(
  p_table_id text, p_items jsonb, p_idempotency_key uuid, p_note text default ''
) returns public.pdv_orders language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  desk public.pdv_tables;
  result public.pdv_orders;
  cart jsonb;
  priced record;
  note_text text := btrim(coalesce(p_note, ''));
begin
  actor := pdv_private.require_actor(array['admin', 'caixa', 'atendente']);
  cart := pdv_private.cart(p_items);
  perform pdv_private.lock_request(p_idempotency_key);
  select * into result from public.pdv_orders where idempotency_key = p_idempotency_key;
  if found then
    if result.attendant_id is distinct from actor.id or result.table_id is distinct from p_table_id
       or result.note is distinct from note_text or pdv_private.cart(result.items) <> cart then
      raise exception 'Chave já utilizada em outro pedido.';
    end if;
    return result;
  end if;

  select * into desk from public.pdv_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa inexistente.'; end if;
  select * into priced from pdv_private.price_cart(cart, true);
  insert into public.pdv_orders (id, idempotency_key, table_id, table_name, items, note,
    attendant_id, attendant_name, attendant, total, created_at, updated_at)
  values (gen_random_uuid()::text, p_idempotency_key, desk.id, desk.name, priced.items, note_text,
    actor.id, actor.name, actor.name, priced.total, clock_timestamp(), clock_timestamp())
  returning * into result;
  update public.pdv_tables set status = 'occupied', updated_at = clock_timestamp() where id = desk.id;
  return result;
end;
$$;

create or replace function public.update_kitchen_status(p_order_id text, p_kitchen_status text)
returns public.pdv_orders language plpgsql security definer set search_path = '' as $$
declare
  result public.pdv_orders;
begin
  perform pdv_private.require_actor(array['admin', 'cozinha']);
  update public.pdv_orders set kitchen_status = p_kitchen_status, updated_at = clock_timestamp()
  where id = p_order_id and bill_status = 'open' and (
    (kitchen_status = 'pending' and p_kitchen_status = 'preparing') or
    (kitchen_status = 'preparing' and p_kitchen_status = 'ready')
  ) returning * into result;
  if not found then raise exception 'Pedido indisponível ou transição inválida.'; end if;
  return result;
end;
$$;

create or replace function public.close_table(
  p_table_id text, p_payment_method text, p_idempotency_key uuid
) returns public.pdv_sales language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  desk public.pdv_tables;
  result public.pdv_sales;
  ticket public.pdv_orders;
  priced record;
  shift uuid;
  amount numeric := 0;
  orders_count int := 0;
  sale_items jsonb := '[]';
begin
  actor := pdv_private.require_actor(array['admin', 'caixa']);
  if p_payment_method is null or p_payment_method not in ('pix', 'dinheiro', 'cartao') then
    raise exception 'Forma de pagamento inválida.' using errcode = '22023';
  end if;
  perform pdv_private.lock_request(p_idempotency_key);
  select * into result from public.pdv_sales where idempotency_key = p_idempotency_key;
  if found then
    if result.closed_by is distinct from actor.id or result.table_id is distinct from p_table_id
       or result.payment_method <> p_payment_method then
      raise exception 'Chave já utilizada em outro fechamento.';
    end if;
    if actor.role = 'caixa' and not exists (
      select 1 from public.pdv_shifts where id = result.shift_id and closed_at is null
    ) then
      raise exception 'Venda de turno encerrado.' using errcode = '42501';
    end if;
    return result;
  end if;

  -- A mesma trava em create_order impede que um novo pedido seja incluído após a soma.
  select * into desk from public.pdv_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa inexistente.'; end if;
  for ticket in
    select * from public.pdv_orders where table_id = desk.id and bill_status = 'open'
    order by created_at, id for update
  loop
    if ticket.idempotency_key is null then
      select * into priced from pdv_private.price_cart(pdv_private.cart(ticket.items), false);
      ticket.total := priced.total;
      ticket.items := priced.items;
      update public.pdv_orders set total = ticket.total, items = ticket.items where id = ticket.id;
    end if;
    amount := amount + ticket.total;
    orders_count := orders_count + 1;
    sale_items := sale_items || ticket.items;
  end loop;
  if orders_count = 0 then raise exception 'Mesa sem pedidos abertos.'; end if;
  if amount not between 0 and 99999999.99 then raise exception 'Total inválido.'; end if;

  -- Coordena a primeira venda do próximo turno com close_shift, inclusive sem turno aberto.
  lock table public.pdv_shifts in share row exclusive mode;
  select id into shift from public.pdv_shifts where closed_at is null;
  if not found then
    insert into public.pdv_shifts (opened_at) values (clock_timestamp()) returning id into shift;
  end if;

  insert into public.pdv_sales (id, idempotency_key, table_id, table_name, payment_method,
    total, order_count, items, closed_by, shift_id, closed_at)
  values (gen_random_uuid()::text, p_idempotency_key, desk.id, desk.name, p_payment_method,
    amount, orders_count, sale_items, actor.id, shift, clock_timestamp())
  returning * into result;
  update public.pdv_orders set bill_status = 'closed', kitchen_status = 'delivered',
    sale_id = result.id, updated_at = result.closed_at
    where table_id = desk.id and bill_status = 'open';
  update public.pdv_tables set status = 'free', updated_at = result.closed_at where id = desk.id;
  insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
    values (actor.id, 'close_table', 'pdv_sales', result.id,
      jsonb_build_object('table_id', desk.id, 'shift_id', shift, 'total', amount,
                         'order_count', orders_count, 'payment_method', p_payment_method));
  return result;
end;
$$;

create or replace function public.close_shift(p_shift_id uuid, p_idempotency_key uuid)
returns public.pdv_shifts language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  result public.pdv_shifts;
begin
  actor := pdv_private.require_actor(array['admin']);
  perform pdv_private.lock_request(p_idempotency_key);
  lock table public.pdv_shifts in share row exclusive mode;
  select * into result from public.pdv_shifts where idempotency_key = p_idempotency_key;
  if found then
    if result.closed_by is distinct from actor.id or result.id is distinct from p_shift_id then
      raise exception 'Chave já utilizada em outro turno.';
    end if;
    return result;
  end if;

  update public.pdv_shifts set closed_at = clock_timestamp(), closed_by = actor.id,
    idempotency_key = p_idempotency_key where id = p_shift_id and closed_at is null
    returning * into result;
  if not found then raise exception 'Turno inexistente ou já encerrado.'; end if;
  insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
    select actor.id, 'close_shift', 'pdv_shifts', result.id::text,
           jsonb_build_object('sale_count', count(*), 'total', coalesce(sum(total), 0))
    from public.pdv_sales where shift_id = result.id and status = 'completed';
  return result;
end;
$$;

-- Registrar alterações administrativas mesmo quando feitas diretamente sob RLS.
create or replace function pdv_private.audit_product()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.price not between 0 and 99999999.99 or new.stock < 0 then
    raise exception 'Preço ou estoque inválido.' using errcode = '22023';
  end if;
  if tg_op = 'UPDATE' and new.price is distinct from old.price then
    insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
      values (auth.uid(), 'price_change', tg_table_name, new.id,
              jsonb_build_object('old', old.price, 'new', new.price));
  end if;
  new.updated_at := clock_timestamp();
  return new;
end;
$$;

create or replace function pdv_private.audit_role()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.role is distinct from new.role then
    insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
      values (auth.uid(), 'role_change', tg_table_name, coalesce(new.id, old.id)::text,
              jsonb_build_object('old', old.role, 'new', new.role));
  end if;
  return null;
end;
$$;

-- Cancelamento lógico somente com autor do Auth e motivo. Nenhuma permissão de
-- UPDATE em vendas ou pedidos é concedida ao navegador por este gatilho.
create or replace function pdv_private.guard_history()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  status_column text;
  actor public.profiles;
begin
  if tg_op = 'DELETE' or tg_table_name = 'pdv_audit_logs' then
    raise exception 'Histórico imutável.' using errcode = '42501';
  end if;
  status_column := case when tg_table_name = 'pdv_sales' then 'status' else 'bill_status' end;
  if to_jsonb(new)->>status_column = 'canceled' and to_jsonb(old)->>status_column <> 'canceled' then
    actor := pdv_private.require_actor(array['admin']);
    if nullif(btrim(new.cancel_reason), '') is null then
      raise exception 'Motivo do cancelamento obrigatório.' using errcode = '22023';
    end if;
    if (to_jsonb(new) - array[status_column, 'canceled_by', 'cancel_reason'])
       is distinct from (to_jsonb(old) - array[status_column, 'canceled_by', 'cancel_reason']) then
      raise exception 'Alteração inválida durante o cancelamento.';
    end if;
    new.canceled_by := actor.id;
    new.cancel_reason := btrim(new.cancel_reason);
    if tg_table_name = 'pdv_orders' then
      new.kitchen_status := 'canceled';
      new.updated_at := clock_timestamp();
    end if;
    insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
      values (actor.id, 'cancel', tg_table_name, new.id,
              jsonb_build_object('reason', new.cancel_reason, 'total', old.total));
  elsif tg_table_name = 'pdv_sales' or to_jsonb(old)->>status_column <> 'open' then
    raise exception 'Histórico imutável.' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace trigger pdv_product_audit before insert or update on public.pdv_products
  for each row execute function pdv_private.audit_product();
create or replace trigger pdv_role_audit after insert or delete or update of role on public.profiles
  for each row execute function pdv_private.audit_role();
create or replace trigger pdv_sales_guard before update or delete on public.pdv_sales
  for each row execute function pdv_private.guard_history();
create or replace trigger pdv_orders_guard before update or delete on public.pdv_orders
  for each row execute function pdv_private.guard_history();
create or replace trigger pdv_audit_guard before update or delete on public.pdv_audit_logs
  for each row execute function pdv_private.guard_history();

revoke all on function pdv_private.require_actor(text[]), pdv_private.lock_request(uuid),
  pdv_private.cart(jsonb), pdv_private.price_cart(jsonb, boolean), pdv_private.audit_product(),
  pdv_private.audit_role(), pdv_private.guard_history() from public, anon, authenticated;

revoke all on function public.create_order(text, jsonb, uuid, text),
  public.update_kitchen_status(text, text), public.close_table(text, text, uuid),
  public.close_shift(uuid, uuid) from public, anon, authenticated;
grant execute on function public.create_order(text, jsonb, uuid, text),
  public.update_kitchen_status(text, text), public.close_table(text, text, uuid),
  public.close_shift(uuid, uuid) to authenticated;

commit;
