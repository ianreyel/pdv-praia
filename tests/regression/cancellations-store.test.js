'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { driver } = require('../helpers/store');

const receipt = {
  id: 'r1', order_id: 'o1', product_id: 'a', quantity: 2, origin_stage: 'ready',
  classification: 'desperdicio', stock_restored: false
};
const dates = { startDate: '2026-12-01', endDate: '2026-12-16' };

test('R11 somente parâmetros permitidos chegam à RPC e o recibo não inclui o histórico', async () => {
  const d = driver('cozinha');
  await d.login();
  const key = randomUUID();
  d.client.rpc = async (name, args) => {
    d.calls.push([name, args]);
    return { data: { ...receipt, canceled_by: 'interno', idempotency_key: key } };
  };
  const { cancellation } = await d.store.cancelDishItem({
    orderId: 'o1', productId: 'a', quantity: 2, reason: '  Cliente desistiu ', idempotencyKey: key,
    role: 'admin', unitPrice: 1, totalLost: 2, classification: 'cancelamento', stockRestored: true
  });
  const [name, args] = d.calls.at(-1);
  assert.equal(name, 'cancel_dish_item');
  assert.deepEqual({ ...args }, { p_order_id: 'o1', p_product_id: 'a', p_quantity: 2,
    p_reason: 'Cliente desistiu', p_force_waste: false, p_idempotency_key: key });
  assert.deepEqual({ ...cancellation }, {
    id: 'r1', orderId: 'o1', productId: 'a', quantity: 2,
    originStage: 'ready', classification: 'desperdicio', stockRestored: false
  });
});

test('R11 clique duplo e perda de conexão compartilham uma tentativa até o sucesso', async () => {
  const d = driver('atendente');
  await d.login();
  const attempts = [];
  d.client.rpc = async (name, args) => {
    attempts.push(args);
    if (attempts.length === 1) throw new Error('4G');
    return { data: [receipt] };
  };
  const send = () => d.store.cancelDishItem({
    orderId: 'o1', productId: 'a', reason: 'Erro no lançamento', forceWaste: true
  });
  await Promise.all([assert.rejects(send, /Reconectando/), assert.rejects(send, /Reconectando/)]);
  assert.equal(attempts.length, 1);
  await send();
  assert.equal(attempts[0].p_quantity, 1);
  assert.equal(attempts[0].p_force_waste, true);
  assert.ok(attempts[0].p_idempotency_key);
  assert.equal(attempts[0].p_idempotency_key, attempts[1].p_idempotency_key);
  await send();
  assert.notEqual(attempts[2].p_idempotency_key, attempts[0].p_idempotency_key);
});

test('R11 o driver rejeita entradas inválidas e não envia cancelamentos offline', async () => {
  const d = driver('caixa');
  await d.login();
  const send = change => d.store.cancelDishItem({ orderId: 'o1', productId: 'a', reason: 'Erro', ...change });
  for (const change of [{ reason: ' ab ' }, { reason: '  ' }, { reason: null }, { quantity: 0 },
    { quantity: 0.5 }, { quantity: '1' }, { forceWaste: 'false' }, { productId: '' }]) {
    await assert.rejects(() => send(change));
  }
  d.navigator.onLine = false;
  await assert.rejects(() => send({}), /Reconectando/);
  assert.equal(d.calls.some(([name]) => name === 'cancel_dish_item'), false);
});

test('R12 relatório converte valores, filtros e campos de balcão ao contrato camelCase', async () => {
  const d = driver('admin');
  await d.login();
  d.client.rpc = async (name, args) => {
    d.calls.push([name, args]);
    return { data: {
      summary: { cancelamento: { quantity: 0, total: 0 }, desperdicio: { quantity: '2', total: '20.30' } },
      ranking: [{ product_id: 'a', product_name: 'Arroz', quantity: '2', total_lost: '20.30' }],
      cancellations: [{ ...receipt, table_id: null, table_name: 'Ana', customer_id: 'c1', customer_name: 'Ana',
        product_name: 'Arroz', category: 'pratos', unit_price: '10.15', total_lost: '20.30', reason: 'Erro',
        canceled_by: 'u1', canceled_by_name: 'Equipe', canceled_by_role: 'cozinha',
        created_at: '2026-12-15T12:00:00Z', idempotency_key: 'privada' }]
    } };
  };
  const report = await d.store.getCancellationsReport({ ...dates, classification: 'desperdicio', productId: 'a' });
  const [name, args] = d.calls.at(-1);
  assert.equal(name, 'get_cancellations_report');
  assert.deepEqual({ ...args }, {
    p_start_date: dates.startDate, p_end_date: dates.endDate, p_classification: 'desperdicio', p_product_id: 'a'
  });
  assert.deepEqual({ ...report.summary.desperdicio }, { quantity: 2, total: 20.30 });
  assert.deepEqual({ ...report.ranking[0] }, { productId: 'a', productName: 'Arroz', quantity: 2, totalLost: 20.30 });
  const [row] = report.cancellations;
  assert.equal(row.customerName, 'Ana');
  assert.equal(row.canceledByRole, 'cozinha');
  assert.equal(row.unitPrice, 10.15);
  assert.equal(row.totalLost, 20.30);
  assert.equal(row.createdAt, '2026-12-15T12:00:00Z');
  assert.equal('idempotency_key' in row, false);
  await d.store.getCancellationsReport(dates);
  assert.equal(d.calls.at(-1)[1].p_classification, 'all');
  assert.equal(d.calls.at(-1)[1].p_product_id, null);
});

for (const role of ['caixa', 'atendente', 'cozinha']) {
  test('R12 HTTP 403 do relatório para ' + role + ' não expõe detalhes do banco', async () => {
    const d = driver(role);
    await d.login();
    d.client.rpc = async () => ({ status: 403, error: { code: '42501', message: 'detalhes SQL' } });
    await assert.rejects(() => d.store.getCancellationsReport(dates), { message: 'Acesso negado.' });
  });
}
