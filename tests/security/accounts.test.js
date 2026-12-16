'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountsDatabase } = require('../helpers/accounts-db');

const {
  login, rows, one, rejected, order, kitchen, customer, counterOrder, checkout
} = accountsDatabase();
const denied = { code: '42501' };
const invalid = { code: '22023' };
const state = async () => (await one('select get_pdv_state() as state')).state;
const exact = [
  { method: 'dinheiro', amount_paid: 4 },
  { method: 'pix', amount_paid: 6.15 }
];

test('R4 atendente, caixa e admin cadastram e consultam clientes com telefone opcional', async () => {
  for (const role of ['atendente', 'caixa', 'admin']) {
    await login(role);
    const name = "D'Ávila " + role;
    const phone = role === 'atendente' ? null : '1100000000';
    const saved = await customer(name, phone);
    assert.equal(saved.active, true);
    assert.ok(saved.created_at);
    assert.deepEqual(await one('select name, phone from pdv_customers where id = $1', [saved.id]), { name, phone });
    const visible = (await state()).customers.find(c => c.id === saved.id);
    assert.equal(visible.name, name);
    assert.equal(visible.phone, phone);
  }
  await rejected(() => customer(null), { code: '23502' });
  await rejected(() => customer('   '), { code: '23514' });
});

test('R4 a cozinha prepara o pedido de balcão sem receber o telefone do cliente', async () => {
  await login('atendente');
  const { id, name, phone } = await customer('Cliente do balcão', '1100001234');
  const ticket = await counterOrder(id);
  assert.equal(ticket.table_id, null);
  assert.equal(ticket.customer_id, id);
  assert.equal(ticket.table_name, name);
  await login('cozinha');
  assert.deepEqual(await rows('select phone from pdv_customers'), []);
  await rejected(() => customer('Outro'), denied);
  await rejected(() => counterOrder(id), denied);
  const view = await state();
  assert.deepEqual(view.customers ?? [], []);
  assert.equal(view.orders[0].id, ticket.id);
  assert.equal(view.orders[0].table_name, name);
  const preparing = await kitchen(ticket.id, 'preparing');
  assert.equal(preparing.kitchen_status, 'preparing');
  assert.equal(JSON.stringify([view, preparing]).includes(phone), false);
});

test('R4 perfil inativo, sem identidade ou anônimo não lê nem cadastra clientes', async () => {
  await login('admin');
  const client = await customer('Cliente');
  for (const role of ['inativo', null, 'anon']) {
    await login(role);
    if (role === 'anon') await rejected(() => rows('select phone from pdv_customers'), denied);
    else assert.deepEqual(await rows('select phone from pdv_customers'), []);
    await rejected(() => customer('Outro'), denied);
    await rejected(() => counterOrder(client.id), denied);
  }
});

test('R4 as tabelas exigem vínculo com uma conta e cliente de balcão existente', async () => {
  const insertOrder = id => rows(`
    insert into pdv_orders (id, table_name, items, customer_id) values ('o1', 'Balcão', '[]', $1)
  `, [id]);
  const insertSale = id => rows(`
    insert into pdv_sales (id, table_name, payment_method, items, customer_id)
    values ('s1', 'Balcão', 'pix', '[]', $1)
  `, [id]);
  for (const insert of [insertOrder, insertSale]) {
    await rejected(() => insert(null), { code: '23514' });
    await rejected(() => insert(randomUUID()), { code: '23503' });
  }
});

test('R4 as RPCs exigem exatamente um destino e impedem pedidos para cadastro inexistente ou inativo', async () => {
  const { id: inactive } = await one("insert into pdv_customers (name, active) values ('Inativo', false) returning id");
  await login('admin');
  const { id } = await customer('Cliente ativo');
  for (const [tableId, customerId] of [['m1', id], [null, null]]) {
    await rejected(() => rows('select * from create_order($1, $2, $3, $4, $5)',
      [tableId, JSON.stringify([{ productId: 'a', qty: 1 }]), randomUUID(), '', customerId]), invalid);
    await rejected(() => checkout(exact, { tableId, customerId }), invalid);
  }
  for (const customerId of [randomUUID(), inactive]) {
    await rejected(() => counterOrder(customerId), { code: '22023' });
  }
  assert.deepEqual(await rows('select id from pdv_orders'), []);
  assert.deepEqual(await one("select stock from pdv_products where id = 'a'"), { stock: 3 });
});

test('R5 somente caixa e admin podem quitar a conta e nenhum perfil grava parcelas diretamente', async () => {
  await login('atendente');
  const { id } = await customer('Balcão');
  await counterOrder(id);
  for (const role of ['atendente', 'cozinha', 'inativo', null, 'anon']) {
    await login(role);
    await rejected(() => checkout(exact, { customerId: id }), denied);
  }
  await login('caixa');
  const sale = await checkout(exact, { customerId: id });
  for (const role of ['atendente', 'cozinha', 'caixa', 'admin']) {
    await login(role);
    await rejected(() => rows("update pdv_sales set payments = '[]' where id = $1", [sale.id]), denied);
    await rejected(() => rows('select pdv_private.settle_payments($1,$2)', [JSON.stringify(exact), 10.15]), denied);
  }
});

test('R5 pagamento parcial ou excesso digital mantém a mesa e o balcão em aberto', async () => {
  await login('atendente');
  const { id } = await customer('Balcão');
  await order();
  await counterOrder(id);
  await login('caixa');
  for (const account of [{ tableId: 'm1' }, { customerId: id }]) {
    for (const payments of [
      [{ method: 'pix', amount_paid: 10.14, amount_applied: 10.15 }],
      [{ method: 'pix', amount_paid: 10.16 }],
      [{ method: 'cartao', amount_paid: 10.16 }],
      [{ method: 'cartao', amount_paid: 8 }, { method: 'pix', amount_paid: 2.16 }]
    ]) {
      await rejected(() => checkout(payments, account), invalid);
    }
  }
  await login('admin');
  assert.deepEqual(await rows('select bill_status, sale_id from pdv_orders'), [
    { bill_status: 'open', sale_id: null }, { bill_status: 'open', sale_id: null }
  ]);
  assert.deepEqual(await one("select status from pdv_tables where id = 'm1'"), { status: 'occupied' });
  assert.deepEqual(await rows('select id from pdv_sales'), []);
  assert.deepEqual(await rows('select id from pdv_shifts'), []);
});

test('R5 a quitação mista exata libera a mesa sem fechar o pedido de balcão', async () => {
  await login('caixa');
  const { id } = await customer('Cliente');
  const ticket = await counterOrder(id);
  await order();
  const sale = await checkout(exact);
  assert.equal(sale.table_id, 'm1');
  assert.equal(sale.customer_id, null);
  assert.equal(sale.payment_method, 'misto');
  assert.equal(sale.total, '10.15');
  assert.deepEqual(sale.payments, [
    { method: 'dinheiro', amount_paid: 4, amount_applied: 4, change_amount: 0 },
    { method: 'pix', amount_paid: 6.15, amount_applied: 6.15, change_amount: 0 }
  ]);
  assert.deepEqual(await one("select status from pdv_tables where id = 'm1'"), { status: 'free' });
  assert.deepEqual((await state()).orders.map(o => o.id), [ticket.id]);
});

test('R5 no balcão, o banco calcula o troco em dinheiro e ignora preço e valores aplicados enviados', async () => {
  await login('atendente');
  const { id, name } = await customer('Cliente');
  await counterOrder(id, [{ productId: 'a', qty: 1, price: 1 }]);
  await login('admin');
  const sale = await checkout([
    { method: 'dinheiro', amount_paid: 10, amount_applied: 0, change_amount: 10 },
    { method: 'cartao', amount_paid: 4, amount_applied: 10.15, change_amount: 1 }
  ], { customerId: id });
  assert.equal(sale.table_id, null);
  assert.equal(sale.customer_id, id);
  assert.equal(sale.table_name, name);
  assert.equal(sale.total, '10.15');
  assert.deepEqual(sale.payments, [
    { method: 'dinheiro', amount_paid: 10, amount_applied: 6.15, change_amount: 3.85 },
    { method: 'cartao', amount_paid: 4, amount_applied: 4, change_amount: 0 }
  ]);
  assert.deepEqual(await one('select payments from pdv_sales where id = $1', [sale.id]), { payments: sale.payments });
  assert.deepEqual(await one('select bill_status, sale_id from pdv_orders where customer_id = $1', [id]),
    { bill_status: 'closed', sale_id: sale.id });
});
