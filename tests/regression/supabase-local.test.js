'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const { driver } = require('../helpers/store');
const { localServer } = require('../helpers/local-server');

const root = join(__dirname, '../../supabase');
const read = file => readFileSync(join(root, file), 'utf8');

test('Supabase local encontra as migrações na raiz e aplica o seed duas vezes sem duplicar dados', async t => {
  const config = read('config.toml');
  assert.match(config, /\[db\.migrations\]\s+enabled = true/);
  assert.match(config, /\[db\.seed\]\s+enabled = true\s+sql_paths = \["\.\/seed\.sql"\]/);
  const files = readdirSync(join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort();
  assert.ok(files.length >= 6);
  for (const name of files) assert.match(name, /^\d{14}_[a-z0-9_]+\.sql$/);
  assert.equal(new Set(files.map(f => f.slice(0, 14))).size, files.length);

  const db = new PGlite({ extensions: { pgcrypto } });
  t.after(() => db.close());
  // Recorte do Auth local. Os vínculos, as migrações e o bcrypt rodam no PostgreSQL.
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema extensions;
    create extension pgcrypto with schema extensions;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create table auth.users (
      id uuid primary key, instance_id uuid, aud text, role text, email text unique,
      encrypted_password text, email_confirmed_at timestamptz, raw_app_meta_data jsonb,
      raw_user_meta_data jsonb, created_at timestamptz, updated_at timestamptz,
      confirmation_token text, recovery_token text, email_change_token_new text, email_change text,
      email_change_token_current text, phone_change text, phone_change_token text, reauthentication_token text
    );
    create table auth.identities (
      id uuid primary key default gen_random_uuid(), provider_id text, user_id uuid references auth.users,
      identity_data jsonb, provider text, created_at timestamptz, updated_at timestamptz,
      unique(provider_id, provider)
    );
    create schema realtime;
    create table realtime.messages (extension text, topic text);
    create function realtime.topic() returns text language sql as $$ select 'pdv:state'::text $$;
    create function realtime.send(jsonb, text, text, boolean) returns void language sql as $$ select $$;
  `);
  for (const file of files) await db.exec(read(join('migrations', file)));
  const seed = read('seed.sql');
  await assert.rejects(db.exec(seed), /exclusivo do Supabase local/);
  await db.exec('rollback');
  assert.equal((await db.query('select id from auth.users')).rows.length, 0);

  // Simular apenas os nomes e caminhos da instância Docker durante o seed em memória.
  await db.exec(`
    create schema local_fixture;
    create function local_fixture.current_database() returns name language sql as $$ select 'postgres'::name $$;
    create function local_fixture.current_setting(text) returns text language sql as $$
      select case $1 when 'data_directory' then '/var/lib/postgresql/data'
                     when 'config_file' then '/etc/postgresql/postgresql.conf'
                     else pg_catalog.current_setting($1) end
    $$;
    set search_path = local_fixture, pg_catalog, public;
  `);
  await db.exec(seed);
  await db.exec(seed);
  const roles = ['admin', 'atendente', 'caixa', 'cozinha'];
  const users = await db.query(`
    select p.login, p.role, u.email from public.profiles p
    join auth.users u on u.id = p.id join auth.identities i on i.user_id = u.id
    where p.active and u.email_confirmed_at is not null and u.role = 'authenticated'
      and i.provider = 'email' and i.provider_id = u.id::text and i.identity_data->>'email' = u.email
      and i.identity_data->>'sub' = u.id::text and u.encrypted_password like '$2%'
    order by p.login
  `);
  assert.deepEqual(users.rows, roles.map(role => ({ login: role, role, email: role + '@pdvpraia.local' })));
  const counts = await db.query(`
    select (select count(distinct encrypted_password)::int from auth.users) as hashes,
           (select array_agg(number order by number) from public.pdv_tables) as mesas,
           count(*)::int as produtos, count(*) filter (where goes_to_kitchen)::int as pratos,
           bool_and(goes_to_kitchen = (category = 'pratos')) as correto
    from public.pdv_products
  `);
  assert.deepEqual(counts.rows[0], { hashes: 4, mesas: [1, 2, 3, 4], produtos: 15, pratos: 5, correto: true });
});

test('Supabase local remove espaços da URL e só completa logins curtos em loopback', async () => {
  for (const [url, expected] of [
    ['http://127.0.0.1:54321', 'atendente@pdvpraia.local'],
    ['http://localhost:54321', 'atendente@pdvpraia.local'],
    ['https://test.invalid', 'atendente']
  ]) {
    const d = driver('atendente', { SUPABASE_URL: ' ' + url + ' ', SUPABASE_ANON_KEY: 'test' });
    let endpoint;
    d.window.supabase.createClient = value => { endpoint = value; return d.client; };
    await d.store.login(' Atendente ', 'fixture');
    assert.equal(endpoint, url);
    assert.deepEqual(d.calls[0], ['login', expected]);
    await d.store.login(' Usuario@Example.org ', 'fixture');
    assert.deepEqual(d.calls.filter(([op]) => op === 'login').at(-1), ['login', 'usuario@example.org']);
  }
});

test('a CSP permite a API e o Realtime locais somente em desenvolvimento', async t => {
  const previous = process.env.NODE_ENV;
  try {
    for (const mode of ['development', 'production']) {
      process.env.NODE_ENV = mode;
      const app = await localServer(t, { users: [], tables: [], products: [], sales: [], orders: [] });
      const page = await app.request('/');
      const connect = page.headers.get('content-security-policy').split('; ').find(s => s.startsWith('connect-src '));
      await page.text();
      for (const host of ['127.0.0.1', 'localhost']) {
        for (const protocol of ['http', 'ws']) {
          assert.equal(connect.split(' ').includes(protocol + '://' + host + ':54321'), mode === 'development');
        }
      }
    }
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});
