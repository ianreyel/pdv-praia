'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { driver } = require('../helpers/store');

const plain = value => JSON.parse(JSON.stringify(value));
const customerId = randomUUID();
const counter = { table_id: null, table_name: 'Lia', customer_id: customerId };
const mixedSale = {
  id: 'v1', ...counter, total: '16.00', payment_method: 'misto',
  payments: [
    { method: 'dinheiro', amount_paid: '12.00', amount_applied: '10.00', change_amount: '2.00' },
    { method: 'pix', amount_paid: '6.00', amount_applied: '6.00', change_amount: '0.00' }
  ]
};
const period = { startDate: '2026-12-01', endDate: '2026-12-16' };

test('R4 cadastro envia apenas nome e telefone opcional ao Supabase', async () => {
  const { store, login, calls } = driver('atendente');
  await login();
  await store.createCustomer({ name: "  D'Ávila ", phone: ' 1100000000 ', active: false, id: 'outro' });
  await store.createCustomer({ name: 'Lia', phone: '  ' });
  await assert.rejects(store.createCustomer({ name: '   ' }), /nome/);
  await assert.rejects(store.createCustomer({ name: 'Lia', phone: {} }), /Telefone/);
  assert.deepEqual(plain(calls.filter(([op]) => op === 'insert')), [
    ['insert', 'pdv_customers', { name: "D'Ávila", phone: '1100000000' }],
    ['insert', 'pdv_customers', { name: 'Lia', phone: null }]
  ]);
});

test('R4 e R5 o estado normaliza o balcão e recupera a parcela única de vendas legadas', async () => {
  const { store, login, state } = driver();
  await login();
  const createdAt = '2026-12-16T15:00:00Z';
  state.customers = [{ id: customerId, name: 'Lia', phone: null, active: true, created_at: createdAt }];
  state.orders = [{ id: 'o1', ...counter, total: '16.00', kitchen_status: 'ready' }];
  state.sales = [mixedSale, {
    id: 'v2', table_id: 'm1', table_name: 'Mesa 1', total: '3.50', payment_method: 'cartao', payments: null
  }];
  const { customers, orders, sales } = await store.fetchState();
  assert.deepEqual(plain(customers), [{ id: customerId, name: 'Lia', phone: null, active: true, createdAt }]);
  for (const row of [orders[0], sales[0]]) {
    assert.equal(row.customerId, customerId);
    assert.equal(row.customerName, 'Lia');
    assert.equal(row.tableId, null);
    assert.equal(row.total, 16);
  }
  assert.equal(orders[0].kitchenStatus, 'ready');
  assert.equal(sales[1].tableId, 'm1');
  assert.equal(sales[1].customerId, null);
  assert.equal(sales[1].customerName, null);
  assert.deepEqual(plain(sales[1].payments), [
    { method: 'cartao', amountPaid: 3.5, amountApplied: 3.5, changeAmount: 0 }
  ]);
});

test('R4 e R5 pedido e quitação de balcão descartam preços, telefone, total e troco externos', async () => {
  const { store, client, login } = driver();
  await login();
  const calls = [];
  client.rpc = async (name, args) => {
    calls.push([name, args]);
    return { data: name === 'create_order' ? { id: 'o1', ...counter, total: 16 } : [mixedSale] };
  };
  const orderKey = randomUUID();
  const saleKey = randomUUID();
  const { order } = await store.createOrder({
    customerId, phone: '1100000000', note: ' sem sal ', idempotencyKey: orderKey,
    items: [{ productId: 'a', qty: 2, price: 1, stock: 99 }]
  });
  const { sale } = await store.closeAccount({
    customerId, total: 1, idempotency_key: saleKey, payments: [
      { method: 'dinheiro', amountPaid: 12, amountApplied: 12, changeAmount: 0 },
      { method: 'pix', amountPaid: 6, change_amount: 1 }
    ]
  });
  assert.deepEqual(plain(calls), [
    ['create_order', { p_table_id: null, p_customer_id: customerId, p_idempotency_key: orderKey,
      p_items: [{ productId: 'a', qty: 2 }], p_note: 'sem sal' }],
    ['close_account', { p_table_id: null, p_customer_id: customerId, p_idempotency_key: saleKey,
      p_payments: [{ method: 'dinheiro', amount_paid: 12 }, { method: 'pix', amount_paid: 6 }] }]
  ]);
  assert.equal(order.customerId, customerId);
  assert.equal(sale.customerName, 'Lia');
  assert.equal(sale.paymentMethod, 'misto');
  assert.deepEqual(plain(sale.payments), [
    { method: 'dinheiro', amountPaid: 12, amountApplied: 10, changeAmount: 2 },
    { method: 'pix', amountPaid: 6, amountApplied: 6, changeAmount: 0 }
  ]);
});

test('R4 e R5 rejeitam conta ambígua, ausente e parcelas inválidas antes da RPC', async () => {
  const { store, login, calls } = driver();
  await login();
  const payments = [{ method: 'pix', amountPaid: 5 }];
  for (const account of [{}, { tableId: 'm1', customerId }, { customerId: '  ' }]) {
    await assert.rejects(store.createOrder({ ...account, items: [{ productId: 'a', qty: 1 }] }), /mesa ou um cliente/);
    await assert.rejects(store.closeAccount({ ...account, payments }), /mesa ou um cliente/);
  }
  for (const amountPaid of [NaN, Infinity, '5', 0, -1]) {
    await assert.rejects(store.closeAccount({ customerId, payments: [{ method: 'pix', amountPaid }] }), /inválido/);
  }
  assert.equal(calls.some(([op]) => ['create_order', 'close_account'].includes(op)), false);
});

test('R5 reenvio após falha de rede preserva a chave do balcão mesmo com mesa de ID igual', async () => {
  const { store, login, client } = driver();
  await login();
  const attempts = [];
  client.rpc = async (name, args) => {
    attempts.push(args);
    if (attempts.length === 1) return { status: 0, error: {} };
    return { data: { id: 'v1', payment_method: 'pix', total: 16 } };
  };
  const payments = [{ method: 'pix', amountPaid: 16 }];
  const submit = () => store.closeAccount({ customerId, payments });
  await Promise.all([assert.rejects(submit(), /Reconectando/), assert.rejects(submit(), /Reconectando/)]);
  assert.equal(attempts.length, 1);
  await store.closeAccount({ tableId: customerId, payments });
  assert.equal(attempts[1].p_table_id, customerId);
  assert.equal(attempts[1].p_customer_id, null);
  await submit();
  await submit();
  const keys = attempts.map(a => a.p_idempotency_key);
  assert.ok(keys[0]);
  assert.notEqual(keys[1], keys[0]);
  assert.equal(keys[2], keys[0]);
  assert.notEqual(keys[3], keys[0]);
});

test('R6 driver mapeia filtros, ranking e valor filtrado sem perder o total integral da venda', async () => {
  const { store, login, client } = driver('admin');
  await login();
  const calls = [];
  client.rpc = async (name, args) => {
    calls.push([name, args]);
    return { data: {
      total: 6, by_method: { pix: 6, dinheiro: 0, cartao: 0 },
      products: [{ product_id: 'a', name: 'Arroz', qty: 2, total: 6 }],
      sales: [{ ...mixedSale, filtered_total: '6.00' }]
    } };
  };
  const report = await store.getAdminSalesReport({ ...period, productId: 'a', paymentMethod: 'pix', category: 'pratos' });
  await store.getAdminSalesReport(period);
  const dates = { p_start_date: period.startDate, p_end_date: period.endDate };
  assert.deepEqual(plain(calls), [
    ['get_admin_sales_report', { ...dates, p_product_id: 'a', p_payment_method: 'pix', p_category: 'pratos' }],
    ['get_admin_sales_report', { ...dates, p_product_id: null, p_payment_method: null, p_category: null }]
  ]);
  assert.equal(report.total, 6);
  assert.deepEqual(report.byMethod, { pix: 6, dinheiro: 0, cartao: 0 });
  assert.deepEqual(plain(report.products), [{ productId: 'a', name: 'Arroz', qty: 2, total: 6 }]);
  assert.equal(report.sales[0].total, 16);
  assert.equal(report.sales[0].filteredTotal, 6);
});

for (const role of ['atendente', 'cozinha', 'caixa']) {
  test(`R6 driver trata o HTTP 403 do relatório para ${role} sem expor detalhes internos`, async () => {
    const { store, login, client } = driver(role);
    await login();
    let called;
    client.rpc = async name => {
      called = name;
      return { status: 403, error: { code: '42501', message: 'Detalhe interno do banco' } };
    };
    await assert.rejects(store.getAdminSalesReport(period), { message: 'Acesso negado.' });
    assert.equal(called, 'get_admin_sales_report');
  });
}
