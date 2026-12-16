'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountsDatabase } = require('../helpers/accounts-db');

const { login, one, rows, order, close, remove, rejected } = accountsDatabase({ removals: true });
const denied = { code: '42501' };
const invalid = { code: '22023' };

test('R7 cozinha, anônimo, perfil inativo e sessão ausente não removem nem repetem remoção', async () => {
  await login('caixa');
  const ticket = await order([{ productId: 'a', qty: 2 }]);
  const key = randomUUID();
  const result = await remove(ticket.id, 'a', key);
  for (const role of ['cozinha', 'anon', 'inativo', null]) {
    await login(role);
    await rejected(() => remove(ticket.id, 'a'), denied);
    await rejected(() => remove(ticket.id, 'a', key), denied);
  }
  await login('admin');
  assert.deepEqual(await one('select * from pdv_orders'), result);
  assert.equal((await one("select stock from pdv_products where id = 'a'")).stock, 2);
  assert.equal((await rows("select id from pdv_audit_logs where action = 'remove_order_item_unit'")).length, 1);
});

test('R7 fechamento impede remoção por qualquer papel e preserva recibo, histórico e estoque', async () => {
  await login('admin');
  const ticket = await order();
  const sale = await close();
  const paid = await one('select * from pdv_orders');
  for (const role of ['admin', 'caixa', 'atendente']) {
    await login(role);
    await rejected(() => remove(ticket.id, 'a'), /não está aberto/);
  }
  await login('admin');
  assert.deepEqual(await one('select * from pdv_orders'), paid);
  assert.deepEqual(await one('select * from pdv_sales'), sale);
  assert.deepEqual(await rows("select id from pdv_audit_logs where action = 'remove_order_item_unit'"), []);
  assert.equal((await one("select stock from pdv_products where id = 'a'")).stock, 2);
});

test('R7 chave obrigatória e vinculada ao autor, pedido, produto e motivo', async () => {
  await login('atendente');
  const ticket = await order([{ productId: 'a', qty: 2 }, { productId: 'b', qty: 1 }]);
  const second = await order();
  const key = randomUUID();
  const reason = "Revisão d'água <teste>";
  await rejected(() => remove(ticket.id, 'a', null), invalid);
  await rejected(() => remove(ticket.id, 'a', 'invalida'), { code: '22P02' });
  await rejected(() => remove('inexistente', 'a', key), invalid);
  await rejected(() => remove(ticket.id, "a' OR '1'='1", key), invalid);
  await rejected(() => remove(ticket.id, 'c', key), invalid);
  const result = await remove(ticket.id, 'a', key, reason);
  await rejected(() => remove(ticket.id, 'b', key, reason), invalid);
  await rejected(() => remove(second.id, 'a', key, reason), invalid);
  await rejected(() => remove(ticket.id, 'a', key, 'outro'), invalid);
  assert.deepEqual(await remove(ticket.id, 'a', key, reason), result);
  await login('admin');
  await rejected(() => remove(ticket.id, 'a', key, reason), invalid);
  assert.deepEqual(await one("select payload->>'reason' as reason from pdv_audit_logs"), { reason });
  assert.equal((await one("select stock from pdv_products where id = 'a'")).stock, 1);
});

test('R7 a última unidade não concede UPDATE direto, cancelamento livre ou alteração de vendas', async () => {
  await login('atendente');
  const ticket = await order();
  const cancel = () => rows("update pdv_orders set bill_status = 'canceled', cancel_reason = 'teste'");
  const erase = () => rows(`update pdv_orders set bill_status = 'canceled', cancel_reason = 'teste',
    items = '[]', total = 0, has_kitchen_items = false`);
  for (const role of ['atendente', 'caixa', 'admin']) {
    await login(role);
    await rejected(erase, denied);
    await rejected(() => rows("insert into pdv_audit_logs default values"), denied);
  }
  // Exercitar o gatilho independentemente dos privilégios de tabela do cliente.
  await login('caixa', true);
  await rejected(cancel, denied);
  await rejected(erase, denied);
  await login('admin', true);
  await rejected(erase, /inválida/);
  await rejected(() => rows("update pdv_orders set bill_status = 'canceled'"), invalid);
  await login('caixa');
  const canceled = await remove(ticket.id, 'a');
  await rejected(() => remove(ticket.id, 'a'), /não está aberto/);
  await login('admin', true);
  await rejected(() => rows('delete from pdv_orders'), denied);
  await rejected(() => rows("update pdv_orders set bill_status = 'open'"), denied);
  await rejected(() => rows('delete from pdv_audit_logs'), denied);
  assert.deepEqual(await one('select * from pdv_orders'), canceled);
  const other = await order();
  const sale = await close();
  const cancelSale = () => rows("update pdv_sales set status = 'canceled', cancel_reason = 'Revisão'");
  await login('caixa', true);
  await rejected(cancelSale, denied);
  await login('admin', true);
  await cancelSale();
  assert.equal((await one('select status from pdv_sales where id = $1', [sale.id])).status, 'canceled');
  assert.equal((await one('select bill_status from pdv_orders where id = $1', [other.id])).bill_status, 'closed');
});
