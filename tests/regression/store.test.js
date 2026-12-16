'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { driver, tick } = require('../helpers/store');

test('C4 preserva login e consulta Node sem carregar SDK e impede limpeza física pelo driver', async () => {
  const d = driver('admin', {});
  assert.equal((await d.login()).role, 'admin');
  await d.store.fetchState();
  await assert.rejects(d.store.clearSales(), /Supabase/);
  assert.deepEqual(d.calls, [['fetch', '/api/login'], ['fetch', '/api/state']]);
});

test('C4 duplo clique compartilha envio e uma resposta perdida conserva a chave até o sucesso', async () => {
  const d = driver();
  await d.login();
  const rpc = d.client.rpc;
  const keys = [];
  d.client.rpc = async (name, args) => {
    keys.push(args.p_idempotency_key);
    if (keys.length === 1) throw new Error('transport');
    return rpc(name, args);
  };
  const payload = { tableId: 'm1', items: [{ productId: 'a', qty: 2 }] };
  const send = () => d.store.createOrder(payload);
  await Promise.all([assert.rejects(send, /Reconectando/), assert.rejects(send, /Reconectando/)]);
  assert.equal(keys.length, 1);
  await send();
  assert.equal(keys[0], keys[1]);
  await send();
  assert.notEqual(keys[1], keys[2]);
  d.client.rpc = async (name, args) => {
    keys.push(args.p_idempotency_key);
    return { error: { message: 'internal database detail' }, status: 400 };
  };
  await assert.rejects(send, /Operação não concluída/);
  payload.items[0].qty++;
  await assert.rejects(send, /Operação não concluída/);
  assert.notEqual(keys[3], keys[4]);
});

test('C4 pagamento e encerramento de turno repetidos usam a mesma chave por operação sem DELETE', async () => {
  const d = driver('admin');
  await d.login();
  await d.store.fetchState();
  const rpc = d.client.rpc;
  const attempts = new Map();
  d.client.rpc = async (name, args) => {
    if (!attempts.has(name)) {
      attempts.set(name, args.p_idempotency_key);
      return { status: 0, error: {} };
    }
    assert.equal(attempts.get(name), args.p_idempotency_key);
    return rpc(name, args);
  };
  for (const action of [() => d.store.closeTable('m1', 'pix'), () => d.store.clearSales()]) {
    await assert.rejects(action, /Reconectando/);
    await action();
  }
  assert.notEqual(attempts.get('close_table'), attempts.get('close_shift'));
  assert.ok(d.calls.some(([op, args]) => op === 'close_shift' && args.p_shift_id === d.state.shift.id));
  assert.equal(d.calls.some(([op]) => op === 'delete'), false);
  await assert.rejects(d.store.clearSales(), /Nenhum turno/);
});

test('C4 canal privado agrupa avisos e relê estado após reconexão sem polling', async () => {
  const d = driver();
  await d.login();
  const states = [];
  const status = [];
  const stop = d.store.subscribe(s => states.push(s), s => status.push(s));
  await tick();
  const first = d.channels[0];
  assert.equal(first.topic, 'pdv:state');
  assert.equal(first.options.config.private, true);
  assert.equal(first.type, 'broadcast');
  assert.equal(first.filter.event, 'refresh');
  await assert.rejects(d.store.closeTable('m1', 'pix'), /Reconectando/);
  first.status('SUBSCRIBED');
  await tick();
  assert.equal(states.length, 1);
  assert.equal(d.timers.size, 0);
  first.message({ user: { role: 'admin' } });
  first.message();
  assert.equal(d.timers.size, 1);
  await d.advance();
  assert.equal(states.length, 2);
  assert.equal(states[1].user.role, 'caixa');
  first.status('CHANNEL_ERROR');
  assert.equal(first.removed, true);
  assert.equal(await d.advance(), 1000);
  d.channels[1].status('TIMED_OUT');
  assert.equal(await d.advance(), 2000);
  d.channels[2].status('SUBSCRIBED');
  await tick();
  assert.equal(states.length, 3);
  assert.equal(status.at(-1), 'online');
  stop();
  assert.ok(d.channels[2].removed);
  d.channels[2].status('CLOSED');
  first.message();
  assert.equal(d.timers.size, 0);
});

test('C4 perda de sinal bloqueia operações e resposta atrasada não reaparece após logout', async () => {
  const d = driver();
  await d.login();
  const states = [];
  d.store.subscribe(value => states.push(value));
  await tick();
  d.channels[0].status('SUBSCRIBED');
  await tick();
  d.navigator.onLine = false;
  d.window.dispatchEvent(new Event('offline'));
  assert.equal(d.store.getConnectionStatus(), 'offline');
  await assert.rejects(d.store.closeTable('m1', 'pix'), /Reconectando/);
  assert.equal(d.timers.size, 0);
  d.navigator.onLine = true;
  d.window.dispatchEvent(new Event('online'));
  await tick();
  let finish;
  d.client.rpc = () => new Promise(resolve => { finish = resolve; });
  d.channels[1].status('SUBSCRIBED');
  await tick();
  d.signOutEvent();
  finish({ data: d.state });
  await tick();
  assert.equal(d.store.getConnectionStatus(), 'signed_out');
  assert.equal(states.length, 2);
  assert.equal(states.at(-1).user, null);
  assert.equal(d.timers.size, 0);
  assert.equal(d.channels[1].removed, true);
});

test('C4 perfil revogado invalida a sessão e cancela a assinatura', async () => {
  const d = driver();
  await d.login();
  d.store.subscribe(() => {});
  await tick();
  d.client.rpc = async () => ({ data: null });
  d.channels[0].status('SUBSCRIBED');
  await tick();
  assert.equal(d.store.getConnectionStatus(), 'signed_out');
  assert.equal(d.channels[0].removed, true);
  assert.equal(d.timers.size, 0);
});

test('C4 uma resposta atrasada não substitui o novo turno no fechamento', async () => {
  const d = driver('admin');
  await d.login();
  const rpc = d.client.rpc;
  let finish;
  d.client.rpc = () => new Promise(resolve => { finish = resolve; });
  const stale = d.store.fetchState();
  await tick();
  d.client.rpc = rpc;
  const fresh = await d.store.fetchState();
  finish({ data: { user: d.profile, shift: { id: 'antigo' } } });
  assert.equal((await stale).shift.id, fresh.shift.id);
  await d.store.clearSales();
  assert.equal(d.calls.at(-1)[1].p_shift_id, fresh.shift.id);
});

test('C4 sessão expirada durante a reconexão interrompe novas tentativas', async () => {
  const d = driver();
  await d.login();
  d.store.subscribe(() => {});
  await tick();
  d.channels[0].status('CHANNEL_ERROR');
  d.client.rpc = async () => ({ status: 401, error: { message: 'expired' } });
  await d.advance();
  assert.equal(d.store.getConnectionStatus(), 'signed_out');
  assert.equal(d.channels.length, 1);
  assert.equal(d.timers.size, 0);
  await assert.rejects(d.store.closeTable('m1', 'pix'), /Sessão encerrada/);
});
