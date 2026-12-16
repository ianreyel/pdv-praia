'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { accountsDatabase } = require('../helpers/accounts-db');

const { one, rejected } = accountsDatabase();
const invalid = { code: '22023' };

// Exercitar o mesmo cálculo da RPC sem abrir mesa, pedido ou turno.
async function settle(payments, total) {
  const { result } = await one('select pdv_private.settle_payments($1, $2) as result',
    [JSON.stringify(payments), total]);
  return result;
}

test('R5 bloqueia pagamento parcial mesmo quando falta só um centavo', async () => {
  await rejected(() => settle([
    { method: 'dinheiro', amount_paid: 10 },
    { method: 'pix', amount_paid: 5.99 }
  ], 16), invalid);
});

test('R5 aplica as parcelas exatas em centavos sem criar troco por arredondamento', async () => {
  assert.deepEqual(await settle([
    { method: 'pix', amount_paid: 0.1 },
    { method: 'cartao', amount_paid: 0.2 }
  ], 0.3), [
    { method: 'pix', amount_paid: 0.1, amount_applied: 0.1, change_amount: 0 },
    { method: 'cartao', amount_paid: 0.2, amount_applied: 0.2, change_amount: 0 }
  ]);
});

test('R5 reserva os meios digitais antes de calcular o troco das parcelas em dinheiro', async () => {
  assert.deepEqual(await settle([
    { method: 'dinheiro', amount_paid: 5 },
    { method: 'cartao', amount_paid: 4 },
    { method: 'dinheiro', amount_paid: 10 },
    { method: 'pix', amount_paid: 3.25 }
  ], 16), [
    { method: 'dinheiro', amount_paid: 5, amount_applied: 5, change_amount: 0 },
    { method: 'cartao', amount_paid: 4, amount_applied: 4, change_amount: 0 },
    { method: 'dinheiro', amount_paid: 10, amount_applied: 3.75, change_amount: 6.25 },
    { method: 'pix', amount_paid: 3.25, amount_applied: 3.25, change_amount: 0 }
  ]);
});

test('R5 rejeita excesso em Pix, cartão ou na soma dos meios digitais', async () => {
  for (const method of ['pix', 'cartao']) {
    await rejected(() => settle([{ method, amount_paid: 16.01 }], 16), invalid);
  }
  await rejected(() => settle([
    { method: 'pix', amount_paid: 10 },
    { method: 'cartao', amount_paid: 6.01 },
    { method: 'dinheiro', amount_paid: 1 }
  ], 16), invalid);
});

test('R5 rejeita parcelas inválidas mesmo quando as demais já quitam a conta', async () => {
  for (const payments of [null, {}, [], 'pix', [null], [{}], [{ method: 'dinheiro' }]]) {
    await rejected(() => settle(payments, 16), invalid);
  }
  const valid = { method: 'pix', amount_paid: 16 };
  for (const amount_paid of [null, 0, -1, 1.001, '10', 'NaN', true, [], {}]) {
    await rejected(() => settle([valid, { method: 'dinheiro', amount_paid }], 16), invalid);
  }
  for (const method of [null, '', 'misto', 'outro']) {
    await rejected(() => settle([{ method, amount_paid: 16 }], 16), invalid);
  }
});
