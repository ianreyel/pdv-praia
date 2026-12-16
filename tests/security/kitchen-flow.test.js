'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pdvDatabase } = require('../helpers/pdv-db');

const { db, login, rows, one, rejected, order, kitchen, close } = pdvDatabase();
const sql = file => readFileSync(join(__dirname, '../../supabase', file), 'utf8');
const denied = { code: '42501' };
const invalid = /transição inválida/;

test.describe('Onda 1 — cozinha no Supabase', () => {
  test.before(async () => {
    // Apenas o transporte é simulado. Os avisos passam pelos gatilhos e pela RLS da 003.
    await db.exec(`
      create schema realtime;
      create table realtime.messages (extension text, topic text, event text, payload jsonb, private boolean);
      alter table realtime.messages enable row level security;
      grant usage on schema realtime to authenticated;
      grant select on realtime.messages to authenticated;
      create function realtime.topic() returns text language sql stable as $$
        select current_setting('realtime.topic', true)
      $$;
      create function realtime.send(jsonb, text, text, boolean) returns void language sql as $$
        insert into realtime.messages values ('broadcast', $3, $2, $1, $4)
      $$;
      insert into pdv_products (id, category, name, price, stock) values ('d', 'bebidas', 'Água', 3, 5);
      insert into pdv_orders (id, table_id, table_name, items, kitchen_status, bill_status) values
        ('agua', 'm2', 'Mesa 2', '[{"productId":"d","qty":1,"category":"bebidas"}]', 'pending', 'open'),
        ('prato', 'm2', 'Mesa 2', '[{"productId":"a","qty":1,"category":"pratos"}]', 'preparing', 'open'),
        ('antigo', 'm2', 'Mesa 2', '[{"productId":"a","qty":1}]', 'delivered', 'closed');
    `);
    await db.exec(sql('migrations/20260101000003_realtime_state.sql'));
    const migration = sql('migrations/20260101000004_kitchen_flow.sql');
    await db.exec(migration);
    await db.exec("update pdv_products set goes_to_kitchen = false where id = 'c'");
    await db.exec(migration);
    const seed = sql('schema.sql');
    await db.exec(seed);
    await db.exec("update pdv_products set goes_to_kitchen = false where id = 'p-prato-5'");
    await db.exec(seed);
  });

  test('R1 inicializa pratos e preserva escolhas explícitas na reaplicação da 004 e do seed', async () => {
    const products = await rows('select id, category, goes_to_kitchen from pdv_products');
    assert.ok(products.some(p => p.id === 'p-prato-1'));
    for (const p of products) {
      const customized = ['c', 'p-prato-5'].includes(p.id);
      assert.equal(p.goes_to_kitchen, p.category === 'pratos' && !customized, p.id);
    }
    await login('admin');
    const created = await one(`insert into pdv_products (id, category, name, price)
      values ('e', 'bebidas', 'Suco', 5) returning goes_to_kitchen`);
    assert.equal(created.goes_to_kitchen, false);
    await rejected(() => rows("update pdv_products set goes_to_kitchen = null where id = 'e'"), { code: '23502' });
  });

  test('R1 somente admin altera o destino do produto e nenhum perfil edita o pedido diretamente', async () => {
    for (const role of ['atendente', 'caixa', 'cozinha', 'admin']) {
      await login(role);
      const changed = await rows("update pdv_products set goes_to_kitchen = false where id = 'a' returning id");
      assert.deepEqual(changed, role === 'admin' ? [{ id: 'a' }] : []);
      await rejected(() => rows("update pdv_orders set has_kitchen_items = false where id = 'prato'"), denied);
    }
  });

  test('R1 classifica pedidos abertos da versão anterior sem reiniciar o preparo ou editar o histórico', async () => {
    const legacy = await rows(`select id, kitchen_status, has_kitchen_items, items->0->'goes_to_kitchen' as flag
      from pdv_orders where bill_status = 'open' order by id`);
    assert.deepEqual(legacy, [
      { id: 'agua', kitchen_status: 'not_required', has_kitchen_items: false, flag: false },
      { id: 'prato', kitchen_status: 'preparing', has_kitchen_items: true, flag: true }
    ]);
    const closed = await one("select items, kitchen_status from pdv_orders where id = 'antigo'");
    assert.deepEqual(closed, { items: [{ productId: 'a', qty: 1 }], kitchen_status: 'delivered' });
  });

  test('R1 pedido sem preparo fica fora da cozinha e permanece na conta até o fechamento', async () => {
    await login('atendente');
    const ticket = await order([{ productId: 'd', qty: 2, goes_to_kitchen: true, category: 'pratos' }]);
    assert.equal(ticket.kitchen_status, 'not_required');
    assert.equal(ticket.has_kitchen_items, false);
    assert.equal(ticket.items[0].goes_to_kitchen, false);
    await login('cozinha');
    assert.deepEqual(await rows('select id from pdv_orders where id = $1', [ticket.id]), []);
    await rejected(() => kitchen(ticket.id, 'preparing'), invalid);
    await login('caixa');
    await rejected(() => kitchen(ticket.id, 'delivered'), invalid);
    const sale = await close();
    assert.equal(sale.total, '6.00');
    assert.deepEqual(sale.items, ticket.items);
    assert.deepEqual(await one('select bill_status, kitchen_status from pdv_orders where id = $1', [ticket.id]),
      { bill_status: 'closed', kitchen_status: 'not_required' });
  });

  test('R1 pedido misto conserva os dados do catálogo, o total e uma única baixa no reenvio', async () => {
    const key = randomUUID();
    const items = [
      { productId: 'a', qty: 2, goes_to_kitchen: false, price: 0 },
      { productId: 'd', qty: 1, goes_to_kitchen: true, price: 0 }
    ];
    await login('atendente');
    const ticket = await order(items, key);
    assert.equal(ticket.kitchen_status, 'pending');
    assert.equal(ticket.has_kitchen_items, true);
    assert.equal(ticket.total, '23.30');
    assert.deepEqual(ticket.items.map(i => [i.productId, i.goes_to_kitchen]), [['a', true], ['d', false]]);
    await login('cozinha');
    assert.deepEqual(await one("select id from pdv_orders where table_id = 'm1'"), { id: ticket.id });
    await login('admin');
    await rows("update pdv_products set goes_to_kitchen = false, price = 20 where id = 'a'");
    await login('atendente');
    assert.deepEqual(await order(items, key), ticket);
    assert.deepEqual(await rows("select stock from pdv_products where id in ('a','d') order by id"),
      [{ stock: 1 }, { stock: 4 }]);
    const next = await order();
    assert.equal(next.kitchen_status, 'not_required');
    assert.equal(next.has_kitchen_items, false);
  });

  test('R1 limita a projeção da cozinha sem retirar itens da conta do atendente e do caixa', async () => {
    await login('atendente');
    const ticket = await order([{ productId: 'a', qty: 1 }, { productId: 'd', qty: 1 }]);
    const visible = async () => {
      const { state } = await one('select get_pdv_state() as state');
      return state.orders.find(o => o.id === ticket.id).items;
    };
    await login('cozinha');
    const dishes = ticket.items.filter(item => item.goes_to_kitchen);
    assert.deepEqual(await visible(), dishes);
    assert.deepEqual((await kitchen(ticket.id, 'preparing')).items, dishes);
    assert.deepEqual((await kitchen(ticket.id, 'ready')).items, dishes);
    for (const role of ['atendente', 'caixa']) {
      await login(role);
      assert.deepEqual(await visible(), ticket.items);
    }
    assert.deepEqual((await close()).items, ticket.items);
  });

  test('R2 restringe o preparo a cozinha e admin e permite a entrega apenas depois de pronto', async () => {
    await login('atendente');
    const { id } = await order();
    for (const role of ['atendente', 'caixa']) {
      await login(role);
      await rejected(() => kitchen(id, 'preparing'), denied);
      await rejected(() => kitchen(id, 'delivered'), invalid);
    }
    await login('cozinha');
    await rejected(() => kitchen(id, 'ready'), invalid);
    assert.equal((await kitchen(id, 'preparing')).kitchen_status, 'preparing');
    for (const role of ['atendente', 'caixa']) {
      await login(role);
      await rejected(() => kitchen(id, 'ready'), denied);
      await rejected(() => kitchen(id, 'delivered'), invalid);
    }
    await login('cozinha');
    assert.equal((await kitchen(id, 'ready')).kitchen_status, 'ready');
    for (const role of ['cozinha', 'inativo', 'anon', null]) {
      await login(role);
      await rejected(() => kitchen(id, 'delivered'), denied);
    }
    await login('admin');
    await rejected(() => kitchen(id, 'preparing'), invalid);
    await close();
    await rejected(() => kitchen(id, 'delivered'), invalid);
  });

  for (const role of ['atendente', 'caixa', 'admin']) {
    test(`R2 avisa ao ficar pronto e permite que ${role} confirme a entrega uma única vez`, async () => {
      await login('admin');
      const { id } = await order();
      await db.exec("set local realtime.topic = 'pdv:state'");
      const events = () => rows("select * from realtime.messages where event = 'order_ready'");
      await kitchen(id, 'preparing');
      assert.deepEqual(await events(), []);
      await kitchen(id, 'ready');
      await rejected(() => kitchen(id, 'ready'), invalid);
      await login(role);
      const notice = { extension: 'broadcast', topic: 'pdv:state', event: 'order_ready', payload: {}, private: true };
      assert.deepEqual(await events(), [notice]);
      assert.equal((await kitchen(id, 'delivered')).kitchen_status, 'delivered');
      await rejected(() => kitchen(id, 'delivered'), invalid);
      assert.deepEqual(await events(), [notice]);
      await login('cozinha');
      assert.deepEqual(await rows('select id from pdv_orders where id = $1', [id]), []);
      await login('inativo');
      assert.deepEqual(await events(), []);
    });
  }
});
