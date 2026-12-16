'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { driver, tick } = require('../helpers/store');

test('R7 o driver envia só identificadores, motivo e chave, e normaliza o pedido retornado', async () => {
  const d = driver('atendente');
  await d.login();
  const key = randomUUID();
  d.client.rpc = async (name, args) => {
    d.calls.push([name, args]);
    return { data: [{ id: 'o1', table_id: null, customer_id: 'c1', items: [], total: '0.00',
      bill_status: 'canceled', kitchen_status: 'canceled', has_kitchen_items: false }] };
  };
  const { order } = await d.store.removeOrderItemUnit({
    orderId: 'o1', productId: 'p-1', reason: '  Correção  ', idempotencyKey: key,
    role: 'admin', qty: 100, total: 0, stock: 90
  });
  const [name, args] = d.calls.at(-1);
  assert.equal(name, 'remove_order_item_unit');
  assert.deepEqual({ ...args }, {
    p_order_id: 'o1', p_product_id: 'p-1', p_idempotency_key: key, p_reason: 'Correção'
  });
  assert.equal(order.customerId, 'c1');
  assert.equal(order.billStatus, 'canceled');
  assert.equal(order.kitchenStatus, 'canceled');
  assert.equal(order.hasKitchenItems, false);
  assert.equal(order.total, 0);
});

test('R7 chamada simultânea e resposta perdida reutilizam o UUID até o sucesso', async () => {
  const d = driver('caixa');
  await d.login();
  const keys = [];
  d.client.rpc = async (name, args) => {
    keys.push(args.p_idempotency_key);
    if (keys.length === 1) throw new Error('4G');
    return { data: { id: args.p_order_id, total: '10.15' } };
  };
  const remove = () => d.store.removeOrderItemUnit({ orderId: 'pedido', productId: 'p1' });
  await Promise.all([assert.rejects(remove, /Reconectando/), assert.rejects(remove, /Reconectando/)]);
  assert.equal(keys.length, 1);
  await remove();
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  await remove();
  assert.notEqual(keys[1], keys[2]);
});

test('R7 o driver trata a negativa da cozinha sem revelar dados do banco', async () => {
  const d = driver('cozinha');
  await d.login();
  const key = randomUUID();
  d.client.rpc = async (name, args) => {
    d.calls.push([name, args]);
    return { status: 403, error: { code: '42501', message: 'detalhes internos' } };
  };
  await assert.rejects(() => d.store.removeOrderItemUnit({
    orderId: 'o1', productId: 'p1', idempotency_key: key
  }), { message: 'Acesso negado.' });
  assert.equal(d.calls.at(-1)[1].p_idempotency_key, key);
});

test('R8 ao receber refresh a cozinha relê a fila imediatamente, em FIFO até na reconexão', async () => {
  const d = driver('cozinha');
  await d.login();
  const a = { id: 'a', created_at: '2026-12-01T12:00:00Z', has_kitchen_items: true };
  const b = { ...a, id: 'b' };
  const c = { ...a, id: 'c', created_at: '2026-12-01T12:00:00.000001Z' };
  d.state.orders = [c, b];
  const states = [];
  const stop = d.store.subscribe(s => states.push(Array.from(s.orders, o => o.id)));
  await tick();
  const channel = d.channels[0];
  channel.status('SUBSCRIBED');
  await tick();
  assert.deepEqual(states, [['b', 'c']]);
  d.state.orders = [c, { ...b, updated_at: '2026-12-01T12:15:00Z' }, a];
  channel.message({ payload: { orders: [] } });
  await tick();
  assert.equal(d.timers.size, 0);
  assert.deepEqual(states.at(-1), ['a', 'b', 'c']);
  d.state.orders = [c, a];
  channel.message();
  await tick();
  assert.deepEqual(states.at(-1), ['a', 'c']);
  channel.status('CHANNEL_ERROR');
  await d.advance();
  d.state.orders = [c, b, a];
  d.channels[1].status('SUBSCRIBED');
  await tick();
  assert.deepEqual(states.at(-1), ['a', 'b', 'c']);
  stop();
});
