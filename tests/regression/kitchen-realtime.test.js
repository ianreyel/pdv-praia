'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { pdvDatabase } = require('../helpers/pdv-db');
const { driver, tick } = require('../helpers/store');

// Guardar os dois ouvintes do mesmo canal privado, sem usar relógio real.
async function subscribe(d) {
  const listeners = new Map();
  const open = d.client.channel;
  d.client.channel = (...args) => {
    const channel = open(...args);
    const register = channel.on;
    channel.on = (type, filter, handler) => {
      listeners.set(filter.event, handler);
      return register(type, filter, handler);
    };
    return channel;
  };
  await d.login();
  const updates = [];
  const stop = d.store.subscribe((state, reason) => updates.push({ state, reason }));
  await tick();
  const channel = d.channels[0];
  assert.equal(channel.topic, 'pdv:state');
  assert.equal(channel.options.config.private, true);
  channel.status('SUBSCRIBED');
  await tick();
  return { updates, stop, ready: listeners.get('order_ready'), refresh: listeners.get('refresh') };
}

test('R1 o cadastro sugere preparo apenas para pratos e respeita a configuração do admin', async () => {
  const d = driver('admin');
  await d.login();
  await d.store.createProduct({ name: 'Arroz', category: 'pratos' });
  await d.store.createProduct({ name: 'Água', category: 'bebidas' });
  await d.store.createProduct({ name: 'Fruta', category: 'pratos', goes_to_kitchen: false });
  await d.store.updateProduct('p1', { goes_to_kitchen: true });
  const flags = d.calls.filter(([op]) => op === 'insert' || op === 'update')
    .map(([, , row]) => row.goes_to_kitchen);
  assert.deepEqual(flags, [true, false, false, true]);
});

test('R1 a classificação do pedido vem da RPC, inclusive para itens sem preparo', async () => {
  const d = driver('atendente');
  await d.login();
  const rpc = d.client.rpc;
  d.client.rpc = async (name, args) => {
    const result = await rpc(name, args);
    result.data.has_kitchen_items = false;
    result.data.kitchen_status = 'not_required';
    result.data.items = [{ productId: 'agua', qty: 1, goes_to_kitchen: false }];
    return result;
  };
  const { order } = await d.store.createOrder({
    tableId: 'm1', items: [{ productId: 'agua', qty: 1, goes_to_kitchen: true }]
  });
  assert.equal('goes_to_kitchen' in d.calls.at(-1)[1].p_items[0], false);
  assert.equal(order.kitchenStatus, 'not_required');
  assert.equal(order.hasKitchenItems, false);
  assert.equal(order.has_kitchen_items, false);
  assert.equal(order.items[0].goes_to_kitchen, false);
});

test.describe('R1 compatibilidade com pedidos anteriores às RPCs', () => {
  const { db, login, one, rows, close } = pdvDatabase();

  test.before(async () => {
    await db.exec(`
      insert into pdv_products (id, category, name, price) values ('d', 'bebidas', 'Água', 3);
      insert into pdv_orders (id, table_id, table_name, items) values
        ('misto', 'm1', 'Mesa 1', '[{"productId":"d","qty":1},{"productId":"a","qty":2}]'),
        ('agua', 'm1', 'Mesa 1', '[{"productId":"d","qty":1}]');
      create schema realtime;
      create table realtime.messages (extension text, topic text);
      create function realtime.topic() returns text language sql as $$ select 'pdv:state'::text $$;
      create function realtime.send(jsonb, text, text, boolean) returns void language sql as $$ select $$;
    `);
    for (const file of ['20260101000003_realtime_state.sql', '20260101000004_kitchen_flow.sql']) {
      await db.exec(readFileSync(join(__dirname, '../../supabase/migrations', file), 'utf8'));
    }
  });

  test('o fechamento recalcula o preço e preserva o destino de cada item após mudança de cadastro', async () => {
    await login('admin');
    await rows("update pdv_products set goes_to_kitchen = false, price = 12 where id = 'a'");
    await rows("update pdv_products set goes_to_kitchen = true where id = 'd'");
    await login('caixa');
    const key = randomUUID();
    const sale = await close(key);
    assert.equal(sale.total, '30.00');
    assert.deepEqual(sale.items.map(i => [i.productId, i.goes_to_kitchen]),
      [['d', false], ['a', true], ['d', false]]);
    assert.deepEqual(await close(key), sale);
    assert.deepEqual(await one("select stock from pdv_products where id = 'a'"), { stock: 3 });
    assert.deepEqual(await rows(`select id, kitchen_status, has_kitchen_items,
      items @> '[{"goes_to_kitchen":true}]' as has_dishes from pdv_orders order by id`), [
      { id: 'agua', kitchen_status: 'not_required', has_kitchen_items: false, has_dishes: false },
      { id: 'misto', kitchen_status: 'delivered', has_kitchen_items: true, has_dishes: true }
    ]);
  });
});

test('R2 o aviso de pronto antecipa a leitura sob RLS e permite confirmar a entrega', async () => {
  const d = driver('atendente');
  const { updates, stop, ready, refresh } = await subscribe(d);
  assert.equal(updates.length, 1);
  const items = [{ productId: 'a', goes_to_kitchen: true }, { productId: 'b', goes_to_kitchen: false }];
  d.state.orders = [{ id: 'p1', kitchen_status: 'ready', has_kitchen_items: true, items }];
  refresh();
  assert.equal(d.timers.size, 1);
  ready({ payload: { id: 'outro' } });
  await tick();
  assert.equal(d.timers.size, 0);
  assert.equal(updates.length, 2);
  assert.equal(updates[1].reason, 'order_ready');
  const [order] = updates[1].state.orders;
  assert.equal(order.id, 'p1');
  assert.equal(order.kitchenStatus, 'ready');
  assert.equal(order.hasKitchenItems, true);
  assert.equal(order.has_kitchen_items, true);
  assert.deepEqual(order.items, items);
  await d.store.updateOrderStatus(order.id, 'delivered');
  const [name, args] = d.calls.at(-1);
  assert.equal(name, 'update_kitchen_status');
  assert.equal(args.p_order_id, 'p1');
  assert.equal(args.p_kitchen_status, 'delivered');
  stop();
  ready();
  await tick();
  assert.equal(updates.length, 2);
});

test('R2 avisos de pronto durante uma leitura descartam o estado antigo e geram uma releitura imediata', async () => {
  const d = driver('caixa');
  const { updates, stop, ready, refresh } = await subscribe(d);
  const rpc = d.client.rpc;
  let finish;
  d.client.rpc = () => new Promise(resolve => { finish = resolve; });
  refresh();
  const pending = d.advance();
  await tick();
  ready();
  ready();
  d.client.rpc = rpc;
  d.state.orders = [{ id: 'p1', kitchen_status: 'ready', has_kitchen_items: true }];
  finish({ data: { user: d.profile, orders: [] } });
  await pending;
  assert.equal(d.timers.size, 0);
  assert.equal(updates.length, 2);
  assert.equal(updates[1].reason, 'order_ready');
  assert.equal(updates[1].state.orders[0].kitchenStatus, 'ready');
  stop();
});
