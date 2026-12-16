-- Onda 2 (R4 e R5). Aplicar após a 004 com o mesmo proprietário.
begin;

create table if not exists public.pdv_customers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (name ~ '[^[:space:]]'),
  phone text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.pdv_customers enable row level security;
revoke all on public.pdv_customers from public, anon, authenticated;
grant select, insert (name, phone) on public.pdv_customers to authenticated;

drop policy if exists customers_read on public.pdv_customers;
create policy customers_read on public.pdv_customers for select to authenticated
  using ((select auth.uid()) is not null and (select pdv_private.get_my_role()) in ('atendente', 'caixa', 'admin'));
drop policy if exists customers_create on public.pdv_customers;
create policy customers_create on public.pdv_customers for insert to authenticated
  with check ((select auth.uid()) is not null and (select pdv_private.get_my_role()) in ('atendente', 'caixa', 'admin'));

create or replace trigger pdv_refresh after insert or update or delete on public.pdv_customers
  for each statement execute function pdv_private.notify_pdv_state();

-- Uma conta corresponde a uma mesa ou a um cliente, nunca aos dois.
-- table_name preserva o nome exibido no pedido. O telefone fica apenas no cadastro.
alter table public.pdv_orders
  alter column table_id drop not null,
  add column if not exists customer_id uuid references public.pdv_customers(id) on delete restrict,
  drop constraint if exists pdv_orders_account_check,
  add constraint pdv_orders_account_check check (
    (table_id is not null or customer_id is not null) and (table_id is null or customer_id is null)
  );
create index if not exists pdv_orders_customer_open_idx on public.pdv_orders (customer_id, created_at, id)
  where bill_status = 'open' and customer_id is not null;

-- As parcelas herdam a RLS e a imutabilidade da venda. NULL identifica vendas antigas.
alter table public.pdv_sales
  alter column table_id drop not null,
  add column if not exists customer_id uuid references public.pdv_customers(id) on delete restrict,
  add column if not exists payments jsonb,
  drop constraint if exists pdv_sales_account_check,
  add constraint pdv_sales_account_check check (
    (table_id is not null or customer_id is not null) and (table_id is null or customer_id is null)
  );

-- Pedidos e fechamentos travam a mesma conta. A inativação bloqueia novos pedidos,
-- mas permite que o caixa ainda quite o saldo de uma conta aberta.
create or replace function pdv_private.lock_account(p_table_id text, p_customer_id uuid, p_opening boolean)
returns text language plpgsql set search_path = '' as $$
declare
  account_name text;
begin
  if (p_table_id is null) = (p_customer_id is null) then
    raise exception 'Informe uma mesa ou um cliente.' using errcode = '22023';
  end if;
  if p_table_id is not null then
    select name into account_name from public.pdv_tables where id = p_table_id for update;
    if not found then raise exception 'Mesa inexistente.' using errcode = '22023'; end if;
  else
    select name into account_name from public.pdv_customers
      where id = p_customer_id and (active or not p_opening) for update;
    if not found then raise exception 'Cliente inexistente ou inativo.' using errcode = '22023'; end if;
  end if;
  return account_name;
end;
$$;

-- Trocar a assinatura em uma transação para não criar duas opções ambíguas no PostgREST.
-- O parâmetro opcional preserva as chamadas atuais por mesa.
drop function if exists public.create_order(text, jsonb, uuid, text);
create or replace function public.create_order(
  p_table_id text, p_items jsonb, p_idempotency_key uuid, p_note text default '', p_customer_id uuid default null
) returns public.pdv_orders language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles;
  account_name text;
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
       or result.customer_id is distinct from p_customer_id
       or result.note is distinct from note_text or pdv_private.cart(result.items) <> cart then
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

-- A entrada informa apenas o método e o valor recebido. Calcular em numeric
-- para que nenhum arredondamento encubra a falta de um centavo.
create or replace function pdv_private.settle_payments(p_payments jsonb, p_total numeric)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare
  line jsonb;
  paid numeric;
  digital numeric := 0;
  cash numeric := 0;
  result jsonb;
begin
  if p_total is null or p_total not between 0 and 99999999.99 or p_total <> round(p_total, 2)
     or jsonb_typeof(p_payments) is distinct from 'array' or p_payments = '[]'::jsonb then
    raise exception 'Pagamento inválido.' using errcode = '22023';
  end if;
  for line in select value from jsonb_array_elements(p_payments) loop
    if coalesce(line->>'method', '') not in ('pix', 'dinheiro', 'cartao')
       or jsonb_typeof(line->'amount_paid') is distinct from 'number' then
      raise exception 'Parcela inválida.' using errcode = '22023';
    end if;
    paid := (line->>'amount_paid')::numeric;
    if paid <= 0 or paid > 99999999.99 or paid <> round(paid, 2) then
      raise exception 'Valor de parcela inválido.' using errcode = '22023';
    end if;
    if line->>'method' = 'dinheiro' then
      cash := cash + paid;
    else
      digital := digital + paid;
    end if;
  end loop;
  if digital > p_total then
    raise exception 'Pix e cartão excedem o total.' using errcode = '22023';
  end if;
  if cash + digital < p_total then
    raise exception 'Pagamento insuficiente.' using errcode = '22023';
  end if;

  -- Reservar Pix e cartão integralmente. Nas parcelas em dinheiro, descontar
  -- o dinheiro já recebido antes de atribuir troco, mantendo a ordem do recibo.
  with parts as (
    select pos, item->>'method' as method, (item->>'amount_paid')::numeric as amount_paid
    from jsonb_array_elements(p_payments) with ordinality as lines(item, pos)
  ), allocated as (
    select *, case when method <> 'dinheiro' then amount_paid
      else least(amount_paid, greatest(0, p_total - digital - coalesce(
        sum(amount_paid) filter (where method = 'dinheiro')
          over (order by pos rows between unbounded preceding and 1 preceding), 0)))
      end as amount_applied
    from parts
  )
  select jsonb_agg(jsonb_build_object('method', method, 'amount_paid', amount_paid,
      'amount_applied', amount_applied, 'change_amount', amount_paid - amount_applied) order by pos)
    into result from allocated;
  return result;
end;
$$;

-- O caixa antigo informa só o método e quita o total calculado no servidor.
-- A nova RPC exige a lista de parcelas. Ambas seguem a mesma transação.
create or replace function pdv_private.post_sale(
  p_table_id text, p_customer_id uuid, p_payments jsonb, p_method text, p_idempotency_key uuid
) returns public.pdv_sales language plpgsql set search_path = '' as $$
declare
  actor public.profiles;
  account_name text;
  result public.pdv_sales;
  ticket public.pdv_orders;
  priced record;
  kitchen_flags jsonb;
  shift uuid;
  amount numeric := 0;
  orders_count int := 0;
  sale_items jsonb := '[]';
  parts jsonb;
  method_label text;
begin
  actor := pdv_private.require_actor(array['admin', 'caixa']);
  if (p_payments is null) = (p_method is null) or p_method not in ('pix', 'dinheiro', 'cartao') then
    raise exception 'Forma de pagamento inválida.' using errcode = '22023';
  end if;
  perform pdv_private.lock_request(p_idempotency_key);
  select * into result from public.pdv_sales where idempotency_key = p_idempotency_key;
  if found then
    if result.closed_by is distinct from actor.id or result.table_id is distinct from p_table_id
       or result.customer_id is distinct from p_customer_id then
      raise exception 'Chave já utilizada em outro fechamento.';
    end if;
    if actor.role = 'caixa' and not exists (
      select 1 from public.pdv_shifts where id = result.shift_id and closed_at is null
    ) then
      raise exception 'Venda de turno encerrado.' using errcode = '42501';
    end if;
    -- Comparar o recibo original antes de consultar pedidos de uma nova conta.
    if p_method is not null then
      if result.payment_method <> p_method or (result.payments is not null and
         (jsonb_array_length(result.payments) <> 1 or (result.payments->0->>'amount_paid')::numeric <> result.total)) then
        raise exception 'Chave já utilizada em outro fechamento.';
      end if;
    elsif pdv_private.settle_payments(p_payments, result.total) is distinct from result.payments then
      raise exception 'Chave já utilizada em outro fechamento.';
    end if;
    return result;
  end if;

  account_name := pdv_private.lock_account(p_table_id, p_customer_id, false);
  for ticket in
    select * from public.pdv_orders where bill_status = 'open'
      and (table_id = p_table_id or customer_id = p_customer_id)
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
  if orders_count = 0 then raise exception 'Conta sem pedidos abertos.'; end if;
  if amount not between 0 and 99999999.99 then raise exception 'Total inválido.'; end if;

  if p_method is null then
    parts := pdv_private.settle_payments(p_payments, amount);
    select case when count(distinct i->>'method') > 1 then 'misto' else min(i->>'method') end
      into method_label from jsonb_array_elements(parts) i;
  else
    method_label := p_method;
    parts := jsonb_build_array(jsonb_build_object('method', p_method, 'amount_paid', amount,
      'amount_applied', amount, 'change_amount', 0));
  end if;

  -- A trava do turno é a mesma usada em close_shift.
  lock table public.pdv_shifts in share row exclusive mode;
  select id into shift from public.pdv_shifts where closed_at is null;
  if not found then
    insert into public.pdv_shifts (opened_at) values (clock_timestamp()) returning id into shift;
  end if;

  insert into public.pdv_sales (id, idempotency_key, table_id, customer_id, table_name, payment_method,
    payments, total, order_count, items, closed_by, shift_id, closed_at)
  values (gen_random_uuid()::text, p_idempotency_key, p_table_id, p_customer_id, account_name, method_label,
    parts, amount, orders_count, sale_items, actor.id, shift, clock_timestamp())
  returning * into result;
  update public.pdv_orders set bill_status = 'closed',
    kitchen_status = case when has_kitchen_items then 'delivered' else 'not_required' end,
    sale_id = result.id, updated_at = result.closed_at
    where bill_status = 'open' and (table_id = p_table_id or customer_id = p_customer_id);
  if p_table_id is not null then
    update public.pdv_tables set status = 'free', updated_at = result.closed_at where id = p_table_id;
  end if;
  insert into public.pdv_audit_logs (actor_id, action, entity, entity_id, payload)
    values (actor.id, case when p_customer_id is null then 'close_table' else 'close_account' end,
      'pdv_sales', result.id,
      jsonb_build_object('table_id', p_table_id, 'customer_id', p_customer_id, 'shift_id', shift,
        'total', amount, 'order_count', orders_count, 'payment_method', method_label, 'payments', parts));
  return result;
end;
$$;

create or replace function public.close_table(p_table_id text, p_payment_method text, p_idempotency_key uuid)
returns public.pdv_sales language sql security definer set search_path = '' as $$
  select * from pdv_private.post_sale(p_table_id, null, null, p_payment_method, p_idempotency_key)
$$;

create or replace function public.close_account(
  p_table_id text, p_customer_id uuid, p_payments jsonb, p_idempotency_key uuid
) returns public.pdv_sales language sql security definer set search_path = '' as $$
  select * from pdv_private.post_sale(p_table_id, p_customer_id, p_payments, null, p_idempotency_key)
$$;

revoke all on function pdv_private.lock_account(text, uuid, boolean),
  pdv_private.settle_payments(jsonb, numeric), pdv_private.post_sale(text, uuid, jsonb, text, uuid)
  from public, anon, authenticated;
revoke all on function public.create_order(text, jsonb, uuid, text, uuid),
  public.close_table(text, text, uuid), public.close_account(text, uuid, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.create_order(text, jsonb, uuid, text, uuid),
  public.close_table(text, text, uuid), public.close_account(text, uuid, jsonb, uuid) to authenticated;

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
    'customers', (select jsonb_agg(to_jsonb(c) order by c.name, c.id) from public.pdv_customers c),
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
