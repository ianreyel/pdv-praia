'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAppServer } = require('../server');

async function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-praia-test-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const server = createAppServer(dbPath);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          fs.rmSync(tmpDir, { recursive: true, force: true });
          resolve();
        });
      })
  };
}

async function api(baseUrl, pathName, options = {}) {
  const res = await fetch(`${baseUrl}${pathName}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('fluxo completo de login, pedido, cozinha e fechamento de caixa', async () => {
  const ctx = await startTestServer();
  try {
    // 1. Login inválido e válido
    const badLogin = await api(ctx.baseUrl, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ login: 'atendente', password: 'errada' })
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await api(ctx.baseUrl, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ login: 'atendente', password: '123' })
    });
    assert.equal(okLogin.status, 200);
    assert.equal(okLogin.data.user.role, 'atendente');

    // 2. Estado inicial com Mesas 1..4 livres
    const initial = await api(ctx.baseUrl, '/api/state');
    assert.equal(initial.data.tables.length, 4);
    assert.ok(initial.data.tables.every((t) => t.status === 'free'));

    // 3. Criar pedido igual ao exemplo do PDF (Peixe 1 x2 + Peixe 4 x2 = 100.00)
    const orderRes = await api(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        tableId: 'mesa-1',
        items: [
          { productId: 'p-peixe-1', qty: 2 },
          { productId: 'p-peixe-4', qty: 2 }
        ],
        note: 'Sem cebola'
      })
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.data.order.total, 100);
    assert.equal(orderRes.data.order.kitchenStatus, 'pending');

    const afterOrder = await api(ctx.baseUrl, '/api/state');
    const mesa1 = afterOrder.data.tables.find((t) => t.id === 'mesa-1');
    assert.equal(mesa1.status, 'occupied');

    // 4. Cozinha avança status: pending -> preparing -> ready
    const prepRes = await api(ctx.baseUrl, `/api/orders/${orderRes.data.order.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ kitchenStatus: 'preparing' })
    });
    assert.equal(prepRes.status, 200);
    assert.equal(prepRes.data.order.kitchenStatus, 'preparing');

    const readyRes = await api(ctx.baseUrl, `/api/orders/${orderRes.data.order.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ kitchenStatus: 'ready' })
    });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.data.order.kitchenStatus, 'ready');

    // 5. Fechar conta no Pix e liberar mesa
    const closeRes = await api(ctx.baseUrl, '/api/tables/mesa-1/close', {
      method: 'POST',
      body: JSON.stringify({ paymentMethod: 'pix' })
    });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.data.sale.total, 100);
    assert.equal(closeRes.data.table.status, 'free');

    const finalState = await api(ctx.baseUrl, '/api/state');
    assert.equal(finalState.data.sales.length, 1);
    assert.equal(finalState.data.sales[0].paymentMethod, 'pix');
  } finally {
    await ctx.close();
  }
});

test('gestão de produtos, estoque do peixe do dia e mesas', async () => {
  const ctx = await startTestServer();
  try {
    // Criar produto com estoque limitado de 2 unidades
    const prodRes = await api(ctx.baseUrl, '/api/products', {
      method: 'POST',
      body: JSON.stringify({
        category: 'peixes',
        name: 'Peixe do Dia',
        price: 45.5,
        stock: 2
      })
    });
    assert.equal(prodRes.status, 201);
    const prodId = prodRes.data.product.id;

    // Pedir 2 unidades deve zerar estoque e marcar indisponível
    const ord = await api(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        tableId: 'mesa-2',
        items: [{ productId: prodId, qty: 2 }]
      })
    });
    assert.equal(ord.status, 201);

    const state = await api(ctx.baseUrl, '/api/state');
    const updatedProd = state.data.products.find((p) => p.id === prodId);
    assert.equal(updatedProd.stock, 0);
    assert.equal(updatedProd.available, false);

    // Tentar pedir novamente esgotado deve retornar 409
    const ordFail = await api(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        tableId: 'mesa-3',
        items: [{ productId: prodId, qty: 1 }]
      })
    });
    assert.equal(ordFail.status, 409);

    // Adicionar Mesa 5 e remover
    const addMesa = await api(ctx.baseUrl, '/api/tables', {
      method: 'POST',
      body: JSON.stringify({ name: 'Mesa 5' })
    });
    assert.equal(addMesa.status, 201);

    const delMesa = await api(ctx.baseUrl, `/api/tables/${addMesa.data.table.id}`, {
      method: 'DELETE'
    });
    assert.equal(delMesa.status, 200);
  } finally {
    await ctx.close();
  }
});
