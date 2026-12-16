'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { driver, tick } = require('../helpers/store');
const { pdvDatabase } = require('../helpers/pdv-db');

const webRoot = join(__dirname, '../../public');

test.describe('C5 parâmetros SQL e integridade das RPCs', () => {
  const { login, one, rows, order, close, rejected } = pdvDatabase();

  test('preserva apóstrofos, aspas, vírgulas e Unicode como dados', async () => {
    const name = "Prato d'água (2,5) & café";
    const note = 'Sem açúcar, "à parte" — mesa d\'água';
    await login('admin');
    await rows('update pdv_products set name = $1 where id = $2', [name, 'a']);
    const ticket = await order([{ productId: 'a', qty: 2 }], randomUUID(), 'm1', note);
    assert.equal(ticket.note, note);
    assert.equal(ticket.items[0].name, name);
    assert.deepEqual(await one('select note from pdv_orders where id = $1', [ticket.id]), { note });
    assert.equal((await close()).items[0].name, name);
  });

  test('cada RPC crítica tem assinatura tipada e SQL estático com esquema explícito', async () => {
    const signatures = await rows(`
      select p.proname, oidvectortypes(p.proargtypes) as args,
             p.prosecdef, p.proconfig, p.prosrc
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in
        ('create_order', 'close_table', 'update_kitchen_status', 'close_shift')
      order by p.proname
    `);
    assert.deepEqual(signatures.map(p => [p.proname, p.args]), [
      ['close_shift', 'uuid, uuid'],
      ['close_table', 'text, text, uuid'],
      ['create_order', 'text, jsonb, uuid, text'],
      ['update_kitchen_status', 'text, text']
    ]);
    for (const fn of signatures) {
      assert.equal(fn.prosecdef, true);
      assert.ok(fn.proconfig.includes('search_path=""'));
      assert.doesNotMatch(fn.prosrc, /\bexecute\b/i);
    }
    const pricing = await one("select prosrc from pg_proc where oid = 'pdv_private.price_cart(jsonb, boolean)'::regprocedure");
    assert.match(pricing.prosrc, /from\s+public\.pdv_products\b[^;]*\bfor\s+update\b/i);
    assert.doesNotMatch(pricing.prosrc, /\bexecute\b/i);
  });

  test('o mesmo UUID com preços externos diferentes preserva o preço, o estoque e o fechamento originais', async () => {
    // A RLS do caixa usa o instante de início da transação. Abrir o turno nesse instante.
    await rows('insert into pdv_shifts default values');
    await login('atendente');
    const key = randomUUID();
    const first = await order([{ productId: 'b', qty: 1, price: 0, total: 0 }], key);
    const retry = await order([{ productId: 'b', qty: 1, price: 99, total: 99 }], key);
    assert.equal(retry.id, first.id);
    assert.equal(retry.total, '2.22');
    assert.deepEqual(await one("select stock from pdv_products where id = 'b'"), { stock: 0 });
    await rejected(() => close(), { code: '42501' });
    await login('caixa');
    const payment = randomUUID();
    const sale = await close(payment);
    assert.equal((await close(payment)).id, sale.id);
    assert.equal(sale.total, '2.22');
    assert.equal((await rows('select id from pdv_sales')).length, 1);
  });
});

test('C5 renderização da cozinha escapa mesa, produto, nome, observação e atributo HTML', async () => {
  // Exercita os templates reais, com DOM mínimo e texto inerte.
  const suffix = ' <azul> & "sal" d\'água';
  const escaped = ' &lt;azul&gt; &amp; &quot;sal&quot; d&#39;água';
  const user = { role: 'cozinha', name: 'Equipe' + suffix };
  const order = {
    id: 'Código' + suffix, tableName: 'Mesa' + suffix, note: 'Obs' + suffix,
    items: [{ name: 'Prato' + suffix, qty: 1 }], kitchenStatus: 'pending',
    createdAt: new Date().toISOString()
  };
  const root = { innerHTML: '', classList: { toggle() {}, remove() {} } };
  const window = {
    addEventListener() {},
    PDVStore: {
      getCurrentUser: async () => user,
      fetchState: async () => ({ user, orders: [order] }),
      subscribe: () => () => {}
    }
  };
  const context = vm.createContext({
    window, navigator: { onLine: true }, setInterval() {},
    document: { getElementById: id => id === 'app' ? root : null, addEventListener() {} }
  });
  for (const file of ['utils.js', 'app.js']) {
    vm.runInContext(readFileSync(join(webRoot, 'js', file), 'utf8'), context);
  }
  await tick();
  for (const label of ['Equipe', 'Mesa', 'Obs', 'Prato', 'Código']) {
    assert.ok(root.innerHTML.includes(label + escaped), label);
  }
  assert.ok(!root.innerHTML.includes(suffix));
});

test('C5 o SDK recebe filtros por igualdade e descarta identificadores fora do formato', async () => {
  const d = driver('admin');
  await d.login();
  await d.store.updateProduct('p_1-2', { name: "Prato d'água (2,5)" });
  assert.deepEqual(d.calls.at(-2).slice(0, 2), ['eq', 'id']);
  assert.equal(d.calls.at(-2)[2], 'p_1-2');
  const count = d.calls.filter(([name]) => name === 'eq').length;
  for (const id of ['', 'produto,duplo', 'não separado', ['a'], null]) {
    await assert.rejects(d.store.updateProduct(id, { available: true }));
  }
  assert.equal(d.calls.filter(([name]) => name === 'eq').length, count);
  assert.equal(d.calls.some(([name]) => name === 'fetch'), false);
});

test('C5 Auth respeita a resposta de limite sem repetir login nem revelar dados internos', async () => {
  const d = driver();
  let calls = 0;
  d.auth.signInWithPassword = async () => {
    calls++;
    return { error: { status: 429, code: 'over_request_rate_limit', message: 'detalhe interno' } };
  };
  await assert.rejects(d.login(), { message: 'Login ou senha inválidos.' });
  await tick();
  assert.equal(calls, 1);
  assert.equal(d.timers.size, 0);
  assert.equal(d.store.getConnectionStatus(), 'signed_out');
});

test('C5 erros de RPC são genéricos e não incluem a mensagem ou a pilha do banco', async () => {
  const d = driver('admin');
  await d.login();
  d.client.rpc = async () => ({ status: 500, error: {
    message: 'detalhe interno', details: 'detalhe adicional', hint: 'estrutura interna', stack: 'pilha'
  } });
  await assert.rejects(d.store.closeTable('m', 'pix'), {
    message: 'Operação não concluída. Confira os dados e tente novamente.'
  });
});

test('C5 arquivos públicos respeitam o contrato de configuração sem chaves privilegiadas', () => {
  function check(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) check(file);
      else if (/\.(?:js|mjs|json|html|css|svg|map)$/i.test(entry.name)) {
        const text = readFileSync(file, 'utf8');
        // Só reportar o caminho em caso de falha, nunca o conteúdo.
        assert.equal(/SUPABASE_SERVICE_ROLE_KEY|sb_secret_/i.test(text), false, file);
      }
    }
  }
  check(webRoot);
  const window = {};
  vm.runInNewContext(readFileSync(join(webRoot, 'config.js'), 'utf8'), { window });
  assert.deepEqual(Object.keys(window.APP_CONFIG).sort(), ['SUPABASE_ANON_KEY', 'SUPABASE_URL']);
});
