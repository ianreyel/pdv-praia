'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

test('C2 preserva pedidos fechados ao remover uma mesa do esquema legado', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = readFileSync(join(__dirname, '../../supabase/migrations/20260101000001_auth_rbac_rls.sql'), 'utf8');

  // Recorte do schema legado com a FK que apagava pedidos em cascata.
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql as 'select null::uuid';
    create table pdv_users (id text primary key);
    create table pdv_tables (id text primary key, number int, name text, status text);
    create table pdv_orders (
      id text primary key, table_id text references pdv_tables(id) on delete cascade,
      kitchen_status text, bill_status text
    );
    create table pdv_sales (id text primary key);
    insert into pdv_tables values ('m', 1, 'Mesa 1', 'free');
    insert into pdv_orders values ('p', 'm', 'delivered', 'closed');
    insert into pdv_sales values ('v');
  `);

  await db.exec(migration);
  await db.exec(migration);
  await assert.rejects(db.exec("delete from pdv_tables where id = 'm'"), { code: '23503' });
  const { rows } = await db.query(`
    select o.id as pedido, s.id as venda, s.shift_id, to_regclass('public.pdv_users') as legado
    from pdv_orders o cross join pdv_sales s where o.bill_status = 'closed'
  `);
  assert.deepEqual(rows, [{ pedido: 'p', venda: 'v', shift_id: null, legado: null }]);
});
