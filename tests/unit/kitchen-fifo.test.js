'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const window = {};
vm.runInNewContext(readFileSync(join(__dirname, '../../public/js/utils.js'), 'utf8'), { window });
const { sortKitchenOrdersFIFO } = window.PDVUtils;

test('R8 o mais antigo continua no topo após atualizações fora de ordem, sem modificar a lista', () => {
  const first = Object.freeze({ id: 'z', createdAt: '2026-12-01T12:00:00Z', updatedAt: '2026-12-01T12:05:00Z' });
  const second = Object.freeze({ id: 'a', createdAt: '2026-12-01T12:01:00Z' });
  const third = Object.freeze({ id: 'b', createdAt: '2026-12-01T12:02:00Z' });
  const orders = Object.freeze([third, second, first]);
  const sorted = sortKitchenOrdersFIFO(orders);
  assert.deepEqual(sorted, [first, second, third]);
  assert.notEqual(sorted, orders);
  assert.equal(sorted[0], first);
  const updated = { ...first, kitchenStatus: 'preparing', updatedAt: '2026-12-01T12:06:00Z' };
  assert.deepEqual(sortKitchenOrdersFIFO([second, updated, third]), [updated, second, third]);
  assert.deepEqual(sortKitchenOrdersFIFO([]), []);
});

test('R8 respeita fusos e microssegundos do PostgreSQL antes de desempatar pelo id', () => {
  const orders = [
    { id: 'a', created_at: '2026-12-01T12:00:00.123456+00:00' },
    { id: 'z', createdAt: '2026-12-01T09:00:00.1234-03:00' },
    { id: 'b', createdAt: '2026-12-01T12:00:00.123400Z' },
    { id: 'c', created_at: '2026-12-01T11:59:59.999999+00:00' }
  ];
  for (const input of [orders, [...orders].reverse()]) {
    assert.deepEqual(sortKitchenOrdersFIFO(input).map(o => o.id), ['c', 'b', 'z', 'a']);
  }
});
