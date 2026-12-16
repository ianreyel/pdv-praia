-- C4. Executar após a 002 em um projeto com Supabase Realtime.
begin;

-- Uma leitura sob RLS, com o mesmo snapshot para mesa, pedidos, turno e vendas.
-- Um perfil desativado ou ausente produz NULL, inclusive com JWT ainda válido.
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
    'orders', (select jsonb_agg(to_jsonb(o) - 'idempotency_key' order by o.created_at, o.id)
               from public.pdv_orders o where o.bill_status = 'open'),
    'shift', (select to_jsonb(s) from current_shift s),
    'sales', (select jsonb_agg(to_jsonb(v) - 'idempotency_key' order by v.closed_at desc, v.id)
              from public.pdv_sales v join current_shift s on s.id = v.shift_id
              where v.status = 'completed')
  )
  from public.profiles me where me.id = (select auth.uid()) and me.active
$$;
revoke all on function public.get_pdv_state() from public, anon, authenticated;
grant execute on function public.get_pdv_state() to authenticated;

-- Um aviso sem dados também atualiza quem perdeu visibilidade da linha pela RLS
-- (por exemplo, a cozinha quando o caixa fecha uma mesa).
drop policy if exists pdv_receive_refresh on realtime.messages;
create policy pdv_receive_refresh on realtime.messages for select to authenticated
  using (
    (select auth.uid()) is not null
    and (select pdv_private.get_my_role()) is not null
    and (select realtime.topic()) = 'pdv:state'
    and topic = 'pdv:state'
    and extension = 'broadcast'
  );

create or replace function pdv_private.notify_pdv_state()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send('{}'::jsonb, 'refresh', 'pdv:state', true);
  return null;
end;
$$;
revoke all on function pdv_private.notify_pdv_state() from public, anon, authenticated;

create or replace trigger pdv_refresh after insert or update or delete on public.profiles
  for each statement execute function pdv_private.notify_pdv_state();
create or replace trigger pdv_refresh after insert or update or delete on public.pdv_tables
  for each statement execute function pdv_private.notify_pdv_state();
create or replace trigger pdv_refresh after insert or update or delete on public.pdv_products
  for each statement execute function pdv_private.notify_pdv_state();
create or replace trigger pdv_refresh after insert or update or delete on public.pdv_orders
  for each statement execute function pdv_private.notify_pdv_state();
create or replace trigger pdv_refresh after insert or update or delete on public.pdv_sales
  for each statement execute function pdv_private.notify_pdv_state();
create or replace trigger pdv_refresh after insert or update or delete on public.pdv_shifts
  for each statement execute function pdv_private.notify_pdv_state();

commit;
