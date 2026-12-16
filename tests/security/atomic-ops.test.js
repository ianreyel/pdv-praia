'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { pdvDatabase } = require('../helpers/pdv-db');

const { users, login, rows, one, rejected, order, kitchen, close, shift } = pdvDatabase();
const denied = { code: '42501' };
const invalid = { code: '22023' };

test('C3 exige perfil ativo e restringe a execução das quatro RPCs e das funções internas', async () => {
  for (const role of ['anon', null, 'inativo', 'cozinha', 'atendente', 'caixa']) {
    await login(role);
    if (!['atendente', 'caixa'].includes(role)) await rejected(() => order(), denied);
    if (role !== 'cozinha') await rejected(() => kitchen('p', 'preparing'), denied);
    if (role !== 'caixa') await rejected(() => close(), denied);
    await rejected(() => shift(randomUUID()), denied);
    await rejected(() => rows("select * from pdv_private.price_cart('[]', true)"), denied);
  }
});

test('C3 calcula preços, nome, autor e total no banco e mantém o preço do pedido até o fechamento', async () => {
  await login('atendente');
  const ticket = await order([
    { productId: 'a', qty: 2, price: 0, total: 0, name: 'Outro' },
    { productId: 'c', qty: 1 }
  ], randomUUID(), 'm1', ' sem sal ');
  assert.equal(ticket.note, 'sem sal');
  assert.equal(ticket.attendant_id, users.atendente);
  assert.equal(ticket.attendant_name, 'atendente');
  assert.deepEqual(ticket.items[0], { productId: 'a', name: 'Arroz', category: 'pratos', price: 10.15, qty: 2 });
  assert.equal(ticket.total, '21.65');
  assert.deepEqual(await rows('select stock from pdv_products order by id'), [{ stock: 1 }, { stock: 1 }, { stock: null }]);
  assert.deepEqual(await one("select status from pdv_tables where id = 'm1'"), { status: 'occupied' });

  await login('admin');
  await rows("update pdv_products set price = 25 where id = 'a'");
  await login('caixa');
  await order();
  const sale = await close();
  assert.equal(sale.total, '46.65');
  assert.equal(sale.order_count, 2);
  assert.equal(sale.items.length, 3);
  assert.equal(sale.closed_by, users.caixa);
  assert.ok(sale.shift_id);
  assert.deepEqual(await one("select status from pdv_tables where id = 'm1'"), { status: 'free' });
  assert.deepEqual(await rows('select distinct bill_status, kitchen_status, sale_id from pdv_orders'),
    [{ bill_status: 'closed', kitchen_status: 'delivered', sale_id: sale.id }]);
  assert.deepEqual(await rows('select * from pdv_audit_logs'), []);
});

test('C3 rejeita itens, valores, estoques, pagamentos e chaves inválidos', async () => {
  await login('admin');
  for (const qty of [null, 0, -1, 1.2, '1', 'NaN', true, {}, 2147483648]) {
    await rejected(() => order([{ productId: 'a', qty }]), invalid);
  }
  for (const items of [null, {}, [], [{}], [{ qty: 1 }], [{ productId: ' ', qty: 1 }]]) {
    await rejected(() => order(items), invalid);
  }
  await rejected(() => order(undefined, null), invalid);
  await rejected(() => close(null), invalid);
  await rejected(() => shift(randomUUID(), null), invalid);
  await rejected(() => rows("update pdv_products set price = 'NaN' where id = 'a'"), invalid);
  await rejected(() => rows("update pdv_products set price = -1 where id = 'a'"), invalid);
  await rejected(() => rows("update pdv_products set stock = -1 where id = 'a'"), invalid);
  await rejected(() => order(undefined, randomUUID(), 'ausente'), /Mesa inexistente/);
  await rows("update pdv_products set available = false where id = 'b'");
  await rejected(() => order([{ productId: 'b', qty: 1 }]), /indisponível/);
  await order();
  for (const payment of [null, '', 'outro']) {
    await rejected(() => close(randomUUID(), 'm1', payment), invalid);
  }
  assert.deepEqual(await rows('select bill_status from pdv_orders'), [{ bill_status: 'open' }]);
  assert.deepEqual(await rows('select id from pdv_sales'), []);
});

test('C3 permite apenas pending → preparing → ready em pedidos abertos para cozinha e admin', async () => {
  await login('caixa');
  const { id } = await order();
  await login('cozinha');
  for (const status of ['ready', 'delivered', 'canceled', null]) {
    await rejected(() => kitchen(id, status), /transição inválida/);
  }
  assert.equal((await kitchen(id, 'preparing')).kitchen_status, 'preparing');
  await rejected(() => kitchen(id, 'pending'), /transição inválida/);
  await login('admin');
  assert.equal((await kitchen(id, 'ready')).kitchen_status, 'ready');
  const second = await order();
  await close();
  await rejected(() => kitchen(second.id, 'preparing'), /transição inválida/);
});

test('C3 registra preço e papel, permite leitura da auditoria só ao admin e bloqueia edições', async () => {
  await login('admin');
  await rows("update pdv_products set price = 12 where id = 'a'");
  await rows("update profiles set role = 'caixa' where login = 'atendente'");
  assert.deepEqual(await rows('select actor_id, action, entity_id, payload from pdv_audit_logs order by action'), [
    { actor_id: users.admin, action: 'price_change', entity_id: 'a', payload: { old: 10.15, new: 12 } },
    { actor_id: users.admin, action: 'role_change', entity_id: users.atendente, payload: { old: 'atendente', new: 'caixa' } }
  ]);
  await rejected(() => rows("update pdv_audit_logs set payload = '{}'"), denied);
  await rejected(() => rows('insert into pdv_audit_logs default values'), denied);
  await login('cozinha');
  assert.deepEqual(await rows('select * from pdv_audit_logs'), []);
  await login('admin', true);
  await rejected(() => rows("update pdv_audit_logs set payload = '{}'"), denied);
});

test('C3 exige admin e motivo para cancelamento e mantém a venda e o pedido auditados', async () => {
  await login('admin');
  const ticket = await order();
  const sale = await close();
  const cancel = (reason) => rows("update pdv_sales set status = 'canceled', cancel_reason = $1", [reason]);
  await rejected(() => cancel('Revisão'), denied);
  // Exercita o gatilho como proprietário, mantendo o UID do operador. O cliente não tem UPDATE.
  await login('caixa', true);
  await rejected(() => cancel('Revisão'), denied);
  await login('admin', true);
  await rejected(() => cancel('  '), invalid);
  await rejected(() => rows("update pdv_sales set total = 0, status = 'canceled', cancel_reason = 'Teste'"), /inválida/);
  await cancel('Cobrança cancelada');
  await rows("update pdv_orders set bill_status = 'canceled', cancel_reason = 'Pedido cancelado'");
  await rejected(() => rows("update pdv_sales set status = 'completed'"), denied);
  await rejected(() => rows("update pdv_orders set bill_status = 'open'"), denied);
  await login('admin');
  assert.deepEqual(await one('select status, canceled_by, total from pdv_sales'),
    { status: 'canceled', canceled_by: users.admin, total: '10.15' });
  assert.deepEqual(await rows("select entity_id, actor_id, payload->>'reason' as reason from pdv_audit_logs where action = 'cancel' order by entity"), [
    { entity_id: ticket.id, actor_id: users.admin, reason: 'Pedido cancelado' },
    { entity_id: sale.id, actor_id: users.admin, reason: 'Cobrança cancelada' }
  ]);
  await shift(sale.shift_id);
  assert.deepEqual(await one("select payload from pdv_audit_logs where action = 'close_shift'"),
    { payload: { sale_count: 0, total: 0 } });
});
