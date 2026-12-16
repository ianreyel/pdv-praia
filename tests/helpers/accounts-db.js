'use strict';

const { randomUUID } = require('node:crypto');
const { pdvDatabase } = require('./pdv-db');

function accountsDatabase({ report = false, removals = false, cancellations = false } = {}) {
  // Encadear as migrações no mesmo hook que instala Auth e cria os perfis.
  async function afterSetup(db, migration) {
    // Só o transporte do Realtime é simulado. Os gatilhos e a RLS rodam no PostgreSQL.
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
    `);
    await db.exec(migration('20260101000003_realtime_state.sql'));
    await db.exec(migration('20260101000004_kitchen_flow.sql'));
    const migrations = ['20260101000005_counter_payments.sql'];
    if (report || removals || cancellations) migrations.push('20260101000006_admin_sales_report.sql');
    if (removals || cancellations) migrations.push('20260101000007_remove_order_item_unit.sql');
    if (cancellations) migrations.push('20260101000008_dish_cancellations.sql', '20260101000009_cancellations_report.sql');
    for (const file of [...migrations, ...migrations]) await db.exec(migration(file));
  }

  const base = pdvDatabase({ afterSetup });
  const { one } = base;
  const customer = (name, phone = null) =>
    one('insert into pdv_customers (name, phone) values ($1, $2) returning *', [name, phone]);
  const counterOrder = (customerId, items = [{ productId: 'a', qty: 1 }], key = randomUUID(), note = '') =>
    one('select * from create_order(null, $1, $2, $3, $4)', [JSON.stringify(items), key, note, customerId]);
  const checkout = (payments, { customerId = null, tableId = customerId ? null : 'm1', key = randomUUID() } = {}) =>
    one('select * from close_account($1, $2, $3, $4)', [tableId, customerId, JSON.stringify(payments), key]);

  const remove = (orderId, productId, key = randomUUID(), reason = '') =>
    one('select * from remove_order_item_unit($1, $2, $3, $4)', [orderId, productId, key, reason]);

  async function cancel(orderId, productId, {
    quantity = 1, reason = 'Cliente desistiu', forceWaste = false, key = randomUUID()
  } = {}) {
    const row = await one('select cancel_dish_item($1, $2, $3, $4, $5, $6) as receipt',
      [orderId, productId, quantity, reason, forceWaste, key]);
    return row.receipt;
  }

  async function cancellationsReport({
    start = '2020-01-01', end = '2099-12-31', classification = 'all', productId = null
  } = {}) {
    const row = await one('select get_cancellations_report($1, $2, $3, $4) as report',
      [start, end, classification, productId]);
    return row.report;
  }

  return { ...base, customer, counterOrder, checkout, remove, cancel, cancellationsReport };
}

module.exports = { accountsDatabase };
