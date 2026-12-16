'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const window = {};
vm.runInNewContext(readFileSync(join(__dirname, '../../public/js/utils.js'), 'utf8'), { window });
const { filterProducts, escapeHtml } = window.PDVUtils;

const water = Object.freeze({ name: 'Água de coco', category: 'bebidas' });
const rice = Object.freeze({ name: 'Arroz de camarão', category: 'pratos' });
const shrimp = Object.freeze({ name: 'Camarão empanado', category: 'Porções' });
const products = Object.freeze([water, rice, shrimp]);

test('R3 busca global por nome ignora caixa, acentos e espaços nas bordas', () => {
  assert.deepEqual(filterProducts(products, { query: '  AGUA  ' }), [water]);
  assert.deepEqual(filterProducts(products, { query: 'CAMARA\u0303O', category: 'all' }), [rice, shrimp]);
});

test('R3 a consulta aceita parte da categoria e o seletor restringe à categoria exata', () => {
  assert.deepEqual(filterProducts(products, { query: 'porco' }), [shrimp]);
  assert.deepEqual(filterProducts(products, { category: 'porco' }), []);
  assert.deepEqual(filterProducts(products, { query: 'camarao', category: ' PORCOES ' }), [shrimp]);
  assert.deepEqual(filterProducts(products, { query: 'agua', category: 'pratos' }), []);
});

test('R3 limpar o texto preserva o filtro, a ordem e os produtos originais', () => {
  const options = Object.freeze({ query: '   ', category: 'PRATOS' });
  assert.deepEqual(filterProducts(products, options), [rice]);
  const result = filterProducts(products);
  assert.notEqual(result, products);
  assert.deepEqual(result, products);
  assert.equal(result[0], water);
  assert.deepEqual(filterProducts([], { query: 'agua' }), []);
});

test('R3 pontuação e marcação são literais e os resultados aceitam escape na renderização', () => {
  const special = { name: 'Suco <grande> & "mix" d\'água [2]', category: 'bebidas' };
  const catalog = [...products, special];
  assert.deepEqual(filterProducts(catalog, { query: '.*' }), []);
  assert.deepEqual(filterProducts(catalog, { query: '[' }), [special]);
  assert.deepEqual(filterProducts(catalog, { query: "D'AGUA" }), [special]);
  const [match] = filterProducts(catalog, { query: '<grande>' });
  assert.equal(escapeHtml(match.name), 'Suco &lt;grande&gt; &amp; &quot;mix&quot; d&#39;água [2]');
});
