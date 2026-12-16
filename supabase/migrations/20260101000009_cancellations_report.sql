-- Onda 4 (R12). O relatório lê apenas o histórico imutável da 008.
begin;

create or replace function public.get_cancellations_report(
  p_start_date date, p_end_date date, p_classification text default 'all', p_product_id text default null
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  result jsonb;
begin
  if auth.uid() is null or pdv_private.get_my_role() is distinct from 'admin' then
    raise exception 'Acesso negado.' using errcode = '42501';
  end if;
  if p_start_date is null or p_end_date is null or not isfinite(p_start_date)
     or not isfinite(p_end_date) or p_end_date < p_start_date
     or p_classification is null or p_classification not in ('all', 'cancelamento', 'desperdicio') then
    raise exception 'Período ou classificação inválidos.' using errcode = '22023';
  end if;

  with selected as (
    select id, order_id, table_id, table_name, customer_id, customer_name, product_id, product_name,
           category, quantity, unit_price, total_lost, origin_stage, classification, stock_restored,
           reason, canceled_by, canceled_by_name, canceled_by_role, created_at
    from public.pdv_cancellations
    where created_at >= (p_start_date::timestamp at time zone 'America/Sao_Paulo')
      and created_at < ((p_end_date + 1)::timestamp at time zone 'America/Sao_Paulo')
      and (p_classification = 'all' or classification = p_classification)
      and (p_product_id is null or product_id = p_product_id)
  ), products as (
    select product_id, (array_agg(product_name order by created_at desc, id desc))[1] as product_name,
           sum(quantity) as quantity, sum(total_lost) as total_lost
    from selected group by product_id
  )
  select jsonb_build_object(
    'summary', jsonb_build_object(
      'cancelamento', jsonb_build_object(
        'quantity', coalesce(sum(quantity) filter (where classification = 'cancelamento'), 0),
        'total', coalesce(sum(total_lost) filter (where classification = 'cancelamento'), 0)),
      'desperdicio', jsonb_build_object(
        'quantity', coalesce(sum(quantity) filter (where classification = 'desperdicio'), 0),
        'total', coalesce(sum(total_lost) filter (where classification = 'desperdicio'), 0))
    ),
    'ranking', coalesce((select jsonb_agg(to_jsonb(p) order by p.quantity desc, p.total_lost desc, p.product_id)
                         from products p), '[]'::jsonb),
    'cancellations', coalesce(jsonb_agg(to_jsonb(s) order by s.created_at desc, s.id desc), '[]'::jsonb)
  ) into result from selected s;
  return result;
end;
$$;

revoke all on function public.get_cancellations_report(date, date, text, text) from public, anon, authenticated;
grant execute on function public.get_cancellations_report(date, date, text, text) to authenticated;

commit;
