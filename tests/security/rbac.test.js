'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

const db = new PGlite();
const migration = readFileSync(join(__dirname, '../../supabase/migrations/20260101000001_auth_rbac_rls.sql'), 'utf8');
const seed = readFileSync(join(__dirname, '../../supabase/schema.sql'), 'utf8');
const roles = ['admin', 'atendente', 'caixa', 'cozinha'];
const users = new Map();
const tables = ['profiles', 'pdv_tables', 'pdv_products', 'pdv_orders', 'pdv_sales', 'pdv_shifts'];

test.after(() => db.close());
test.before(async () => {
  // Somente a identidade fornecida pelo Supabase é simulada. RLS e grants
  // são executados pelo PostgreSQL com papéis sem privilégios de proprietário.
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
  `);
  await db.exec(migration);
  await db.exec(seed);

  for (const login of [...roles, 'inativo', 'sem_perfil']) {
    const id = randomUUID();
    users.set(login, id);
    await db.query('insert into auth.users values ($1)', [id]);
    if (login !== 'sem_perfil') {
      await db.query(`insert into profiles (id, login, name, role, active)
                      values ($1, $2, $2, $3, $4)`,
        [id, login, login === 'inativo' ? 'admin' : login, login !== 'inativo']);
    }
  }

  await db.exec(`
    insert into pdv_orders (id, table_id, table_name, items, kitchen_status, bill_status) values
      ('1', 'mesa-1', 'M', '[]', 'pending', 'open'),
      ('2', 'mesa-1', 'M', '[]', 'preparing', 'open'),
      ('3', 'mesa-1', 'M', '[]', 'ready', 'open'),
      ('4', 'mesa-1', 'M', '[]', 'delivered', 'open'),
      ('5', 'mesa-1', 'M', '[]', 'canceled', 'open'),
      ('6', 'mesa-1', 'M', '[]', 'ready', 'closed'),
      ('7', 'mesa-1', 'M', '[]', 'pending', 'canceled');
    insert into pdv_shifts (closed_at) values (now()), (null);
    insert into pdv_sales (id, shift_id, table_id, table_name, items, payment_method)
      select case when closed_at is null then 'atual' else 'anterior' end,
             id, 'mesa-1', 'M', '[]', 'pix' from pdv_shifts;
    insert into pdv_sales (id, table_id, table_name, items, payment_method)
      values ('legado', 'mesa-1', 'M', '[]', 'pix');
  `);
  await db.exec(migration);
  await db.exec(seed);
});

async function loginAs(login) {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [users.get(login) ?? '']);
  await db.exec(login === 'anon' ? 'set role anon' : 'set role authenticated');
}

async function column(sql) {
  const { rows } = await db.query(sql);
  return rows.map(row => Object.values(row)[0]);
}

test('C2 mantém RLS e dados após reaplicar migration e dados iniciais', async () => {
  assert.deepEqual(await column("select to_regclass('public.pdv_users')"), [null]);
  assert.deepEqual(await column(`select relname from pg_class
    where relnamespace = 'public'::regnamespace and relrowsecurity order by relname`),
    [...tables].sort());
  assert.deepEqual(await column("select policyname from pg_policies where qual = 'true' or with_check = 'true'"), []);
  assert.deepEqual(await column('select count(*)::int from pdv_tables'), [4]);
  assert.deepEqual(await column('select count(*)::int from profiles'), [5]);
});

test('C2 exige vínculo com Auth, login único e papel válido', async () => {
  await loginAs('admin');
  const insert = 'insert into profiles (id, login, name, role) values ($1, $2, $2, $3)';
  await assert.rejects(db.query(insert, [randomUUID(), 'novo', 'caixa']), { code: '23503' });
  await assert.rejects(db.query(insert, [users.get('sem_perfil'), 'admin', 'caixa']), { code: '23505' });
  await assert.rejects(db.query(insert, [users.get('sem_perfil'), 'novo', 'outro']), { code: '23514' });
});

test('C2 bloqueia acesso anônimo', async () => {
  await loginAs('anon');
  for (const table of tables) {
    await assert.rejects(db.query(`select * from ${table}`), { code: '42501' });
  }
  await assert.rejects(db.query('select pdv_private.get_my_role()'), { code: '42501' });
});

test('C2 nega acesso sem UID, sem perfil ou com perfil inativo', async () => {
  for (const login of [null, 'sem_perfil', 'inativo']) {
    await loginAs(login);
    assert.deepEqual(await column('select pdv_private.get_my_role()'), [null]);
    for (const table of tables) {
      assert.deepEqual(await column(`select id from ${table}`), []);
    }
    await assert.rejects(db.query("insert into pdv_tables (id, number, name) values ('x', 8, 'M')"),
      { code: '42501' });
  }
});

for (const role of roles) {
  test(`C2 valida leituras e bloqueia escritas financeiras diretas para ${role}`, async () => {
    await loginAs(role);
    assert.deepEqual(await column('select pdv_private.get_my_role()'), [role]);
    assert.deepEqual(await column('select login from profiles order by login'),
      role === 'admin' ? [...roles, 'inativo'].sort() : [role]);
    assert.deepEqual(await column("select id from pdv_tables where id = 'mesa-1'"),
      role === 'cozinha' ? [] : ['mesa-1']);
    assert.deepEqual(await column("select id from pdv_products where id = 'p-peixe-1'"),
      role === 'cozinha' ? [] : ['p-peixe-1']);
    assert.deepEqual(await column('select id from pdv_orders order by id'),
      role === 'cozinha' ? ['1', '2', '3'] : ['1', '2', '3', '4', '5', '6', '7']);
    assert.deepEqual(await column('select id from pdv_sales order by id'),
      { admin: ['anterior', 'atual', 'legado'], caixa: ['atual'], atendente: [], cozinha: [] }[role]);
    assert.deepEqual(await column('select count(*)::int from pdv_shifts'),
      [{ admin: 2, caixa: 1, atendente: 0, cozinha: 0 }[role]]);
    for (const table of ['pdv_orders', 'pdv_sales', 'pdv_shifts']) {
      const { rows } = await db.query(`select has_table_privilege(current_user, $1, 'INSERT,UPDATE,DELETE,TRUNCATE') as writable`, [table]);
      assert.equal(rows[0].writable, false);
    }
    await assert.rejects(db.query("update pdv_orders set kitchen_status = 'ready' where id = '1'"), { code: '42501' });
    await assert.rejects(db.query("update pdv_tables set status = 'occupied'"), { code: '42501' });
  });
}

test('C2 restringe gestão de perfis, produtos e mesas ao admin', async (t) => {
  for (const role of ['atendente', 'cozinha', 'caixa']) {
    await loginAs(role);
    assert.deepEqual(await column("update profiles set role = 'admin' where id = auth.uid() returning id"), []);
    assert.deepEqual(await column('select pdv_private.get_my_role()'), [role]);
    assert.deepEqual(await column("update pdv_products set available = false returning id"), []);
    assert.deepEqual(await column("update pdv_tables set name = 'M' returning id"), []);
    await assert.rejects(db.query(`insert into profiles (id, login, name, role)
      values ($1, 'novo', 'Novo', 'admin')`, [users.get('sem_perfil')]), { code: '42501' });
  }

  // Isolar as alterações válidas das rejeições acima, que abortariam a transação.
  await db.exec('begin');
  t.after(() => db.exec('rollback'));
  await loginAs('admin');
  await db.exec(`
    insert into pdv_tables (id, number, name) values ('extra', 9, 'Extra');
    insert into pdv_products (id, category, name) values ('extra', 'pratos', 'Extra');
  `);
  assert.deepEqual(await column("update pdv_products set price = 10 where id = 'extra' returning id"), ['extra']);
  assert.deepEqual(await column("update pdv_tables set name = 'Mesa 9' where id = 'extra' returning id"), ['extra']);
  assert.deepEqual(await column("delete from pdv_products where id = 'extra' returning id"), ['extra']);
  assert.deepEqual(await column("delete from pdv_tables where id = 'extra' returning id"), ['extra']);
  assert.deepEqual(await column("update profiles set active = false where login = 'caixa' returning login"), ['caixa']);
  await loginAs('caixa');
  assert.deepEqual(await column('select id from pdv_sales'), []);
});

test('C2 reavalia o papel do perfil e o turno a cada consulta', async (t) => {
  await db.exec('begin');
  t.after(() => db.exec('rollback'));
  await loginAs('admin');
  await db.query(`insert into profiles (id, login, name, role)
                  values ($1, 'novo', 'Novo', 'atendente')`, [users.get('sem_perfil')]);
  await loginAs('sem_perfil');
  assert.deepEqual(await column('select id from pdv_sales'), []);

  await loginAs('admin');
  assert.deepEqual(await column("update profiles set role = 'caixa' where login = 'novo' returning role"), ['caixa']);
  await loginAs('sem_perfil');
  assert.deepEqual(await column('select id from pdv_sales'), ['atual']);

  // Simula a mudança no banco pelo proprietário sem trocar o UID da sessão.
  await db.exec(`
    reset role;
    update pdv_shifts set closed_at = now() where closed_at is null;
    set role authenticated;
  `);
  assert.deepEqual(await column('select pdv_private.get_my_role()'), ['caixa']);
  assert.deepEqual(await column('select id from pdv_sales'), []);
  await loginAs('admin');
  assert.deepEqual(await column('select id from pdv_sales order by id'), ['anterior', 'atual', 'legado']);
});
