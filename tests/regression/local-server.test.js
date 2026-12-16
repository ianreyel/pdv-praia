'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { localServer } = require('../helpers/local-server');

function kiosk(t) {
  return localServer(t, {
    users: [], orders: [], sales: [],
    tables: [{ id: 'm', name: 'Mesa', number: 1, status: 'free' }],
    products: [
      { id: 'a', category: 'pratos', name: 'Arroz', price: 10.35, stock: 3, available: true },
      { id: 'b', category: 'pratos', name: 'Batata', price: 2, stock: 1, available: true }
    ]
  });
}

const ticket = () => ({
  tableId: 'm', items: [{ productId: 'a', qty: 1 }], idempotencyKey: randomUUID()
});

test('C5 Node valida o estoque agregado antes de debitar produtos repetidos', async t => {
  const { api, state } = await kiosk(t);
  const before = await state();
  const body = ticket();
  body.items.push({ productId: 'b', qty: 1 }, { productId: 'b', qty: 1 });
  assert.equal((await api('POST', 'orders', body)).status, 409);
  assert.deepEqual(await state(), before);
});

test('C5 Node não publica nem mantém baixa de estoque em memória se o disco falhar', async t => {
  const { api, state, dbPath, snapshot } = await kiosk(t);
  const before = await state();
  // A pasta temporária ocupa o nome esperado para a gravação atômica.
  fs.mkdirSync(dbPath + '.tmp');
  const lost = await api('POST', 'orders', ticket());
  assert.equal(lost.status, 500);
  assert.deepEqual(await state(), before);
  assert.deepEqual(snapshot().orders, []);
  assert.equal(lost.data.error, 'Erro interno do servidor.');
});

test('C5 Node reenvios concorrentes e após reinício conservam o pedido e o pagamento originais', async t => {
  const { api, state, restart } = await kiosk(t);
  const body = ticket();
  const submit = () => api('POST', 'orders', body);
  const [first, duplicate] = await Promise.all([submit(), submit()]);
  assert.equal(first.status, 201);
  assert.deepEqual(duplicate, first);
  assert.equal((await state()).products[0].stock, 2);
  assert.equal((await api('POST', 'orders', { ...body, note: 'Outra' })).status, 409);

  const payment = { paymentMethod: 'pix', idempotencyKey: randomUUID() };
  const close = () => api('POST', 'tables/m/close', payment);
  const sale = await close();
  assert.equal(sale.status, 200);
  await restart();
  assert.equal((await submit()).data.order.id, first.data.order.id);
  assert.equal((await api('POST', 'orders', ticket())).status, 201);
  assert.equal((await close()).data.sale.id, sale.data.sale.id);
  assert.equal((await api('POST', 'tables/m/close', { ...payment, paymentMethod: 'cartao' })).status, 409);
  const current = await state();
  assert.equal(current.sales.length, 1);
  assert.equal(current.orders.length, 2);
  assert.equal(current.orders[1].billStatus, 'open');
  assert.equal(current.tables[0].status, 'occupied');
  assert.equal(current.products[0].stock, 1);
});

test('C5 driver local envia ao servidor a chave de fechamento fornecida pela interface', async () => {
  const sent = [];
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../public/js/store.js'), 'utf8'), {
    window, fetch: async (url, options) => {
      sent.push([url, JSON.parse(options.body)]);
      return { ok: true, json: async () => ({}) };
    }
  });
  const key = randomUUID();
  await window.PDVStore.closeTable('m', 'pix', key);
  assert.deepEqual(sent, [['/api/tables/m/close', { paymentMethod: 'pix', idempotencyKey: key }]]);
});

test('C5 Node preserva o histórico fechado e desativa a limpeza legada', async t => {
  const { api, state, snapshot } = await kiosk(t);
  const { data: { order } } = await api('POST', 'orders', ticket());
  await api('POST', 'tables/m/close', { paymentMethod: 'dinheiro', idempotencyKey: randomUUID() });
  const before = await state();
  assert.equal(before.sales.length, 1);
  assert.equal((await api('POST', 'sales/clear')).status, 410);
  assert.equal((await api('PATCH', 'orders/' + order.id, { kitchenStatus: 'ready' })).status, 409);
  assert.equal((await api('POST', 'tables/m/close', { paymentMethod: 'pix' })).status, 409);
  assert.deepEqual(await state(), before);
  assert.equal(snapshot().sales.length, 1);
});

test('C5 Node mantém a ordem das etapas da cozinha e retira o pedido pronto ao fechar', async t => {
  const { api, state } = await kiosk(t);
  const { data: { order } } = await api('POST', 'orders', ticket());
  const move = kitchenStatus => api('PATCH', 'orders/' + order.id, { kitchenStatus });
  assert.equal((await move('ready')).status, 400);
  assert.equal((await move('preparing')).status, 200);
  assert.equal((await move('pending')).status, 400);
  assert.equal((await move('ready')).status, 200);
  assert.equal((await api('POST', 'tables/m/close', { paymentMethod: 'pix' })).status, 200);
  assert.equal((await state()).orders[0].kitchenStatus, 'delivered');
});

test('C5 Node rejeita chaves malformadas antes de alterar pedido ou conta', async t => {
  const { api, state } = await kiosk(t);
  for (const idempotencyKey of ['', null, 'inválida', 123]) {
    assert.equal((await api('POST', 'orders', { ...ticket(), idempotencyKey })).status, 400);
  }
  assert.equal((await state()).orders.length, 0);
  const key = randomUUID();
  const payload = { tableId: 'm', items: ticket().items, idempotency_key: key };
  await api('POST', 'orders', payload);
  await api('POST', 'orders', payload);
  assert.equal((await state()).orders.length, 1);
  assert.equal((await api('POST', 'tables/m/close', { idempotency_key: null })).status, 400);
  assert.equal((await state()).orders[0].billStatus, 'open');
});

test('C5 Node rejeita cadastro inválido sem aplicar parcialmente nome, preço ou estoque', async t => {
  const { api, state } = await kiosk(t);
  const before = await state();
  for (const invalid of [{ price: -1 }, { price: null }, { price: 'NaN' }, { price: 'Infinity' },
    { stock: -1 }, { stock: 1.5 }, { stock: 'inválido' }]) {
    const input = { category: 'pratos', name: 'Novo', price: 10, ...invalid };
    assert.equal((await api('PATCH', 'products/a', input)).status, 400);
    assert.deepEqual(await state(), before);
    assert.equal((await api('POST', 'products', input)).status, 400);
    assert.deepEqual(await state(), before);
  }
});

test('C5 Node migra a senha da base local antiga para hash e mantém o login após reinício', async t => {
  const password = randomUUID();
  const { api, snapshot, restart } = await localServer(t, {
    users: [{ id: 'u', name: 'Teste', login: 'demo', role: 'atendente', password }],
    tables: [], products: [], sales: [], orders: []
  });
  assert.equal('password' in snapshot().users[0], false);
  await restart();
  assert.equal((await api('POST', 'login', { login: 'demo', password })).status, 200);
});

test('C5 iniciar em produção mantém a base de demonstração existente intacta', async t => {
  const previous = process.env.NODE_ENV;
  const legacy = { users: [{ id: 'u', password: randomUUID() }], tables: [], products: [], orders: [], sales: [] };
  try {
    process.env.NODE_ENV = 'production';
    const { snapshot, api } = await localServer(t, legacy);
    assert.equal((await api('POST', 'tables', { name: 'Mesa' })).status, 404);
    assert.deepEqual(snapshot(), legacy);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});
