'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { accountsDatabase } = require('../helpers/accounts-db');

const { login, one, rows, rejected, customer, order, counterOrder, checkout, shift } =
  accountsDatabase({ report: true });

async function report({ start = '2026-12-10', end = start, product = null, method = null, category = null } = {}) {
  const row = await one('select get_admin_sales_report($1, $2, $3, $4, $5) as report',
    [start, end, product, method, category]);
  return row.report;
}

const empty = { total: 0, by_method: { pix: 0, dinheiro: 0, cartao: 0 }, products: [], sales: [] };

test('R6 a RPC exige administrador ativo mesmo quando o caixa pode ler as vendas do turno', async () => {
  await rows('insert into pdv_shifts default values');
  await login('caixa');
  await order();
  const sale = await checkout([{ method: 'pix', amount_paid: 10.15 }]);
  assert.deepEqual(await one('select id from pdv_sales'), { id: sale.id });
  for (const role of ['atendente', 'cozinha', 'caixa', 'inativo', null, 'anon']) {
    await login(role);
    await rejected(() => report(), { code: '42501' });
  }
  await login('admin');
  await report();
});

test('R6 rejeita período invertido e meio de pagamento desconhecido', async () => {
  await login('admin');
  await rejected(() => report({ end: '2026-12-09' }), { code: '22023' });
  await rejected(() => report({ method: 'outro' }), { code: '22023' });
});

test('R6 inclui os dias completos de São Paulo, recupera vendas antigas e exclui cancelamentos', async () => {
  await login('admin', true);
  // Vendas de antes da 005 não têm parcelas nem dependem do turno aberto.
  await rows(`
    insert into pdv_sales (id, table_id, table_name, payment_method, total, items, closed_at)
    select id, 'm1', 'Mesa 1', method, 5,
           '[{"productId":"p","name":"Pão","category":"lanches","qty":1,"price":5}]'::jsonb,
           instant::timestamptz
    from (values
      ('antes', 'dinheiro', '2026-12-10 02:59:59.999999+00'),
      ('inicio', 'pix', '2026-12-10 03:00:00+00'),
      ('cancelada', 'dinheiro', '2026-12-10 16:00:00+00'),
      ('fim', 'cartao', '2026-12-12 02:59:59.999999+00'),
      ('depois', 'dinheiro', '2026-12-12 03:00:00+00')
    ) t(id, method, instant)
  `);
  await rows("update pdv_sales set status = 'canceled', cancel_reason = 'Teste' where id = 'cancelada'");
  await login('admin');
  const both = await report({ end: '2026-12-11' });
  assert.equal(both.total, 10);
  assert.deepEqual(both.by_method, { pix: 5, dinheiro: 0, cartao: 5 });
  assert.deepEqual(both.sales.map(s => s.id).sort(), ['fim', 'inicio']);
  assert.deepEqual(both.products, [{ product_id: 'p', name: 'Pão', qty: 2, total: 10 }]);
  assert.deepEqual((await report()).sales.map(s => s.id), ['inicio']);
  assert.deepEqual(await report({ start: '2026-12-01' }), empty);
});

async function salesPeriod() {
  return one(`select (min(closed_at) at time zone 'America/Sao_Paulo')::date::text as start,
    (max(closed_at) at time zone 'America/Sao_Paulo')::date::text as "end" from pdv_sales`);
}

test('R6 soma cada parcela aplicada e cada produto uma vez entre turnos, mesa e balcão', async () => {
  await login('admin');
  await rows("update pdv_products set price = 6 where id = 'a'");
  await rows("update pdv_products set price = 4, category = 'bebidas', name = 'Suco' where id = 'c'");
  const items = [{ productId: 'a', qty: 1 }, { productId: 'c', qty: 1 }];
  await order(items);
  await order(items);
  const mixed = await checkout([
    { method: 'pix', amount_paid: 2 },
    { method: 'dinheiro', amount_paid: 15 },
    { method: 'cartao', amount_paid: 5 },
    { method: 'pix', amount_paid: 3 }
  ]);
  await shift(mixed.shift_id);
  const client = await customer('Balcão', '1100009999');
  await counterOrder(client.id, [items[1]]);
  const counter = await checkout([{ method: 'cartao', amount_paid: 4 }], { customerId: client.id });
  await rows("update pdv_products set price = 99, name = 'Outro', category = 'outra' where id = 'c'");

  const period = await salesPeriod();
  const all = await report(period);
  assert.equal(all.total, 24);
  assert.deepEqual(all.by_method, { pix: 5, dinheiro: 10, cartao: 9 });
  assert.deepEqual(all.products, [
    { product_id: 'c', name: 'Suco', qty: 3, total: 12 },
    { product_id: 'a', name: 'Arroz', qty: 2, total: 12 }
  ]);
  assert.deepEqual(all.sales.map(s => s.id).sort(), [mixed.id, counter.id].sort());
  assert.equal(all.sales.some(s => 'idempotency_key' in s), false);
  assert.equal(JSON.stringify(all).includes(client.phone), false);

  const pix = await report({ ...period, method: 'pix' });
  assert.equal(pix.total, 5);
  assert.deepEqual(pix.by_method, { pix: 5, dinheiro: 0, cartao: 0 });
  assert.deepEqual(pix.sales.map(s => [s.id, s.total, s.filtered_total]), [[mixed.id, 20, 5]]);
  assert.deepEqual(pix.products.map(p => [p.product_id, p.qty, p.total]), [['a', 2, 3], ['c', 2, 2]]);

  const juice = await report({ ...period, category: 'bebidas' });
  assert.equal(juice.total, 12);
  assert.deepEqual(juice.by_method, { pix: 2, dinheiro: 4, cartao: 6 });
  assert.deepEqual(juice.products, [all.products[0]]);
  const cross = await report({ ...period, product: 'a', category: 'pratos', method: 'dinheiro' });
  assert.equal(cross.total, 6);
  assert.deepEqual(cross.sales.map(s => [s.id, s.filtered_total]), [[mixed.id, 6]]);
  assert.deepEqual(await report({ ...period, product: 'a', category: 'bebidas' }), empty);
});

test('R6 o rateio de centavos conserva a soma dos produtos e dos meios de pagamento', async () => {
  await login('admin');
  await rows('update pdv_products set price = 0.01');
  const ids = ['a', 'b', 'c'];
  const methods = ['pix', 'dinheiro', 'cartao'];
  await order(ids.map(productId => ({ productId, qty: 1 })));
  await checkout(methods.map(method => ({ method, amount_paid: 0.01 })));
  const period = await salesPeriod();
  const cents = amount => Math.round(amount * 100);
  const totals = { pix: 0, dinheiro: 0, cartao: 0 };
  for (const product of ids) {
    const filtered = await report({ ...period, product });
    assert.equal(filtered.total, 0.01);
    let sum = 0;
    for (const method of methods) {
      const portion = filtered.by_method[method];
      assert.ok(portion === 0 || portion === 0.01);
      assert.equal((await report({ ...period, product, method })).total, portion);
      totals[method] += cents(portion);
      sum += cents(portion);
    }
    assert.equal(sum, 1);
  }
  assert.deepEqual(totals, { pix: 1, dinheiro: 1, cartao: 1 });
});
