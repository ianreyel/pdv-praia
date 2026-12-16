'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountsDatabase } = require('../helpers/accounts-db');

const { db, login, users, one, rows, order, close, kitchen, cancel, remove, rejected,
  customer, counterOrder, cancellationsReport } = accountsDatabase({ cancellations: true });
const stock = () => one("select stock, available from pdv_products where id = 'a'");
const table = () => one("select status from pdv_tables where id = 'm1'");
const ticket = id => one('select * from pdv_orders where id = $1', [id]);
const invalid = { code: '22023' };
const empty = { quantity: 0, total: 0 };

test('R11 pending devolve a quantidade exata, preserva os dados originais e audita uma vez', async () => {
  await login('admin');
  const { id } = await order([{ productId: 'a', qty: 3, price: 0 }]);
  assert.deepEqual(await stock(), { stock: 0, available: false });
  await rows("update pdv_products set price = 80, name = 'Novo', goes_to_kitchen = false where id = 'a'");
  await login('cozinha');
  const key = randomUUID();
  const send = () => cancel(id, 'a', { quantity: 2, reason: "  Erro d'entrada  ", key });
  const receipt = await send();
  assert.deepEqual(receipt, {
    id: receipt.id, order_id: id, product_id: 'a', quantity: 2, origin_stage: 'pending',
    classification: 'cancelamento', stock_restored: true
  });
  assert.deepEqual(await send(), receipt);
  await login('admin');
  assert.deepEqual(await stock(), { stock: 2, available: true });
  const current = await ticket(id);
  assert.equal(current.items[0].qty, 1);
  assert.equal(current.total, '10.15');
  assert.equal(current.has_kitchen_items, true);
  assert.equal(current.kitchen_status, 'pending');
  assert.deepEqual(await table(), { status: 'occupied' });
  const record = await one('select * from pdv_cancellations');
  assert.equal(record.idempotency_key, key);
  assert.equal(record.product_name, 'Arroz');
  assert.equal(record.unit_price, '10.15');
  assert.equal(record.total_lost, '20.30');
  assert.equal(record.table_name, 'Mesa 1');
  assert.equal(record.canceled_by, users.cozinha);
  assert.equal(record.canceled_by_role, 'cozinha');
  assert.equal(record.reason, "Erro d'entrada");
  const audit = await one("select actor_id, entity_id, payload from pdv_audit_logs where action = 'cancel_dish_item'");
  assert.equal(audit.actor_id, users.cozinha);
  assert.equal(audit.entity_id, id);
  assert.equal(audit.payload.cancellation_id, receipt.id);
  assert.equal(audit.payload.qty_before, 3);
  assert.equal(audit.payload.qty_after, 1);
  assert.equal(audit.payload.reason, record.reason);
  assert.equal((await close()).total, '10.15');
  await login('cozinha');
  assert.deepEqual(await send(), receipt);
});

for (const stage of ['pending', 'preparing', 'ready', 'delivered']) {
  test('R11 desperdício ' + stage + (stage === 'pending' ? ' forçado' : '') + ' não repõe estoque nem reinicia preparo', async () => {
    await login('admin');
    const { id } = await order([{ productId: 'a', qty: 3 }]);
    if (stage !== 'pending') await kitchen(id, 'preparing');
    if (['ready', 'delivered'].includes(stage)) await kitchen(id, 'ready');
    if (stage === 'delivered') await kitchen(id, 'delivered');
    const receipt = await cancel(id, 'a', { quantity: 2, forceWaste: stage === 'pending' });
    assert.equal(receipt.classification, 'desperdicio');
    assert.equal(receipt.origin_stage, stage);
    assert.equal(receipt.stock_restored, false);
    assert.deepEqual(await stock(), { stock: 0, available: false });
    assert.equal((await ticket(id)).kitchen_status, stage);
    assert.equal((await ticket(id)).total, '10.15');
    assert.equal((await one('select total_lost from pdv_cancellations')).total_lost, '20.30');
  });
}

test('R11 a cozinha cancela o último prato com várias unidades sem liberar mesa com outro pedido', async () => {
  await login('atendente');
  const first = await order([{ productId: 'a', qty: 3 }]);
  const second = await order([{ productId: 'c', qty: 1 }]);
  await login('cozinha');
  const key = randomUUID();
  const receipt = await cancel(first.id, 'a', { quantity: 3, key });
  assert.deepEqual(await cancel(first.id, 'a', { quantity: 3, key }), receipt);
  await rejected(() => cancel(first.id, 'a'), invalid);
  await login('admin');
  const canceled = await ticket(first.id);
  assert.equal(canceled.bill_status, 'canceled');
  assert.equal(canceled.kitchen_status, 'canceled');
  assert.equal(canceled.has_kitchen_items, false);
  assert.equal(canceled.total, '0.00');
  assert.deepEqual(canceled.items, []);
  assert.equal(canceled.canceled_by, users.cozinha);
  assert.equal(canceled.cancel_reason, 'Cliente desistiu');
  assert.equal((await stock()).stock, 3);
  assert.deepEqual(await table(), { status: 'occupied' });
  await login('caixa');
  const { result } = await one(`select cancel_dish_item($1, 'c', p_reason => 'Fim', p_idempotency_key => $2) as result`,
    [second.id, randomUUID()]);
  assert.equal(result.quantity, 1);
  assert.equal(result.classification, 'cancelamento');
  assert.equal(result.stock_restored, false);
  assert.deepEqual(await table(), { status: 'free' });
  assert.equal((await rows('select * from pdv_orders')).length, 2);
  assert.deepEqual(await rows('select * from pdv_sales'), []);
});

test('R11 o último prato do balcão sai do KDS via refresh e o restante da conta continua aberto', async () => {
  await login('admin');
  await rows("update pdv_products set goes_to_kitchen = false where id = 'c'");
  const person = await customer('Ana', '999999999');
  const { id } = await counterOrder(person.id, [{ productId: 'a', qty: 1 }, { productId: 'c', qty: 2 }]);
  await kitchen(id, 'preparing');
  await kitchen(id, 'ready');
  await login('cozinha');
  await rows("select set_config('realtime.topic', 'pdv:state', true)");
  const notices = () => rows('select topic, event, payload, private from realtime.messages');
  const initial = (await notices()).length;
  const receipt = await cancel(id, 'a');
  assert.equal(receipt.classification, 'desperdicio');
  assert.deepEqual((await notices()).slice(initial), [{ topic: 'pdv:state', event: 'refresh', payload: {}, private: true }]);
  assert.deepEqual(await rows('select id from pdv_orders'), []);
  await login('admin');
  const updated = await ticket(id);
  assert.equal(updated.kitchen_status, 'not_required');
  assert.equal(updated.has_kitchen_items, false);
  assert.equal(updated.bill_status, 'open');
  assert.equal(updated.total, '2.70');
  assert.deepEqual(updated.items.map(item => item.productId), ['c']);
  const { cancellations } = await cancellationsReport();
  assert.equal(cancellations[0].table_id, null);
  assert.equal(cancellations[0].customer_id, person.id);
  assert.equal(cancellations[0].customer_name, 'Ana');
  assert.equal(cancellations[0].canceled_by_name, 'cozinha');
  assert.equal(cancellations[0].origin_stage, 'ready');
  assert.ok(!JSON.stringify(cancellations).includes('999999999'));
});

test('R11 retentativa de criação confere as quantidades originais após baixa unitária e cancelamento', async () => {
  await login('atendente');
  const items = [{ productId: 'a', qty: 3 }, { productId: 'b', qty: 1 }];
  const key = randomUUID();
  const { id } = await order(items, key);
  await remove(id, 'a');
  await cancel(id, 'a', { quantity: 2 });
  await rejected(() => order([{ productId: 'b', qty: 1 }], key), /outro pedido/);
  assert.deepEqual(await order(items, key), await ticket(id));
  await cancel(id, 'b');
  assert.equal((await order(items, key)).bill_status, 'canceled');
  assert.equal((await stock()).stock, 3);
  assert.deepEqual(await rows('select id from pdv_orders'), [{ id }]);
});

test('R11 pedido legado usa preço e horário do banco mesmo se o protótipo enviou dados incorretos', async () => {
  await rows(`insert into pdv_orders (id, table_id, table_name, items, has_kitchen_items, updated_at)
    values ('antigo', 'm1', 'Mesa 1', $1, true, '2100-01-01')`, [JSON.stringify([
    { productId: 'a', qty: 1, price: 0, goes_to_kitchen: true },
    { productId: 'a', qty: 1, price: 1, goes_to_kitchen: true }
  ])]);
  await login('cozinha');
  await cancel('antigo', 'a', { quantity: 2 });
  await login('admin');
  const report = await cancellationsReport();
  assert.equal(report.cancellations[0].total_lost, 20.30);
  assert.equal((await ticket('antigo')).bill_status, 'canceled');
});

test('R11 o gatilho aceita a remoção unitária anterior em item sem preparo sem registrar perda de prato', async () => {
  await login('admin');
  await rows("update pdv_products set goes_to_kitchen = false where id = 'c'");
  const { id } = await order([{ productId: 'c', qty: 1 }]);
  await login('atendente');
  assert.equal((await remove(id, 'c')).bill_status, 'canceled');
  await login('admin');
  assert.deepEqual(await rows('select * from pdv_cancellations'), []);
});

test('R11 falha na auditoria reverte conta, estoque, cancelamento e chave de retentativa', async () => {
  await db.exec("alter table pdv_audit_logs add constraint fail_dish check (action <> 'cancel_dish_item')");
  await login('admin');
  const original = await order();
  const key = randomUUID();
  await rejected(() => cancel(original.id, 'a', { key }), { code: '23514' });
  assert.deepEqual(await ticket(original.id), original);
  assert.equal((await stock()).stock, 2);
  assert.deepEqual(await table(), { status: 'occupied' });
  assert.deepEqual(await rows('select * from pdv_cancellations'), []);
  assert.deepEqual(await rows('select * from pdv_audit_logs'), []);
  await login('admin', true);
  await db.exec('alter table pdv_audit_logs drop constraint fail_dish');
  await login('admin');
  assert.equal((await cancel(original.id, 'a', { key })).stock_restored, true);
});

test('R12 filtros afetam resumo, ranking por unidades e detalhes, sem expor a chave', async () => {
  await login('admin');
  const { id } = await order([{ productId: 'a', qty: 3 }, { productId: 'c', qty: 4 }]);
  await cancel(id, 'a');
  await kitchen(id, 'preparing');
  await cancel(id, 'c', { quantity: 4 });
  await cancel(id, 'a', { quantity: 2 });
  const report = await cancellationsReport();
  assert.deepEqual(report.summary, {
    cancelamento: { quantity: 1, total: 10.15 }, desperdicio: { quantity: 6, total: 25.70 }
  });
  assert.deepEqual(report.ranking, [
    { product_id: 'c', product_name: 'Couve', quantity: 4, total_lost: 5.40 },
    { product_id: 'a', product_name: 'Arroz', quantity: 3, total_lost: 30.45 }
  ]);
  assert.equal(report.cancellations.length, 3);
  assert.ok(report.cancellations.every(row => !('idempotency_key' in row)));
  const filtered = await cancellationsReport({ classification: 'desperdicio', productId: 'a' });
  assert.deepEqual(filtered.summary, { cancelamento: empty, desperdicio: { quantity: 2, total: 20.30 } });
  assert.equal(filtered.ranking[0].quantity, 2);
  assert.equal(filtered.cancellations.length, 1);
  assert.equal(filtered.cancellations[0].origin_stage, 'preparing');
  assert.deepEqual(await cancellationsReport({ classification: 'cancelamento', productId: 'c' }), {
    summary: { cancelamento: empty, desperdicio: empty }, ranking: [], cancellations: []
  });
});

test('R12 inclui o último microssegundo do dia em São Paulo e ordena do mais recente ao mais antigo', async () => {
  await login('admin', true);
  const { id } = await order();
  await rows(`insert into pdv_cancellations
    (id, idempotency_key, order_id, table_id, table_name, product_id, product_name, category,
     quantity, unit_price, origin_stage, classification, reason, canceled_by, canceled_by_name, canceled_by_role, created_at)
    select label, gen_random_uuid(), $1, 'm1', 'Mesa 1', 'a', 'Arroz', 'pratos', 1, 10.15, 'pending',
      'cancelamento', 'Teste', auth.uid(), 'Admin', 'admin', instant::timestamptz
    from (values ('antes','2026-12-10 02:59:59.999999+00'), ('inicio','2026-12-10 03:00:00+00'),
       ('fim','2026-12-11 02:59:59.999999+00'), ('depois','2026-12-11 03:00:00+00')) t(label,instant)`, [id]);
  await login('admin');
  const { report } = await one("select get_cancellations_report('2026-12-10','2026-12-10') as report");
  assert.deepEqual(report.cancellations.map(c => c.id), ['fim', 'inicio']);
  assert.equal(report.summary.cancelamento.total, 20.30);
});
