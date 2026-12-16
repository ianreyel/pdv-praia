-- Dados descartáveis para o Supabase CLI local. Nunca publicar estas contas.
begin;

do $$
declare
  account record;
  address text;
  metadata jsonb;
begin
  -- Falhar antes de qualquer gravação fora da configuração do Docker local.
  if current_database() <> 'postgres'
     or current_setting('data_directory') <> '/var/lib/postgresql/data'
     or current_setting('config_file') <> '/etc/postgresql/postgresql.conf'
     or nullif(current_setting('app.settings.api_url', true), '') is not null then
    raise exception 'Seed exclusivo do Supabase local em Docker.';
  end if;

  for account in
    select * from (values
      ('d75e0a11-531e-4f28-a000-000000000001'::uuid, 'admin', 'Administrador'),
      ('d75e0a11-531e-4f28-a000-000000000002'::uuid, 'caixa', 'Caixa'),
      ('d75e0a11-531e-4f28-a000-000000000003'::uuid, 'atendente', 'Atendente'),
      ('d75e0a11-531e-4f28-a000-000000000004'::uuid, 'cozinha', 'Cozinha')
    ) as accounts(id, login, display_name)
  loop
    address := account.login || '@pdvpraia.local';
    metadata := jsonb_build_object('sub', account.id::text, 'email', address,
                                   'email_verified', true, 'phone_verified', false);
    if exists (select 1 from auth.users where id = account.id and email is distinct from address) then
      raise exception 'UUID de teste já atribuído a outra conta.';
    end if;

    insert into auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, recovery_token, email_change_token_new, email_change,
      email_change_token_current, phone_change, phone_change_token, reauthentication_token
    ) values (
      '00000000-0000-0000-0000-000000000000', account.id, 'authenticated', 'authenticated',
      address, extensions.crypt('PraiaLocal!26', extensions.gen_salt('bf', 10)), now(),
      '{"provider":"email","providers":["email"]}'::jsonb, metadata, now(), now(),
      '', '', '', '', '', '', '', ''
    ) on conflict (id) do nothing;

    insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
    values (account.id::text, account.id, metadata, 'email', now(), now())
    on conflict (provider_id, provider) do nothing;

    insert into public.profiles (id, login, name, role, active)
    values (account.id, account.login, account.display_name, account.login, true)
    on conflict (id) do nothing;
  end loop;
end
$$;

insert into public.pdv_tables (id, number, name, status) values
  ('mesa-1', 1, 'Mesa 1', 'free'),
  ('mesa-2', 2, 'Mesa 2', 'free'),
  ('mesa-3', 3, 'Mesa 3', 'free'),
  ('mesa-4', 4, 'Mesa 4', 'free')
on conflict (id) do nothing;

insert into public.pdv_products (id, category, name, price, available, stock, goes_to_kitchen) values
  ('p-peixe-1', 'peixes', 'Peixe 1', 25.00, true, null, false),
  ('p-peixe-2', 'peixes', 'Peixe 2', 30.00, true, null, false),
  ('p-peixe-3', 'peixes', 'Peixe 3', 35.00, true, null, false),
  ('p-peixe-4', 'peixes', 'Peixe 4', 25.00, true, null, false),
  ('p-prato-1', 'pratos', 'Prato 1', 35.00, true, null, true),
  ('p-prato-2', 'pratos', 'Prato 2', 40.00, true, null, true),
  ('p-prato-3', 'pratos', 'Prato 3', 45.00, true, null, true),
  ('p-prato-4', 'pratos', 'Prato 4', 50.00, true, null, true),
  ('p-prato-5', 'pratos', 'Prato 5', 55.00, true, null, true),
  ('p-bebida-1', 'bebidas', 'Bebida 1', 8.00, true, null, false),
  ('p-bebida-2', 'bebidas', 'Bebida 2', 10.00, true, null, false),
  ('p-bebida-3', 'bebidas', 'Bebida 3', 12.00, true, null, false),
  ('p-drink-1', 'drinks', 'Drink 1', 20.00, true, null, false),
  ('p-drink-2', 'drinks', 'Drink 2', 25.00, true, null, false),
  ('p-drink-3', 'drinks', 'Drink 3', 28.00, true, null, false)
on conflict (id) do nothing;

commit;
