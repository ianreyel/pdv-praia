'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { driver, tick } = require('../helpers/store');
const { pdvDatabase } = require('../helpers/pdv-db');

const { db, login, one, rows, rejected, order, close, shift } = pdvDatabase();
const plain = value => JSON.parse(JSON.stringify(value));

test.describe('Migração 003', () => {
  test.before(async () => {
    // Substitui apenas o transporte do Realtime. A policy, os gatilhos e a leitura rodam no PostgreSQL.
    await db.exec(`
      create schema realtime;
      create table realtime.messages (extension text, topic text, event text, payload jsonb, private boolean);
      alter table realtime.messages enable row level security;
      grant usage on schema realtime to authenticated;
      grant select on realtime.messages to authenticated;
      create function realtime.topic() returns text language sql stable as $$
        select current_setting('realtime.topic', true)
      $$;
      create function realtime.send(jsonb, text, text, boolean) returns void language sql as $$
        insert into realtime.messages values ('broadcast', $3, $2, $1, $4)
      $$;
    `);
    const migration = readFileSync(join(__dirname, '../../supabase/migrations/20260101000003_realtime_state.sql'), 'utf8');
    await db.exec(migration);
    await db.exec(migration);
  });

  test('C4 consulta única respeita RLS, exibe pedidos abertos e restringe vendas ao turno atual', async () => {
    const state = async () => (await one('select get_pdv_state() as state')).state;
    await db.exec('insert into pdv_shifts default values');
    await login('atendente');
    await order();
    const waiter = await state();
    assert.equal(waiter.user.role, 'atendente');
    assert.equal(waiter.users.length, 1);
    assert.equal(waiter.shift, null);
    assert.equal(waiter.tables.length, 2);
    assert.equal('idempotency_key' in waiter.orders[0], false);
    await login('cozinha');
    const kitchen = await state();
    assert.equal(kitchen.orders.length, 1);
    assert.equal(kitchen.tables, null);
    assert.equal(kitchen.sales, null);
    await login('caixa');
    const sale = await close();
    const cashier = await state();
    assert.equal(cashier.orders, null);
    assert.equal(cashier.sales[0].id, sale.id);
    assert.equal('idempotency_key' in cashier.sales[0], false);
    await login('admin');
    await shift(sale.shift_id);
    const admin = await state();
    assert.equal(admin.sales, null);
    assert.equal(admin.shift, null);
    assert.equal(admin.users.length, 5);
    await login('inativo');
    assert.equal(await state(), null);
    await login('anon');
    await rejected(state, { code: '42501' });
  });

  test('C4 envia somente avisos privados sem dados e restringe o canal por tópico e perfil', async () => {
    await db.exec("insert into realtime.messages values ('broadcast', 'outro', 'evento', '{}', true)");
    await login('atendente');
    await order();
    await db.exec("set local realtime.topic = 'outro'");
    assert.deepEqual(await rows('select * from realtime.messages'), []);
    await db.exec("set local realtime.topic = 'pdv:state'");
    const messages = await rows('select * from realtime.messages');
    assert.ok(messages.length > 0);
    for (const msg of messages) {
      assert.deepEqual(msg, { extension: 'broadcast', topic: 'pdv:state', event: 'refresh', payload: {}, private: true });
    }
    await login('inativo');
    assert.deepEqual(await rows('select * from realtime.messages'), []);
  });
});

test('C4 autentica pelo Auth e lê o perfil ativo pelo UUID, ignorando o papel salvo no navegador', async () => {
  const { store, window, calls, login, profile } = driver('atendente');
  window.localStorage.setItem('pdv_praia_user', JSON.stringify({ role: 'admin' }));
  assert.equal((await login()).role, 'atendente');
  assert.deepEqual(calls, [
    ['login', 'test@example.org'], ['select', 'profiles', 'id,login,name,role,active'],
    ['eq', 'id', profile.id], ['eq', 'active', true]
  ]);
  await assert.rejects(store.deleteProduct('p1'), /Acesso negado/);
  await store.logout();
  assert.deepEqual(calls.at(-1), ['signOut', 'local']);
  assert.equal(window.localStorage.getItem('pdv_praia_user'), null);
  await assert.rejects(store.closeTable('m1', 'pix'), /Sessão encerrada/);
});

test('C4 credencial recusada e perfil inativo retornam o mesmo erro sem detalhes internos', async () => {
  for (const failAuth of [true, false]) {
    const d = driver();
    if (failAuth) d.auth.signInWithPassword = async () => ({ error: { message: 'internal' } });
    else d.profile.active = false;
    await assert.rejects(d.login(), { message: 'Login ou senha inválidos.' });
    assert.equal(d.calls.at(-1)[0], 'signOut');
    await assert.rejects(d.store.createOrder({ items: [] }), /Sessão encerrada/);
  }
});

test('C4 envia só os argumentos das quatro RPCs, sem preços, estoque, autor ou totais do cliente', async () => {
  const { store, login, calls, state } = driver('admin');
  await login();
  const key = randomUUID();
  const checkout = randomUUID();
  const end = randomUUID();
  const { order } = await store.createOrder({
    tableId: 'm1', items: [{ productId: 'a', qty: 2, price: 0, stock: 99 }],
    attendant: 'Outro', total: 0, note: ' sem sal ', idempotencyKey: key
  });
  assert.equal(order.total, 13.2);
  await store.updateOrderStatus('id', 'preparing');
  const { sale } = await store.closeTable('m1', 'pix', checkout);
  assert.equal(sale.tableId, 'm1');
  await store.closeShift(state.shift.id, end);
  assert.deepEqual(plain(calls.slice(4)), [
    ['create_order', { p_table_id: 'm1', p_items: [{ productId: 'a', qty: 2 }], p_note: 'sem sal', p_idempotency_key: key }],
    ['update_kitchen_status', { p_order_id: 'id', p_kitchen_status: 'preparing' }],
    ['close_table', { p_table_id: 'm1', p_payment_method: 'pix', p_idempotency_key: checkout }],
    ['close_shift', { p_shift_id: state.shift.id, p_idempotency_key: end }]
  ]);
});

test('C4 limita edições administrativas, nunca grava senha em profiles e evita atualizar o status da mesa', async () => {
  const { store, calls, login, profile } = driver('admin');
  await login();
  await store.createTable('Mesa nova');
  const table = calls.find(([op]) => op === 'insert')[2];
  assert.equal(table.number, 5);
  assert.equal('status' in table, false);
  await store.updateProduct('p-1', { price: 2, id: 'outro' });
  assert.deepEqual(plain(calls.find(([op]) => op === 'update')[2]), { price: 2 });
  await assert.rejects(store.updateUser(randomUUID(), { password: 'fixture' }), /titular/);
  await store.updateUser(profile.id, { password: 'fixture' });
  assert.deepEqual(calls.at(-1), ['password']);
  await assert.rejects(store.deleteTable('id,inválido'));
  assert.equal(calls.some(([op, table]) => op === 'update' && table === 'profiles'), false);
});

test('C4 logout do botão legado encerra Auth e limpa a sessão mesmo se o servidor falhar', async () => {
  const d = driver();
  await d.login();
  const storageKey = 'pdv-auth-' + d.window.APP_CONFIG.SUPABASE_URL;
  d.window.sessionStorage.setItem(storageKey, 'fixture');
  d.auth.signOut = async () => { d.calls.push(['signOut']); throw new Error('offline'); };
  d.document.closest = () => true;
  d.document.dispatchEvent(new Event('click'));
  await tick();
  assert.equal(d.calls.at(-1)[0], 'signOut');
  assert.equal(d.window.sessionStorage.getItem(storageKey), null);
  assert.equal(d.store.getConnectionStatus(), 'signed_out');
});
