-- Onda 2 (R6). Aplicar após a 005.
begin;

create index if not exists pdv_sales_completed_at_idx on public.pdv_sales (closed_at, id)
  where status = 'completed';

create or replace function public.get_admin_sales_report(
  p_start_date date, p_end_date date, p_product_id text default null,
  p_payment_method text default null, p_category text default null
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  result jsonb;
begin
  -- O caixa tem leitura parcial de vendas, mas não pode consultar o relatório.
  if auth.uid() is null or pdv_private.get_my_role() is distinct from 'admin' then
    raise exception 'Acesso negado.' using errcode = '42501';
  end if;
  if p_start_date is null or p_end_date is null or not isfinite(p_start_date)
     or not isfinite(p_end_date) or p_end_date < p_start_date
     or p_payment_method not in ('pix', 'cartao', 'dinheiro') then
    raise exception 'Período ou forma de pagamento inválidos.' using errcode = '22023';
  end if;

  -- Somar parcelas antes de expandir os itens evita multiplicar valores e quantidades.
  -- Para vendas antigas, o total integral pertence ao único método registrado.
  with sales as (
    select s.id, s.closed_at, s.items, p.pix, p.cartao, p.dinheiro
    from public.pdv_sales s
    cross join lateral (
      select coalesce(sum(amount_applied) filter (where method = 'pix'), 0) as pix,
             coalesce(sum(amount_applied) filter (where method = 'cartao'), 0) as cartao,
             coalesce(sum(amount_applied) filter (where method = 'dinheiro'), 0) as dinheiro
      from jsonb_to_recordset(coalesce(s.payments, jsonb_build_array(
        jsonb_build_object('method', s.payment_method, 'amount_applied', s.total)
      ))) as parts(method text, amount_applied numeric)
    ) p
    where s.status = 'completed'
      and s.closed_at >= (p_start_date::timestamp at time zone 'America/Sao_Paulo')
      and s.closed_at < ((p_end_date + 1)::timestamp at time zone 'America/Sao_Paulo')
      and (p_payment_method is null or case p_payment_method
        when 'pix' then p.pix when 'cartao' then p.cartao else p.dinheiro end > 0)
  ), lines as (
    select s.id, s.closed_at, s.pix, s.cartao, s.dinheiro, i.pos,
           i.item->>'productId' as product_id, i.item->>'name' as name,
           i.item->>'category' as category, (i.item->>'qty')::numeric as qty,
           coalesce((i.item->>'price')::numeric * (i.item->>'qty')::numeric, 0) as price
    from sales s
    left join lateral jsonb_array_elements(s.items) with ordinality i(item, pos) on true
  ), cumulative as (
    select *, sum(price) over (partition by id order by pos) as running,
           sum(price) over (partition by id) as subtotal
    from lines
  ), pix_split as (
    -- O saldo sem itens de uma venda legada entra no faturamento, sem produto fictício.
    select *, case when subtotal > 0 then round(running * (pix + cartao + dinheiro) / subtotal, 2)
                   else pix + cartao + dinheiro end as net_to_date,
           case when subtotal > 0 then round(running * pix / subtotal, 2) else pix end as pix_to_date
    from cumulative
  ), card_split as (
    -- Ratear o saldo após Pix. Arredondar os acumulados e tirar a diferença
    -- conserva os centavos de cada método mesmo para muitas linhas pequenas.
    select *, coalesce(round((net_to_date - pix_to_date) * cartao /
             nullif(cartao + dinheiro, 0), 2), 0) as card_to_date
    from pix_split
  ), allocated as (
    select *, net_to_date - lag(net_to_date, 1, 0) over w as line_total,
           pix_to_date - lag(pix_to_date, 1, 0) over w as line_pix,
           card_to_date - lag(card_to_date, 1, 0) over w as line_card
    from card_split window w as (partition by id order by pos)
  ), selected as (
    -- Aplicar os filtros depois do rateio para preservar a parcela original de cada item.
    select id, closed_at, pos, product_id, name, qty,
           case when p_payment_method is null or p_payment_method = 'pix' then line_pix else 0 end as pix,
           case when p_payment_method is null or p_payment_method = 'cartao' then line_card else 0 end as cartao,
           case when p_payment_method is null or p_payment_method = 'dinheiro'
                then line_total - line_pix - line_card else 0 end as dinheiro
    from allocated
    where (p_product_id is null or product_id = p_product_id)
      and (p_category is null or category = p_category)
  ), products as (
    select product_id, (array_agg(name order by closed_at desc, id desc, pos desc))[1] as name,
           sum(qty) as qty, sum(pix + cartao + dinheiro) as total
    from selected where product_id is not null group by product_id
  ), receipts as (
    select id, sum(pix + cartao + dinheiro) as filtered_total from selected group by id
  )
  select jsonb_build_object(
    'total', coalesce(sum(pix + cartao + dinheiro), 0),
    'by_method', jsonb_build_object('pix', coalesce(sum(pix), 0),
      'cartao', coalesce(sum(cartao), 0), 'dinheiro', coalesce(sum(dinheiro), 0)),
    'products', coalesce((select jsonb_agg(to_jsonb(p) order by p.qty desc, p.total desc, p.product_id)
                          from products p), '[]'::jsonb),
    'sales', coalesce((select jsonb_agg((to_jsonb(s) - 'idempotency_key') ||
                        jsonb_build_object('filtered_total', r.filtered_total) order by s.closed_at desc, s.id)
                       from receipts r join public.pdv_sales s on s.id = r.id), '[]'::jsonb)
  ) into result from selected;
  return result;
end;
$$;

revoke all on function public.get_admin_sales_report(date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.get_admin_sales_report(date, date, text, text, text) to authenticated;

commit;
