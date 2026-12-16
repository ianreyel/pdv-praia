'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountsDatabase } = require('../helpers/accounts-db');

const { login, users, one, rows, order, close, kitchen, cancel, rejected, cancellationsReport } =
  accountsDatabase({ cancellations: true });
const denied = { code: '42501' };
const invalid = { code: '22023' };

test('R10 somente admin lê o histórico e nenhum papel pode inserir, editar, excluir ou truncar', async () => {
  await login('admin');
  const { id } = await order();
  const receipt = await cancel(id, 'a');
  for (const role of ['admin', 'cozinha', 'caixa', 'atendente', 'inativo', null, 'anon']) {
    await login(role);
    const read = () => rows('select id from pdv_cancellations');
    if (role === 'anon') await rejected(read, denied);
    else assert.deepEqual(await read(), role === 'admin' ? [{ id: receipt.id }] : []);
    await rejected(() => rows('insert into pdv_cancellations default values'), denied);
    await rejected(() => rows("update pdv_cancellations set reason = 'alterado'"), denied);
    await rejected(() => rows('delete from pdv_cancellations'), denied);
    await rejected(() => rows('truncate pdv_cancellations'), denied);
  }
  await login('admin', true);
  await rejected(() => rows("update pdv_cancellations set reason = 'alterado'"), denied);
  await rejected(() => rows('delete from pdv_cancellations'), denied);
  await rejected(() => rows('truncate pdv_cancellations'), denied);
  assert.equal((await one('select reason from pdv_cancellations')).reason, 'Cliente desistiu');
});

test('R11 os quatro papéis ativos podem cancelar pratos e o servidor identifica cada autor', async () => {
  await login('admin');
  const { id } = await order([{ productId: 'c', qty: 4 }]);
  const roles = ['admin', 'atendente', 'caixa', 'cozinha'];
  for (const role of roles) {
    await login(role);
    await cancel(id, 'c');
  }
  await login('admin');
  const authors = await rows('select canceled_by, canceled_by_role from pdv_cancellations order by canceled_by_role');
  assert.deepEqual(authors, roles.map(role => ({ canceled_by: users[role], canceled_by_role: role })));
});

test('R11 sem autenticação ou perfil ativo não é possível cancelar nem recuperar recibo', async () => {
  await login('admin');
  const { id } = await order([{ productId: 'a', qty: 2 }]);
  const key = randomUUID();
  await cancel(id, 'a', { key });
  for (const role of ['inativo', null, 'anon']) {
    await login(role);
    await rejected(() => cancel(id, 'a'), denied);
    await rejected(() => cancel(id, 'a', { key }), denied);
  }
  await login('admin');
  assert.equal((await one('select items from pdv_orders')).items[0].qty, 1);
});

test('R11 rejeita motivo em branco ou curto, chave ausente, quantidade inválida e itens sem preparo', async () => {
  await login('admin');
  await rows("update pdv_products set goes_to_kitchen = false where id = 'c'");
  const ticket = await order([{ productId: 'a', qty: 1 }, { productId: 'c', qty: 1 }]);
  await login('cozinha');
  for (const reason of [null, '', '    ', ' xy  ', '\t\r\n', '\nx\t']) {
    await rejected(() => cancel(ticket.id, 'a', { reason }), invalid);
  }
  for (const quantity of [null, 0, -1, 2]) await rejected(() => cancel(ticket.id, 'a', { quantity }), invalid);
  await rejected(() => cancel(ticket.id, 'a', { quantity: 1.5 }), { code: '22P02' });
  await rejected(() => cancel(ticket.id, 'a', { forceWaste: null }), invalid);
  await rejected(() => cancel(ticket.id, 'a', { key: null }), invalid);
  await rejected(() => rows("select cancel_dish_item($1, 'a')", [ticket.id]), invalid);
  for (const product of ['c', 'b', null, "a' OR '1'='1"]) {
    await rejected(() => cancel(ticket.id, product), invalid);
  }
  await rejected(() => cancel('inexistente', 'a'), invalid);
  await login('admin');
  assert.deepEqual(await one('select * from pdv_orders'), ticket);
  assert.deepEqual(await rows('select id from pdv_cancellations'), []);
});

test('R11 a mesma chave exige autor, pedido, prato, quantidade, motivo e indicador de desperdício iguais', async () => {
  await login('admin');
  const { id } = await order([{ productId: 'a', qty: 3 }, { productId: 'b', qty: 1 }]);
  const other = await order([{ productId: 'c', qty: 1 }]);
  await kitchen(id, 'preparing');
  const key = randomUUID();
  const reason = "D'água <teste>";
  const initial = await cancel(id, 'a', { key, reason });
  for (const change of [{ quantity: 2 }, { reason: 'outro' }, { forceWaste: true }]) {
    await rejected(() => cancel(id, 'a', { key, reason, ...change }), invalid);
  }
  await rejected(() => cancel(id, 'b', { key, reason }), invalid);
  await rejected(() => cancel(other.id, 'a', { key, reason }), invalid);
  await login('caixa');
  await rejected(() => cancel(id, 'a', { key, reason }), invalid);
  await login('admin');
  assert.deepEqual(await cancel(id, 'a', { key, reason }), initial);
  assert.deepEqual(await one('select reason from pdv_cancellations'), { reason });
  assert.equal((await one('select items from pdv_orders where id = $1', [id])).items[0].qty, 2);
});

test('R11 nenhuma função cancela prato pago e a cozinha não ganha permissão de cancelamento livre', async () => {
  await login('admin');
  const { id } = await order();
  await login('cozinha', true);
  await rejected(() => rows(`update pdv_orders set items = '[]', total = 0, has_kitchen_items = false,
    bill_status = 'canceled', cancel_reason = 'sem registro', updated_at = clock_timestamp()`), denied);
  await login('admin');
  const sale = await close();
  const paid = await one('select * from pdv_orders');
  for (const role of ['cozinha', 'atendente', 'caixa', 'admin']) {
    await login(role);
    await rejected(() => cancel(id, 'a'), invalid);
  }
  assert.deepEqual(await one('select * from pdv_sales'), sale);
  assert.deepEqual(await one('select * from pdv_orders'), paid);
  assert.deepEqual(await rows('select id from pdv_cancellations'), []);
  assert.equal((await one("select stock from pdv_products where id = 'a'")).stock, 2);
});

test('R12 relatório exige admin ativo antes de validar filtros (42501 para usuário sem permissão)', async () => {
  for (const role of ['atendente', 'caixa', 'cozinha', 'inativo', null, 'anon']) {
    await login(role);
    await rejected(() => cancellationsReport(), denied);
    await rejected(() => cancellationsReport({ classification: 'outro' }), denied);
  }
  await login('admin');
  for (const filter of [{ start: null }, { end: 'infinity' }, { end: '2019-01-01' },
    { classification: null }, { classification: 'outro' }]) {
    await rejected(() => cancellationsReport(filter), invalid);
  }
  assert.deepEqual((await cancellationsReport()).cancellations, []);
});
