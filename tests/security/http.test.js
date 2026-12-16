'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { localServer } = require('../helpers/local-server');

function fixture() {
  return {
    users: [], orders: [], sales: [],
    tables: [{ id: 'm', number: 1, name: 'Mesa 1', status: 'free' }],
    products: [{ id: 'p', name: 'Prato', category: 'pratos', stock: 2, available: true, price: 1.23 }]
  };
}

test('C5 produção serve a interface sem iniciar o banco nem a API de demonstração', async t => {
  const previous = process.env.NODE_ENV;
  let app;
  try {
    process.env.NODE_ENV = 'production';
    app = await localServer(t);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
  assert.throws(app.snapshot, { code: 'ENOENT' });
  const home = await app.request('/');
  assert.equal(home.status, 200);
  await home.text();
  assert.equal((await app.api('GET', 'state')).status, 404);
  assert.equal((await app.api('GET', 'health')).data.mode, 'static');
});

test('C5 aplica CSP, nosniff, proteção de frame e política de referência no HTTP local', async t => {
  const { request } = await localServer(t, fixture());
  for (const path of ['/', '/js/store.js', '/api/state']) {
    const res = await request(path);
    assert.equal(res.status, 200);
    const csp = res.headers.get('Content-Security-Policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    const scripts = csp.split('; ').find(rule => rule.startsWith('script-src '));
    assert.match(scripts, /'self'/);
    assert.match(scripts, /https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@/);
    assert.doesNotMatch(scripts, /unsafe-inline|unsafe-eval|\*/);
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(res.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.notEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
    if (path === '/api/state') assert.equal(res.headers.get('Cache-Control'), 'no-store');
    await res.text();
  }
});

test('C5 dados de demonstração têm quatro papéis e hashes com sais independentes', async t => {
  const { snapshot, api, state } = await localServer(t);
  const { users } = snapshot();
  assert.deepEqual(users.map(u => u.role).sort(), ['admin', 'atendente', 'caixa', 'cozinha']);
  assert.equal(new Set(users.map(u => u.salt)).size, users.length);
  assert.equal(new Set(users.map(u => u.passwordHash)).size, users.length);
  for (const user of users) {
    assert.ok(!Object.hasOwn(user, 'password'));
    assert.equal(user.passwordHash.length, 64);
  }
  const publicFields = ['id', 'login', 'name', 'role'];
  for (const user of (await state()).users) assert.deepEqual(Object.keys(user).sort(), publicFields);
  const { id, login } = users[0];
  const password = randomUUID();
  assert.equal((await api('PATCH', 'users/' + id, { password: 'curta' })).status, 400);
  const updated = await api('PATCH', 'users/' + id, { password });
  assert.equal(updated.status, 200);
  assert.deepEqual(Object.keys(updated.data.user).sort(), publicFields);
  assert.ok(!JSON.stringify(snapshot()).includes(password));
  const result = await api('POST', 'login', { login, password });
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.data.user).sort(), publicFields);
});

test('C5 Node aceita somente objetos JSON e rejeita formatos de upload sem gravar dados', async t => {
  const { request, state } = await localServer(t, fixture());
  const before = await state();
  for (const [type, content, status] of [
    ['application/json', 'null', 400],
    ['application/json', '[]', 400],
    ['application/json', '{', 400],
    ['application/json', JSON.stringify({ name: 'á'.repeat(524288) }), 413],
    ['application/xml', '<nota/>', 415],
    ['text/csv', 'nome,valor', 415],
    ['multipart/form-data', 'arquivo', 415]
  ]) {
    const res = await request('/api/tables', { method: 'POST', headers: { 'Content-Type': type }, body: content });
    assert.equal(res.status, status);
    assert.deepEqual(Object.keys(await res.json()), ['error']);
  }
  assert.deepEqual(await state(), before);
});

test('C5 Node rejeita quantidade inválida e usa apenas o preço do catálogo no pedido e na venda', async t => {
  const { api, state } = await localServer(t, fixture());
  const idempotencyKey = randomUUID();
  const submit = qty => api('POST', 'orders', {
    tableId: 'm', total: 0, idempotencyKey,
    items: [{ productId: 'p', qty, price: 0, total: 0, stock: 99 }]
  });
  for (const qty of [0, -1, 1.5, true, '2', 'NaN', null, 2147483648]) {
    assert.equal((await submit(qty)).status, 400);
  }
  assert.equal((await state()).products[0].stock, 2);
  const order = (await submit(2)).data.order;
  assert.equal(order.total, 2.46);
  assert.equal(order.items[0].price, 1.23);
  const sale = (await api('POST', 'tables/m/close', {
    paymentMethod: 'cartao', total: 100, idempotencyKey: randomUUID()
  })).data.sale;
  assert.equal(sale.total, 2.46);
  const current = await state();
  assert.equal(current.products[0].stock, 0);
  assert.equal(current.products[0].available, false);
  for (const row of [order, sale, ...current.orders, ...current.sales]) {
    assert.ok(!Object.hasOwn(row, 'idempotencyKey'));
  }
});
