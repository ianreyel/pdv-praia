'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { pdvDatabase } = require('../helpers/pdv-db');

const { db, users, login, rows, one, rejected, order, close, shift } = pdvDatabase();

test('C3 agrupa itens repetidos e desfaz toda a baixa se faltar estoque no último produto', async () => {
  await login('atendente');
  const items = [{ productId: 'a', qty: 1 }, { productId: 'b', qty: 1 }, { productId: 'b', qty: 1 }];
  const key = randomUUID();
  await rejected(() => order(items, key), /estoque insuficiente/);
  assert.deepEqual(await rows('select stock from pdv_products order by id'), [{ stock: 3 }, { stock: 1 }, { stock: null }]);
  assert.deepEqual(await rows('select distinct status from pdv_tables'), [{ status: 'free' }]);
  assert.deepEqual(await rows('select id from pdv_orders'), []);
  await order(items.slice(0, 2), key);
  assert.deepEqual(await one("select stock, available from pdv_products where id = 'b'"), { stock: 0, available: false });
  await rejected(() => order([items[1]], randomUUID(), 'm2'), /indisponível/);
});

test('C3 reenvio do mesmo carrinho não repete estoque e rejeita troca de autor ou conteúdo', async () => {
  await login('atendente');
  const key = randomUUID();
  const ticket = await order([{ productId: 'a', qty: 1 }, { productId: 'a', qty: 2 }], key);
  assert.equal(ticket.items.length, 1);
  assert.equal(ticket.total, '30.45');
  assert.equal((await order([{ productId: 'a', qty: 3 }], key)).id, ticket.id);
  await rejected(() => order(undefined, key), /Chave já utilizada/);
  await rejected(() => order([{ productId: 'a', qty: 3 }], key, 'm2'), /Chave já utilizada/);
  await login('caixa');
  await rejected(() => order([{ productId: 'a', qty: 3 }], key), /Chave já utilizada/);
  assert.deepEqual(await rows('select id from pdv_orders'), [{ id: ticket.id }]);
  assert.deepEqual(await one("select stock from pdv_products where id = 'a'"), { stock: 0 });
});

test('C3 falha na auditoria reverte venda, turno, liberação da mesa e baixa da conta', async () => {
  await login('admin', true);
  await db.exec(`
    create function fail_audit() returns trigger language plpgsql as $$
    begin raise exception 'Falha de teste'; end;
    $$;
    create trigger fail_audit before insert on pdv_audit_logs for each row execute function fail_audit();
  `);
  await login('caixa');
  const ticket = await order();
  const key = randomUUID();
  await rejected(() => close(key), /Falha de teste/);
  await login('admin');
  assert.deepEqual(await rows('select id from pdv_sales'), []);
  assert.deepEqual(await rows('select id from pdv_shifts'), []);
  assert.deepEqual(await one("select status from pdv_tables where id = 'm1'"), { status: 'occupied' });
  assert.deepEqual(await one('select id, bill_status, sale_id from pdv_orders'),
    { id: ticket.id, bill_status: 'open', sale_id: null });
  await login('admin', true);
  await db.exec('drop trigger fail_audit on pdv_audit_logs');
  await login('caixa');
  assert.equal((await close(key)).total, '10.15');
});

test('C3 fechamento repetido não cobra o próximo cliente nem duplica a auditoria', async () => {
  await login('caixa');
  const key = randomUUID();
  await order();
  const original = await close(key);
  await rejected(() => close(), /sem pedidos/);
  await rejected(() => close(key, 'm1', 'cartao'), /Chave já utilizada/);
  const next = await order([{ productId: 'c', qty: 2 }]);
  assert.equal((await close(key)).id, original.id);
  assert.deepEqual(await one("select id from pdv_orders where bill_status = 'open'"), { id: next.id });
  assert.deepEqual(await one("select status from pdv_tables where id = 'm1'"), { status: 'occupied' });
  await login('admin');
  await rejected(() => close(key), /Chave já utilizada/);
  assert.deepEqual(await rows('select entity_id, actor_id, action from pdv_audit_logs'),
    [{ entity_id: original.id, actor_id: users.caixa, action: 'close_table' }]);
  const sale = await close(randomUUID(), 'm1', 'dinheiro');
  assert.equal(sale.total, '2.70');
  assert.equal(sale.shift_id, original.shift_id);
});

test('C3 reenvio de fechamento de turno não encerra o próximo turno nem expõe vendas antigas', async () => {
  await login('caixa');
  const payment = randomUUID();
  await order();
  const sale = await close(payment);
  await login('admin');
  const key = randomUUID();
  const closed = await shift(sale.shift_id, key);
  assert.equal(closed.closed_by, users.admin);
  assert.ok(closed.closed_at);
  await login('caixa');
  await rejected(() => close(payment), { code: '42501' });
  assert.deepEqual(await rows('select id from pdv_sales'), []);
  await order();
  const next = await close(randomUUID(), 'm1', 'cartao');
  assert.notEqual(next.shift_id, sale.shift_id);
  await login('admin');
  assert.deepEqual(await shift(sale.shift_id, key), closed);
  await rejected(() => shift(next.shift_id, key), /Chave já utilizada/);
  await rejected(() => shift(sale.shift_id), /já encerrado/);
  assert.deepEqual(await rows('select id from pdv_shifts where closed_at is null'), [{ id: next.shift_id }]);
  assert.equal((await rows('select id from pdv_sales')).length, 2);
  assert.equal((await rows('select id from pdv_orders')).length, 2);
  assert.deepEqual(await rows("select payload from pdv_audit_logs where action = 'close_shift'"),
    [{ payload: { sale_count: 1, total: 10.15 } }]);
});

test('C3 recalcula pedido legado aberto pelo catálogo sem repetir baixa nem somar pedidos cancelados', async () => {
  await login('admin', true);
  await db.exec(`
    insert into pdv_orders (id, table_id, table_name, items, total, bill_status) values
      ('legado', 'm1', 'Mesa 1', '[{"productId":"a","qty":2,"price":1}]', 2, 'open'),
      ('cancelado', 'm1', 'Mesa 1', '[]', 100, 'canceled');
  `);
  await login('caixa');
  const sale = await close();
  assert.equal(sale.total, '20.30');
  assert.equal(sale.order_count, 1);
  assert.equal(sale.items[0].price, 10.15);
  assert.deepEqual(await one("select stock from pdv_products where id = 'a'"), { stock: 3 });
  assert.deepEqual(await one("select total from pdv_orders where id = 'legado'"), { total: '20.30' });
});
