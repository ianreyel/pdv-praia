-- Onda 3. Aplicar após a 006 com o mesmo proprietário.
begin;

-- O recibo da operação fica no próprio histórico imutável, sem expor chaves no estado.
create unique index if not exists pdv_removal_key_idx
  on public.pdv_audit_logs ((payload->>'idempotency_key')) where action = 'remove_order_item_unit';
create index if not exists pdv_removal_order_idx
  on public.pdv_audit_logs (entity_id) where action = 'remove_order_item_unit';

-- A única exceção ao cancelamento administrativo é esvaziar um pedido aberto
-- de uma unidade, com a remoção já registrada pela RPC na mesma transação.
create or replace function pdv_private.guard_history()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  status_column text;
  actor public.profiles;
  allowed_changes text[];
  last_unit boolean := false;
begin
  if tg_op = 'DELETE' or tg_table_name = 'pdv_audit_logs' then
    raise exception 'Histórico imutável.' using errcode = '42501';
  end if;
  status_column := case when tg_table_name = 'pdv_sales' then 'status' else 'bill_status' end;
  if to_jsonb(new)->>status_column = 'canceled' and to_jsonb(old)->>status_column <> 'canceled' then
    allowed_changes := array[status_column, 'canceled_by', 'cancel_reason'];
    if tg_table_name = 'pdv_orders' then
      last_unit := old.bill_status = 'open' and old.sale_id is null
        and jsonb_array_length(old.items) = 1 and old.items->0->'qty' = '1'::jsonb
        and new.items = '[]'::jsonb and new.total = 0 and new.has_kitchen_items is false
        and exists (
          select 1 from public.pdv_audit_logs
          where action = 'remove_order_item_unit' and entity_id = old.id and actor_id = auth.uid()
            and payload->>'product_id' = old.items->0->>'productId' and payload->>'qty_after' = '0'
        );
    end if;
    if last_unit then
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

create or replace function public.remove_order_item_unit(
  p_order_id text, p_product_id text, p_idempotency_key uuid, p_reason text default ''
) returns public.pdv_orders language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  ticket public.pdv_orders;
  receipt public.pdv_audit_logs;
  reason_text text := btrim(coalesce(p_reason, ''), E' \t\r\n');
  priced record;
  kitchen_flags jsonb;
  item_index int;
  qty_before int;
  remaining jsonb;
  needs_kitchen boolean;
  amount numeric;
  stock_before int;
begin
  actor := pdv_private.require_actor(array['admin', 'caixa', 'atendente']);
  perform pdv_private.lock_request(p_idempotency_key);
  select * into receipt from public.pdv_audit_logs
    where action = 'remove_order_item_unit' and payload->>'idempotency_key' = p_idempotency_key::text;
  if found then
    if receipt.actor_id is distinct from actor.id or receipt.entity_id is distinct from p_order_id
       or receipt.payload->>'product_id' is distinct from p_product_id
       or receipt.payload->>'reason' is distinct from reason_text then
      raise exception 'Chave já utilizada em outra remoção.' using errcode = '22023';
    end if;
    -- Não devolver uma quantidade antiga se outro operador já avançou a comanda.
    select * into ticket from public.pdv_orders where id = p_order_id;
    return ticket;
  end if;

  -- A mesma ordem de travas do fechamento evita concorrer com a quitação
  -- ou liberar a mesa enquanto outro pedido está sendo criado.
  select table_id, customer_id into ticket.table_id, ticket.customer_id
    from public.pdv_orders where id = p_order_id;
  if not found then raise exception 'Pedido inexistente.' using errcode = '22023'; end if;
  perform pdv_private.lock_account(ticket.table_id, ticket.customer_id, false);
  select * into ticket from public.pdv_orders where id = p_order_id for update;
  if not found or ticket.bill_status is distinct from 'open' or ticket.sale_id is not null then
    raise exception 'Pedido não está aberto.' using errcode = '22023';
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

  select pos - 1, (item->>'qty')::int into item_index, qty_before
    from jsonb_array_elements(ticket.items) with ordinality as lines(item, pos)
    where item->>'productId' = p_product_id;
  if not found or qty_before is null or qty_before < 1 then
    raise exception 'Item indisponível no pedido.' using errcode = '22023';
  end if;
  remaining := case when qty_before = 1 then ticket.items - item_index
    else jsonb_set(ticket.items, array[item_index::text, 'qty'], to_jsonb(qty_before - 1)) end;
  select coalesce(sum((item->>'qty')::int * (item->>'price')::numeric), 0)
    into amount from jsonb_array_elements(remaining) item;
  needs_kitchen := remaining @> '[{"goes_to_kitchen":true}]'::jsonb;

  select stock into stock_before from public.pdv_products where id = p_product_id for update;
  if not found then raise exception 'Produto inexistente.' using errcode = '22023'; end if;
  if stock_before is not null then
    update public.pdv_products set stock = stock + 1, available = true where id = p_product_id;
  end if;

  insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
    values (actor.id, 'remove_order_item_unit', 'pdv_orders', ticket.id,
      jsonb_build_object('order_id', ticket.id, 'product_id', p_product_id, 'qty_before', qty_before,
        'qty_after', qty_before - 1, 'reason', reason_text, 'idempotency_key', p_idempotency_key));

  -- O gatilho pdv_refresh da 003 publica o UPDATE no mesmo canal do INSERT,
  -- inclusive quando a cozinha perde visibilidade do pedido pela RLS.
  if remaining = '[]'::jsonb then
    -- guard_history atribui autor, horário, kitchen_status e audita o cancelamento.
    update public.pdv_orders set items = remaining, total = 0, has_kitchen_items = false,
      bill_status = 'canceled',
      cancel_reason = coalesce(nullif(reason_text, ''), 'Remoção da última unidade do pedido.')
      where id = p_order_id returning * into ticket;
    if ticket.table_id is not null and not exists (
      select 1 from public.pdv_orders where table_id = ticket.table_id and bill_status = 'open'
    ) then
      update public.pdv_tables set status = 'free', updated_at = ticket.updated_at where id = ticket.table_id;
    end if;
  else
    update public.pdv_orders set items = remaining, total = amount, has_kitchen_items = needs_kitchen,
      kitchen_status = case when needs_kitchen then kitchen_status else 'not_required' end,
      updated_at = clock_timestamp()
      where id = p_order_id returning * into ticket;
  end if;
  return ticket;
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
    select coalesce(jsonb_agg(jsonb_build_object('productId', payload->>'product_id', 'qty', 1)), '[]')
      into removed from public.pdv_audit_logs
      where action = 'remove_order_item_unit' and entity_id = result.id;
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

revoke all on function pdv_private.guard_history() from public, anon, authenticated;
revoke all on function public.remove_order_item_unit(text, text, uuid, text),
  public.create_order(text, jsonb, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.remove_order_item_unit(text, text, uuid, text),
  public.create_order(text, jsonb, uuid, text, uuid) to authenticated;

commit;
