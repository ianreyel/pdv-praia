'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountsDatabase } = require('../helpers/accounts-db');

const { db, login, one, rows, rejected, customer, counterOrder, order, checkout, close, shift } =
  accountsDatabase();

const parts = [{ method: 'pix', amount_paid: 5 }, { method: 'dinheiro', amount_paid: 10 }];
const conflict = /Chave já utilizada/;

test('R4 o reenvio de um pedido não duplica estoque nem transfere o pedido para outro titular', async () => {
  await login('atendente');
  const first = await customer('João');
  const second = await customer('João');
  const key = randomUUID();
  const ticket = await counterOrder(first.id, undefined, key);
  assert.deepEqual(await counterOrder(first.id, undefined, key), ticket);
  await rejected(() => counterOrder(second.id, undefined, key), conflict);
  await rejected(() => order(undefined, key), conflict);
  await login('caixa');
  await rejected(() => counterOrder(first.id, undefined, key), conflict);
  assert.deepEqual(await one('select id from pdv_orders'), { id: ticket.id });
  assert.deepEqual(await one("select stock from pdv_products where id = 'a'"), { stock: 2 });
  assert.deepEqual(await rows("select id from pdv_tables where status = 'occupied'"), []);
});

test('R4 inativar um cadastro bloqueia novos pedidos e ainda permite quitar o saldo aberto', async () => {
  await login('atendente');
  const { id } = await customer('Balcão');
  await counterOrder(id);
  await login('admin', true);
  await rows('update pdv_customers set active = false where id = $1', [id]);
  await login('caixa');
  await rejected(() => counterOrder(id), { code: '22023' });
  const sale = await checkout(parts, { customerId: id });
  assert.equal(sale.total, '10.15');
  assert.equal(sale.customer_id, id);
  assert.deepEqual(await rows("select id from pdv_orders where bill_status = 'open'"), []);
});

test('R5 o recibo de balcão é idempotente e não quita a próxima conta do mesmo cliente', async () => {
  await login('caixa');
  const first = await customer('Balcão');
  const second = await customer('Outro cliente');
  const options = { customerId: first.id, key: randomUUID() };
  await counterOrder(first.id);
  await counterOrder(first.id, [{ productId: 'c', qty: 2 }]);
  const sale = await checkout(parts, options);
  assert.equal(sale.total, '12.85');
  assert.equal(sale.order_count, 2);
  assert.equal(sale.payments[1].change_amount, 2.15);
  const next = await counterOrder(first.id);
  const other = await counterOrder(second.id);
  assert.deepEqual(await checkout(parts, options), sale);
  await rejected(() => checkout([{ method: 'dinheiro', amount_paid: 20 }], options), conflict);
  await rejected(() => checkout(parts, { ...options, customerId: second.id }), conflict);
  await rejected(() => checkout(parts, { key: options.key }), conflict);
  await login('admin');
  await rejected(() => checkout(parts, options), conflict);
  assert.deepEqual(await rows('select id from pdv_sales'), [{ id: sale.id }]);
  assert.deepEqual((await rows("select id from pdv_orders where bill_status = 'open' order by id")).map(o => o.id),
    [next.id, other.id].sort());
  const log = await one("select entity_id, payload from pdv_audit_logs where action = 'close_account'");
  assert.equal(log.entity_id, sale.id);
  assert.deepEqual(log.payload.payments, sale.payments);
  await shift(sale.shift_id);
  await login('caixa');
  await rejected(() => checkout(parts, options), { code: '42501' });
});

test('R5 falha ao auditar o fechamento misto desfaz venda, turno e liberação da conta', async () => {
  await db.exec(`
    create function fail_audit() returns trigger language plpgsql as $$
    begin raise exception 'Falha simulada'; end;
    $$;
    create trigger fail_audit before insert on pdv_audit_logs for each row execute function fail_audit();
  `);
  await login('admin');
  const ticket = await order();
  const key = randomUUID();
  await rejected(() => checkout(parts, { key }), /Falha simulada/);
  assert.deepEqual(await rows('select id from pdv_sales'), []);
  assert.deepEqual(await rows('select id from pdv_shifts'), []);
  assert.deepEqual(await one('select id, bill_status, sale_id from pdv_orders'),
    { id: ticket.id, bill_status: 'open', sale_id: null });
  assert.equal((await one("select status from pdv_tables where id = 'm1'")).status, 'occupied');
  await login('admin', true);
  await db.exec('drop trigger fail_audit on pdv_audit_logs');
  await login('caixa');
  assert.equal((await checkout(parts, { key })).total, '10.15');
});

test('R5 fechamento simples e fechamento por parcelas preservam a conta da mesa e a chave original', async () => {
  await login('caixa');
  const key = randomUUID();
  await order();
  const sale = await close(key);
  assert.equal(sale.payment_method, 'pix');
  assert.deepEqual(sale.payments, [
    { method: 'pix', amount_paid: 10.15, amount_applied: 10.15, change_amount: 0 }
  ]);
  await order();
  assert.deepEqual(await close(key), sale);
  await rejected(() => checkout(parts, { key }), conflict);
  const nextKey = randomUUID();
  const next = await checkout(parts, { key: nextKey });
  await rejected(() => close(nextKey), conflict);
  assert.deepEqual(await checkout(parts, { key: nextKey }), next);
  assert.equal((await one("select status from pdv_tables where id = 'm1'")).status, 'free');
});

test('R5 pedido legado é recalculado sem nova baixa e uma tentativa insuficiente não altera o original', async () => {
  await rows(`insert into pdv_orders (id, table_id, table_name, items, total, has_kitchen_items, kitchen_status)
    values ('antigo', 'm1', 'Mesa 1', '[{"productId":"a","qty":1,"price":1,"goes_to_kitchen":false}]',
            1, false, 'not_required')`);
  await login('admin');
  const key = randomUUID();
  await rejected(() => checkout([{ method: 'pix', amount_paid: 1 }], { key }), { code: '22023' });
  assert.equal((await one("select total from pdv_orders where id = 'antigo'")).total, '1.00');
  const sale = await checkout(parts, { key });
  assert.equal(sale.total, '10.15');
  assert.equal(sale.items[0].goes_to_kitchen, false);
  assert.equal((await one("select kitchen_status from pdv_orders where id = 'antigo'")).kitchen_status, 'not_required');
  assert.equal((await one("select stock from pdv_products where id = 'a'")).stock, 3);
});
