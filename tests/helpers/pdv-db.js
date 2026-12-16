'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

function pdvDatabase({ afterSetup } = {}) {
  const db = new PGlite();
  const users = {};
  const migration = (name) => readFileSync(join(__dirname, '../../supabase/migrations', name), 'utf8');
  const atomic = migration('20260101000002_rpc_atomic_ops.sql');

  async function rows(sql, params = []) {
    return (await db.query(sql, params)).rows;
  }

  async function one(sql, params) {
    const result = await rows(sql, params);
    assert.equal(result.length, 1);
    return result[0];
  }

  test.before(async () => {
    // O PostgreSQL executa as políticas e os gatilhos. Apenas Auth é simulado.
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
      alter default privileges in schema public grant execute on functions to anon, authenticated;
    `);
    await db.exec(migration('20260101000001_auth_rbac_rls.sql'));
    for (const name of ['admin', 'caixa', 'atendente', 'cozinha', 'inativo']) {
      users[name] = randomUUID();
      await rows('insert into auth.users values ($1)', [users[name]]);
      await rows('insert into profiles (id, login, name, role, active) values ($1,$2,$2,$3,$4)',
        [users[name], name, name === 'inativo' ? 'admin' : name, name !== 'inativo']);
    }
    await db.exec(atomic);
    await db.exec(`
      insert into pdv_tables (id, number, name) values ('m1', 1, 'Mesa 1'), ('m2', 2, 'Mesa 2');
      insert into pdv_products (id, category, name, price, stock) values
        ('a', 'pratos', 'Arroz', 10.15, 3),
        ('b', 'pratos', 'Batata', 2.22, 1),
        ('c', 'pratos', 'Couve', 1.35, null);
    `);
    await db.exec(atomic);
    await afterSetup?.(db, migration);
  });
  test.after(() => db.close());
  test.beforeEach(() => db.exec('begin'));
  test.afterEach(() => db.exec('rollback'));

  async function login(name, asOwner = false) {
    await db.exec('reset role');
    await rows("select set_config('request.jwt.claim.sub', $1, false)", [users[name] ?? '']);
    if (!asOwner) await db.exec(name === 'anon' ? 'set role anon' : 'set role authenticated');
  }

  async function rejected(run, error) {
    await db.exec('savepoint request');
    await assert.rejects(run, error);
    await db.exec('rollback to savepoint request; release savepoint request');
  }

  const order = (items = [{ productId: 'a', qty: 1 }], key = randomUUID(), table = 'm1', note = '') =>
    one('select * from create_order($1, $2, $3, $4)', [table, JSON.stringify(items), key, note]);
  const kitchen = (id, status) => one('select * from update_kitchen_status($1, $2)', [id, status]);
  const close = (key = randomUUID(), table = 'm1', method = 'pix') =>
    one('select * from close_table($1, $2, $3)', [table, method, key]);
  const shift = (id, key = randomUUID()) => one('select * from close_shift($1, $2)', [id, key]);

  return { db, users, login, rows, one, rejected, order, kitchen, close, shift };
}

module.exports = { pdvDatabase };
