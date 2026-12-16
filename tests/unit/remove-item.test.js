'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountsDatabase } = require('../helpers/accounts-db');

const { db, login, users, one, rows, order, kitchen, remove, customer, counterOrder, close, rejected } =
  accountsDatabase({ removals: true });
const stock = () => one("select stock, available from pdv_products where id = 'a'");
const table = () => one("select status from pdv_tables where id = 'm1'");

test('R7 de 10 para 9 preserva o preço original, reativa o estoque e audita uma única vez', async () => {
  await login('admin');
  await rows("update pdv_products set stock = 10 where id = 'a'");
  const ticket = await order([{ productId: 'a', qty: 10, price: 0 }]);
  assert.deepEqual(await stock(), { stock: 0, available: false });
  await rows("update pdv_products set price = 20, goes_to_kitchen = false where id = 'a'");
  await kitchen(ticket.id, 'preparing');
  const key = randomUUID();
  const request = () => remove(ticket.id, 'a', key, "  Erro d'entrada  ");
  const result = await request();
  assert.deepEqual(await request(), result);
  assert.deepEqual(result.items, [{ ...ticket.items[0], qty: 9 }]);
  assert.equal(result.total, '91.35');
  assert.equal(result.bill_status, 'open');
  assert.equal(result.kitchen_status, 'preparing');
  assert.equal(result.has_kitchen_items, true);
  assert.deepEqual(await stock(), { stock: 1, available: true });
  assert.deepEqual(await table(), { status: 'occupied' });
  assert.deepEqual(await one(`select actor_id, entity_id, payload from pdv_audit_logs
    where action = 'remove_order_item_unit'`), {
    actor_id: users.admin, entity_id: ticket.id,
    payload: { order_id: ticket.id, product_id: 'a', qty_before: 10, qty_after: 9,
      idempotency_key: key, reason: "Erro d'entrada" }
  });
  const sale = await close();
  assert.equal(sale.total, result.total);
  assert.deepEqual(sale.items, result.items);
});

test('R7 só retira a linha zerada e encerra o preparo quando sai o último prato', async () => {
  await login('admin');
  await rows("update pdv_products set goes_to_kitchen = false where id = 'c'");
  const ticket = await order(['a', 'b', 'c'].map(productId => ({ productId, qty: 1 })));
  await kitchen(ticket.id, 'preparing');
  const first = await remove(ticket.id, 'b');
  assert.deepEqual(first.items, [ticket.items[0], ticket.items[2]]);
  assert.equal(first.kitchen_status, 'preparing');
  assert.equal(first.has_kitchen_items, true);
  const second = await remove(ticket.id, 'a');
  assert.deepEqual(second.items, [ticket.items[2]]);
  assert.equal(second.bill_status, 'open');
  assert.equal(second.total, '1.35');
  assert.equal(second.kitchen_status, 'not_required');
  assert.equal(second.has_kitchen_items, false);
  assert.deepEqual(await table(), { status: 'occupied' });
  await login('cozinha');
  assert.deepEqual(await rows('select id from pdv_orders'), []);
});

test('R7 cancela sem excluir, registra o motivo e libera a mesa só ao zerar o último pedido', async () => {
  await login('atendente');
  const first = await order();
  const second = await order();
  const key = randomUUID();
  const cancel = () => remove(first.id, 'a', key, '  Troca de pedido  ');
  const result = await cancel();
  assert.deepEqual(await cancel(), result);
  assert.deepEqual(result.items, []);
  assert.equal(result.total, '0.00');
  assert.equal(result.bill_status, 'canceled');
  assert.equal(result.kitchen_status, 'canceled');
  assert.equal(result.has_kitchen_items, false);
  assert.equal(result.canceled_by, users.atendente);
  assert.equal(result.cancel_reason, 'Troca de pedido');
  assert.deepEqual(await table(), { status: 'occupied' });
  assert.equal((await stock()).stock, 2);
  await login('caixa');
  const last = await one("select * from remove_order_item_unit($1, 'a', $2)", [second.id, randomUUID()]);
  assert.equal(last.canceled_by, users.caixa);
  assert.match(last.cancel_reason, /última unidade/);
  assert.deepEqual(await table(), { status: 'free' });
  assert.equal((await stock()).stock, 3);
  await login('admin');
  assert.equal((await rows("select id from pdv_orders where bill_status = 'canceled'")).length, 2);
  assert.deepEqual(await rows('select * from pdv_sales'), []);
  assert.deepEqual(await one(`select actor_id, payload->>'reason' as reason from pdv_audit_logs
    where action = 'cancel' and entity_id = $1`, [first.id]), { actor_id: users.atendente, reason: 'Troca de pedido' });
});

test('R7 reenvio da criação após remoções compara o carrinho original sem descontar estoque de novo', async () => {
  await login('atendente');
  const original = [{ productId: 'a', qty: 2 }];
  const key = randomUUID();
  const ticket = await order(original, key);
  const removalKey = randomUUID();
  const first = await remove(ticket.id, 'a', removalKey);
  assert.deepEqual(await order(original, key), first);
  await rejected(() => order(first.items, key), /outro pedido/);
  const last = await remove(ticket.id, 'a');
  assert.deepEqual(await remove(ticket.id, 'a', removalKey), last);
  assert.deepEqual(await order(original, key), last);
  assert.equal((await stock()).stock, 3);
  assert.deepEqual(await rows('select id from pdv_orders'), [{ id: ticket.id }]);
});

test('R8 balcão sem baixa de estoque notifica a cozinha no INSERT e em cada UPDATE, inclusive ao sair da fila', async () => {
  await login('admin');
  const { id } = await customer('Cliente');
  await rows("update pdv_products set goes_to_kitchen = false, stock = null where id = 'b'");
  await login('cozinha');
  await rows("select set_config('realtime.topic', 'pdv:state', true)");
  const messages = () => rows('select topic, event, payload, private from realtime.messages');
  const notice = { topic: 'pdv:state', event: 'refresh', payload: {}, private: true };
  const before = (await messages()).length;
  await login('atendente');
  const ticket = await counterOrder(id, [{ productId: 'c', qty: 2 }, { productId: 'b', qty: 1 }]);
  for (const qty of [2, 1, 0]) {
    await login('cozinha');
    assert.deepEqual((await messages()).slice(before), Array(3 - qty).fill(notice));
    const { visible } = await one("select get_pdv_state()->'orders' as visible");
    if (qty) {
      assert.equal(visible[0].items.length, 1);
      assert.equal(visible[0].items[0].qty, qty);
      await login('atendente');
      await remove(ticket.id, 'c');
    } else {
      assert.equal(visible, null);
    }
  }
  await login('admin');
  assert.equal((await one("select stock from pdv_products where id = 'c'")).stock, null);
  assert.equal((await remove(ticket.id, 'b')).bill_status, 'canceled');
  assert.deepEqual(await table(), { status: 'free' });
});

test('R7 o pedido legado tem linhas agrupadas e preços recalculados sem baixa adicional', async () => {
  await rows(`insert into pdv_orders (id, table_id, table_name, items, has_kitchen_items)
    values ('legado', 'm1', 'Mesa 1', $1, true)`, [JSON.stringify([
    { productId: 'a', qty: 1, price: 0, goes_to_kitchen: true },
    { productId: 'a', qty: 1, price: 0, goes_to_kitchen: true }
  ])]);
  await login('atendente');
  const ticket = await remove('legado', 'a');
  assert.equal(ticket.total, '10.15');
  assert.equal(ticket.items.length, 1);
  assert.equal(ticket.items[0].qty, 1);
  assert.equal((await stock()).stock, 4);
});

test('R7 se o cancelamento falha, a transação desfaz estoque, pedido, auditoria e chave', async () => {
  await db.exec("alter table pdv_audit_logs add constraint fail_cancel check (action <> 'cancel')");
  await login('admin');
  const ticket = await order();
  const key = randomUUID();
  await rejected(() => remove(ticket.id, 'a', key), { code: '23514' });
  assert.deepEqual(await one('select * from pdv_orders'), ticket);
  assert.equal((await stock()).stock, 2);
  assert.deepEqual(await table(), { status: 'occupied' });
  assert.deepEqual(await rows('select * from pdv_audit_logs'), []);
  await login('admin', true);
  await db.exec('alter table pdv_audit_logs drop constraint fail_cancel');
  await login('admin');
  assert.equal((await remove(ticket.id, 'a', key)).bill_status, 'canceled');
});
