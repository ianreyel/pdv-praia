-- Onda 4 (R10 e R11). Aplicar depois da 007 com o mesmo proprietário.
begin;

create table if not exists public.pdv_cancellations (
  id text primary key default gen_random_uuid()::text,
  idempotency_key uuid not null unique,
  order_id text not null references public.pdv_orders(id) on delete restrict,
  table_id text,
  table_name text not null,
  customer_id text,
  customer_name text,
  product_id text not null,
  product_name text not null,
  category text not null,
  quantity int not null check (quantity > 0),
  unit_price numeric(10,2) not null check (unit_price between 0 and 99999999.99),
  total_lost numeric(10,2) generated always as (unit_price * quantity) stored not null,
  origin_stage text not null check (origin_stage in ('pending', 'preparing', 'ready', 'delivered')),
  classification text not null check (classification in ('cancelamento', 'desperdicio')),
  stock_restored boolean not null default false,
  -- A mesma classificação pode resultar de pedidos com flags diferentes.
  force_waste boolean not null default false,
  reason text not null check (length(trim(reason)) >= 3),
  canceled_by uuid not null references auth.users(id) on delete restrict,
  canceled_by_name text not null,
  canceled_by_role text not null check (canceled_by_role in ('admin','caixa','atendente','cozinha')),
  created_at timestamptz not null default now(),
  check ((table_id is null) <> (customer_id is null)),
  check ((classification = 'desperdicio') = (origin_stage <> 'pending' or force_waste)),
  check (not stock_restored or classification = 'cancelamento')
);
create index if not exists pdv_cancellations_order_idx on public.pdv_cancellations (order_id);
create index if not exists pdv_cancellations_date_idx on public.pdv_cancellations (created_at, id);

alter table public.pdv_cancellations enable row level security;
revoke all on public.pdv_cancellations from public, anon, authenticated;
-- O Supabase pode conceder privilégios padrão diretamente à função de serviço.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on public.pdv_cancellations from service_role;
  end if;
end;
$$;
grant select on public.pdv_cancellations to authenticated;
drop policy if exists cancellations_admin_read on public.pdv_cancellations;
create policy cancellations_admin_read on public.pdv_cancellations for select to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) = 'admin');

create or replace function pdv_private.protect_cancellations()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'Histórico imutável.' using errcode = '42501';
end;
$$;
create or replace trigger pdv_cancellations_guard
  before update or delete or truncate on public.pdv_cancellations
  for each statement execute function pdv_private.protect_cancellations();

create or replace function pdv_private.guard_history()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  status_column text;
  actor public.profiles;
  allowed_changes text[];
  last_unit boolean := false;
  last_dish boolean := false;
begin
  if tg_op = 'DELETE' or tg_table_name = 'pdv_audit_logs' then
    raise exception 'Histórico imutável.' using errcode = '42501';
  end if;
  status_column := case when tg_table_name = 'pdv_sales' then 'status' else 'bill_status' end;
  if to_jsonb(new)->>status_column = 'canceled' and to_jsonb(old)->>status_column <> 'canceled' then
    allowed_changes := array[status_column, 'canceled_by', 'cancel_reason'];
    if tg_table_name = 'pdv_orders' then
      -- Só a baixa integral do último prato pode encerrar o pedido pela cozinha.
      -- O registro, o operador e o horário precisam corresponder à mesma operação.
      last_dish := old.bill_status = 'open' and old.sale_id is null
        and new.items = '[]'::jsonb and new.total = 0 and new.has_kitchen_items is false
        and exists (
          select 1 from public.pdv_cancellations c
          where c.order_id = old.id and c.canceled_by = auth.uid()
            and c.created_at >= statement_timestamp() and c.created_at = new.updated_at
            and c.reason = new.cancel_reason
            and c.origin_stage = old.kitchen_status
            and pdv_private.cart(old.items) = jsonb_build_array(
              jsonb_build_object('productId', c.product_id, 'qty', c.quantity))
        );
      last_unit := old.bill_status = 'open' and old.sale_id is null
        and jsonb_array_length(old.items) = 1 and old.items->0->'qty' = '1'::jsonb
        and new.items = '[]'::jsonb and new.total = 0 and new.has_kitchen_items is false
        and exists (
          select 1 from public.pdv_audit_logs
          where action = 'remove_order_item_unit' and entity_id = old.id and actor_id = auth.uid()
            and payload->>'product_id' = old.items->0->>'productId' and payload->>'qty_after' = '0'
        );
    end if;
    if last_dish then
      actor := pdv_private.require_actor(array['admin', 'caixa', 'atendente', 'cozinha']);
      allowed_changes := allowed_changes || array['items', 'total', 'has_kitchen_items', 'updated_at'];
    elsif last_unit then
      actor := pdv_private.require_actor(array['admin', 'caixa', 'atendente']);
      allowed_changes := allowed_changes || array['items', 'total', 'has_kitchen_items'];
    else
      actor := pdv_private.require_actor(array['admin']);
    end if;
    if nullif(btrim(new.cancel_reason), '') is null then
      raise exception 'Motivo do cancelamento obrigatório.' using errcode = '22023';
    end if;
    if (to_jsonb(new) - allowed_changes) is distinct from (to_jsonb(old) - allowed_changes) then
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

-- A cozinha pode confirmar o resultado da própria ação sem receber a conta,
-- dados de outros itens, chaves de reenvio ou o histórico administrativo.
create or replace function pdv_private.cancellation_receipt(c public.pdv_cancellations)
returns jsonb language sql immutable strict set search_path = '' as $$
  select jsonb_build_object('id', c.id, 'order_id', c.order_id, 'product_id', c.product_id,
    'quantity', c.quantity, 'origin_stage', c.origin_stage, 'classification', c.classification,
    'stock_restored', c.stock_restored)
$$;

-- PostgreSQL exige defaults após o primeiro parâmetro opcional. A validação
-- abaixo mantém obrigatórios o motivo e o UUID mesmo nas chamadas nomeadas.
create or replace function public.cancel_dish_item(
  p_order_id text, p_product_id text, p_quantity int default 1, p_reason text default null,
  p_force_waste boolean default false, p_idempotency_key uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  ticket public.pdv_orders;
  receipt public.pdv_cancellations;
  reason_text text := regexp_replace(coalesce(p_reason, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
  priced record;
  kitchen_flags jsonb;
  dish jsonb;
  item_index int;
  qty_before int;
  remaining jsonb;
  amount numeric;
  needs_kitchen boolean;
  waste boolean;
  restored boolean := false;
begin
  actor := pdv_private.require_actor(array['admin', 'caixa', 'atendente', 'cozinha']);
  if length(reason_text) < 3 then
    raise exception 'Informe uma justificativa com pelo menos três caracteres.' using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity < 1 or p_force_waste is null then
    raise exception 'Quantidade ou classificação inválida.' using errcode = '22023';
  end if;

  perform pdv_private.lock_request(p_idempotency_key);
  select * into receipt from public.pdv_cancellations where idempotency_key = p_idempotency_key;
  if found then
    if receipt.canceled_by is distinct from actor.id or receipt.order_id is distinct from p_order_id
       or receipt.product_id is distinct from p_product_id or receipt.quantity <> p_quantity
       or receipt.reason <> reason_text or receipt.force_waste <> p_force_waste then
      raise exception 'Chave já utilizada em outro cancelamento.' using errcode = '22023';
    end if;
    return pdv_private.cancellation_receipt(receipt);
  end if;

  -- Adquirir as travas na mesma ordem que o fechamento da mesa ou do balcão.
  select table_id, customer_id into ticket.table_id, ticket.customer_id
    from public.pdv_orders where id = p_order_id;
  if not found then raise exception 'Pedido inexistente.' using errcode = '22023'; end if;
  perform pdv_private.lock_account(ticket.table_id, ticket.customer_id, false);
  select * into ticket from public.pdv_orders where id = p_order_id for update;
  if not found or ticket.bill_status is distinct from 'open' or ticket.sale_id is not null
     or ticket.kitchen_status not in ('pending','preparing','ready','delivered') then
    raise exception 'Pedido indisponível para cancelamento.' using errcode = '22023';
  end if;

  -- Apenas o protótipo gravava preços do navegador. Reagrupar e precificar
  -- essas linhas no banco sem nova baixa e sem trocar o destino da cozinha.
  if ticket.idempotency_key is null then
    select * into priced from pdv_private.price_cart(pdv_private.cart(ticket.items), false);
    select jsonb_object_agg(i->>'productId', i->'goes_to_kitchen') into kitchen_flags
      from jsonb_array_elements(ticket.items) i;
    select jsonb_agg(item || jsonb_build_object('goes_to_kitchen',
        coalesce(kitchen_flags->(item->>'productId'), item->'goes_to_kitchen')) order by pos)
      into ticket.items
      from jsonb_array_elements(priced.items) with ordinality as lines(item, pos);
  end if;

  select pos - 1, item into item_index, dish
    from jsonb_array_elements(ticket.items) with ordinality as lines(item, pos)
    where item->>'productId' = p_product_id and item->'goes_to_kitchen' = 'true'::jsonb;
  qty_before := (dish->>'qty')::int;
  if qty_before is null or p_quantity > qty_before then
    raise exception 'Prato ou quantidade indisponível no pedido.' using errcode = '22023';
  end if;

  waste := p_force_waste or ticket.kitchen_status <> 'pending';
  if not waste then
    perform 1 from public.pdv_products where id = p_product_id and stock is not null for update;
    if found then
      update public.pdv_products set stock = stock + p_quantity, available = true where id = p_product_id;
      restored := true;
    end if;
  end if;

  remaining := case when qty_before = p_quantity then ticket.items - item_index
    else jsonb_set(ticket.items, array[item_index::text, 'qty'], to_jsonb(qty_before - p_quantity)) end;
  select coalesce(sum((item->>'qty')::int * (item->>'price')::numeric), 0)
    into amount from jsonb_array_elements(remaining) item;
  needs_kitchen := remaining @> '[{"goes_to_kitchen":true}]'::jsonb;

  insert into public.pdv_cancellations (
    idempotency_key, order_id, table_id, table_name, customer_id, customer_name,
    product_id, product_name, category, quantity, unit_price, origin_stage, classification,
    stock_restored, force_waste, reason, canceled_by, canceled_by_name, canceled_by_role, created_at
  ) values (
    p_idempotency_key, ticket.id, ticket.table_id, ticket.table_name, ticket.customer_id::text,
    case when ticket.customer_id is not null then ticket.table_name end,
    p_product_id, dish->>'name', dish->>'category', p_quantity, (dish->>'price')::numeric,
    ticket.kitchen_status, case when waste then 'desperdicio' else 'cancelamento' end,
    restored, p_force_waste, reason_text, actor.id, actor.name, actor.role,
    clock_timestamp()
  ) returning * into receipt;

  -- O gatilho da 003 publica o refresh também quando o pedido sai da fila pela RLS.
  if remaining = '[]'::jsonb then
    -- guard_history conclui o cancelamento lógico com autor, motivo e auditoria.
    update public.pdv_orders set items = remaining, total = 0, has_kitchen_items = false,
      bill_status = 'canceled', cancel_reason = reason_text, updated_at = receipt.created_at
      where id = ticket.id;
    if ticket.table_id is not null and not exists (
      select 1 from public.pdv_orders where table_id = ticket.table_id and bill_status = 'open'
    ) then
      update public.pdv_tables set status = 'free', updated_at = receipt.created_at where id = ticket.table_id;
    end if;
  else
    update public.pdv_orders set items = remaining, total = amount, has_kitchen_items = needs_kitchen,
      kitchen_status = case when needs_kitchen then kitchen_status else 'not_required' end,
      updated_at = receipt.created_at where id = ticket.id;
  end if;

  insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
    values (actor.id, 'cancel_dish_item', 'pdv_orders', ticket.id,
      jsonb_build_object('cancellation_id', receipt.id, 'order_id', ticket.id, 'product_id', p_product_id,
        'quantity', p_quantity, 'qty_before', qty_before, 'qty_after', qty_before - p_quantity,
        'reason', reason_text, 'origin_stage', receipt.origin_stage, 'classification', receipt.classification,
        'stock_restored', restored, 'total_lost', receipt.total_lost));
  return pdv_private.cancellation_receipt(receipt);
end;
$$;

create or replace function public.create_order(
  p_table_id text, p_items jsonb, p_idempotency_key uuid, p_note text default '', p_customer_id uuid default null
) returns public.pdv_orders language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  account_name text;
  result public.pdv_orders;
  cart jsonb;
  removed jsonb;
  priced record;
  needs_kitchen boolean;
  note_text text := btrim(coalesce(p_note, ''));
begin
  actor := pdv_private.require_actor(array['admin', 'caixa', 'atendente']);
  cart := pdv_private.cart(p_items);
  perform pdv_private.lock_request(p_idempotency_key);
  select * into result from public.pdv_orders where idempotency_key = p_idempotency_key for share;
  if found then
    -- Uma resposta perdida pode ser repetida depois de uma ou mais remoções.
    -- Conferir o carrinho enviado originalmente, mesmo se o pedido já zerou.
    select coalesce(jsonb_agg(jsonb_build_object('productId', product_id, 'qty', quantity)), '[]')
      into removed from (
        select payload->>'product_id' as product_id, 1 as quantity
          from public.pdv_audit_logs where action = 'remove_order_item_unit' and entity_id = result.id
        union all
        select product_id, quantity from public.pdv_cancellations where order_id = result.id
      ) changes;
    if result.attendant_id is distinct from actor.id or result.table_id is distinct from p_table_id
       or result.customer_id is distinct from p_customer_id
       or result.note is distinct from note_text or pdv_private.cart(result.items || removed) <> cart then
      raise exception 'Chave já utilizada em outro pedido.';
    end if;
    return result;
  end if;

  account_name := pdv_private.lock_account(p_table_id, p_customer_id, true);
  select * into priced from pdv_private.price_cart(cart, true);
  needs_kitchen := priced.items @> '[{"goes_to_kitchen":true}]'::jsonb;
  insert into public.pdv_orders (id, idempotency_key, table_id, customer_id, table_name, items, note,
    attendant_id, attendant_name, attendant, total, has_kitchen_items, kitchen_status, created_at, updated_at)
  values (gen_random_uuid()::text, p_idempotency_key, p_table_id, p_customer_id, account_name, priced.items, note_text,
    actor.id, actor.name, actor.name, priced.total, needs_kitchen,
    case when needs_kitchen then 'pending' else 'not_required' end, clock_timestamp(), clock_timestamp())
  returning * into result;
  if p_table_id is not null then
    update public.pdv_tables set status = 'occupied', updated_at = clock_timestamp() where id = p_table_id;
  end if;
  return result;
end;
$$;

revoke all on function pdv_private.protect_cancellations(), pdv_private.guard_history(),
  pdv_private.cancellation_receipt(public.pdv_cancellations) from public, anon, authenticated;
revoke all on function public.cancel_dish_item(text, text, int, text, boolean, uuid),
  public.create_order(text, jsonb, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.cancel_dish_item(text, text, int, text, boolean, uuid),
  public.create_order(text, jsonb, uuid, text, uuid) to authenticated;

commit;
