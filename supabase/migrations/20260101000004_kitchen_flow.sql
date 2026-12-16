-- Onda 1 (R1 e R2). Aplicar após a 003, com o mesmo proprietário.
begin;

-- Inicializar o catálogo uma única vez. Reaplicar não altera a escolha do admin.
alter table public.pdv_products add column if not exists goes_to_kitchen boolean;
update public.pdv_products set goes_to_kitchen = (category = 'pratos')
  where goes_to_kitchen is null;
alter table public.pdv_products
  alter column goes_to_kitchen set default false,
  alter column goes_to_kitchen set not null;

-- Pedidos fechados ou cancelados antes da 004 ficam intactos, sem inferir seu preparo.
alter table public.pdv_orders add column if not exists has_kitchen_items boolean;
with snapshots as (
  select o.id, coalesce(jsonb_agg(
    i.item || jsonb_build_object('goes_to_kitchen',
      coalesce(p.goes_to_kitchen, i.item->>'category' = 'pratos', false))
    order by i.pos) filter (where i.pos is not null), '[]'::jsonb) as items
  from public.pdv_orders o
  left join lateral jsonb_array_elements(o.items) with ordinality i(item, pos) on true
  left join public.pdv_products p on p.id = i.item->>'productId'
  where o.bill_status = 'open' and o.has_kitchen_items is null
  group by o.id
), classified as (
  select id, items, items @> '[{"goes_to_kitchen":true}]'::jsonb as needs_kitchen from snapshots
)
update public.pdv_orders o
set items = c.items, has_kitchen_items = c.needs_kitchen,
    kitchen_status = case when c.needs_kitchen then o.kitchen_status else 'not_required' end
from classified c where o.id = c.id;

alter policy orders_read on public.pdv_orders
  using ((select auth.uid()) is not null and (
    (select pdv_private.get_my_role()) in ('admin', 'caixa', 'atendente')
    or ((select pdv_private.get_my_role()) = 'cozinha' and has_kitchen_items
        and bill_status = 'open' and kitchen_status in ('pending', 'preparing', 'ready'))
  ));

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
      'category', product.category, 'price', product.price, 'qty', qty::int,
      'goes_to_kitchen', product.goes_to_kitchen);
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
  needs_kitchen boolean;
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
  needs_kitchen := priced.items @> '[{"goes_to_kitchen":true}]'::jsonb;
  insert into public.pdv_orders (id, idempotency_key, table_id, table_name, items, note,
    attendant_id, attendant_name, attendant, total, has_kitchen_items, kitchen_status, created_at, updated_at)
  values (gen_random_uuid()::text, p_idempotency_key, desk.id, desk.name, priced.items, note_text,
    actor.id, actor.name, actor.name, priced.total, needs_kitchen,
    case when needs_kitchen then 'pending' else 'not_required' end, clock_timestamp(), clock_timestamp())
  returning * into result;
  update public.pdv_tables set status = 'occupied', updated_at = clock_timestamp() where id = desk.id;
  return result;
end;
$$;

-- Projetar apenas os itens da cozinha nas respostas, sem alterar a conta armazenada.
create or replace function pdv_private.kitchen_items(items jsonb)
returns jsonb language sql immutable strict set search_path = '' as $$
  select jsonb_path_query_array(items, '$[*] ? (@.goes_to_kitchen == true)')
$$;
revoke all on function pdv_private.kitchen_items(jsonb) from public, anon, authenticated;
grant execute on function pdv_private.kitchen_items(jsonb) to authenticated;

create or replace function public.update_kitchen_status(p_order_id text, p_kitchen_status text)
returns public.pdv_orders language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  result public.pdv_orders;
begin
  if p_kitchen_status = 'delivered' then
    actor := pdv_private.require_actor(array['admin', 'atendente', 'caixa']);
  else
    actor := pdv_private.require_actor(array['admin', 'cozinha']);
  end if;

  update public.pdv_orders set kitchen_status = p_kitchen_status, updated_at = clock_timestamp()
  where id = p_order_id and bill_status = 'open' and has_kitchen_items and (
    (kitchen_status = 'pending' and p_kitchen_status = 'preparing') or
    (kitchen_status = 'preparing' and p_kitchen_status = 'ready') or
    (kitchen_status = 'ready' and p_kitchen_status = 'delivered')
  ) returning * into result;
  if not found then raise exception 'Pedido indisponível ou transição inválida.'; end if;

  -- A 003 já enviou refresh. Antecipar a releitura sem publicar dados do pedido.
  if result.kitchen_status = 'ready' then
    perform realtime.send('{}'::jsonb, 'order_ready', 'pdv:state', true);
  end if;
  if actor.role = 'cozinha' then
    result.items := pdv_private.kitchen_items(result.items);
  end if;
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
  kitchen_flags jsonb;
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
      -- O preço do protótipo precisa de recálculo. O preparo já foi definido na migração.
      -- Associar por produto, pois o carrinho agrupa e ordena os itens.
      select jsonb_object_agg(i->>'productId', i->'goes_to_kitchen') into kitchen_flags
        from jsonb_array_elements(ticket.items) i;
      select jsonb_agg(item || jsonb_build_object('goes_to_kitchen',
          coalesce(kitchen_flags->(item->>'productId'), item->'goes_to_kitchen')) order by pos)
        into ticket.items
        from jsonb_array_elements(priced.items) with ordinality as lines(item, pos);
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
  update public.pdv_orders set bill_status = 'closed',
    kitchen_status = case when has_kitchen_items then 'delivered' else 'not_required' end,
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

revoke all on function pdv_private.price_cart(jsonb, boolean) from public, anon, authenticated;
revoke all on function public.create_order(text, jsonb, uuid, text),
  public.update_kitchen_status(text, text), public.close_table(text, text, uuid) from public, anon, authenticated;
grant execute on function public.create_order(text, jsonb, uuid, text),
  public.update_kitchen_status(text, text), public.close_table(text, text, uuid) to authenticated;

create or replace function public.get_pdv_state()
returns jsonb language sql stable security invoker set search_path = '' as $$
  with current_shift as (
    select id, opened_at from public.pdv_shifts
    where closed_at is null and opened_at <= now()
  )
  select jsonb_build_object(
    'user', to_jsonb(me),
    'users', (select jsonb_agg(to_jsonb(p) order by p.name, p.id) from public.profiles p),
    'tables', (select jsonb_agg(to_jsonb(t) order by t.number, t.id) from public.pdv_tables t),
    'products', (select jsonb_agg(to_jsonb(p) order by p.name, p.id) from public.pdv_products p),
    'orders', (
      select jsonb_agg(
        (to_jsonb(o) - 'idempotency_key') ||
        case when me.role = 'cozinha' then jsonb_build_object('items', pdv_private.kitchen_items(o.items))
             else '{}'::jsonb end
        order by o.created_at, o.id)
      from public.pdv_orders o where o.bill_status = 'open'
    ),
    'shift', (select to_jsonb(s) from current_shift s),
    'sales', (select jsonb_agg(to_jsonb(v) - 'idempotency_key' order by v.closed_at desc, v.id)
              from public.pdv_sales v join current_shift s on s.id = v.shift_id
              where v.status = 'completed')
  )
  from public.profiles me where me.id = (select auth.uid()) and me.active
$$;
revoke all on function public.get_pdv_state() from public, anon, authenticated;
grant execute on function public.get_pdv_state() to authenticated;

commit;
