'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../../public/js/store.js'), 'utf8');
const utils = readFileSync(join(__dirname, '../../public/js/utils.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function memoryStorage() {
  const values = new Map();
  return {
    getItem: k => values.get(k) ?? null,
    setItem: (k, value) => values.set(k, value),
    removeItem: k => values.delete(k)
  };
}

function driver(role = 'caixa', config = { SUPABASE_URL: 'https://test.invalid', SUPABASE_ANON_KEY: 'public' }) {
  const profile = { id: randomUUID(), login: role, name: 'Nome', role, active: true };
  const state = { user: profile, users: [profile], shift: { id: randomUUID() } };
  const calls = [];
  const channels = [];
  const timers = new Map();
  const navigator = { onLine: true };
  let serial = 0;
  let authCallback;
  const auth = {
    async signInWithPassword({ email }) {
      calls.push(['login', email]);
      return { data: { user: { id: profile.id }, session: {} } };
    },
    async signOut(options) { calls.push(['signOut', options.scope]); return {}; },
    onAuthStateChange(fn) {
      authCallback = fn;
      return { data: { subscription: { unsubscribe() { authCallback = null; } } } };
    },
    stopAutoRefresh() {},
    async updateUser() { calls.push(['password']); return { data: {} }; }
  };
  const client = {
    auth,
    realtime: { async setAuth() { calls.push(['setAuth']); } },
    from(table) {
      const chain = {
        select(fields) { calls.push(['select', table, fields]); return chain; },
        eq(field, value) { calls.push(['eq', field, value]); return chain; },
        order() { return chain; },
        limit() { return chain; },
        insert(row) { calls.push(['insert', table, row]); return chain; },
        update(row) { calls.push(['update', table, row]); return chain; },
        delete() { calls.push(['delete', table]); return chain; },
        async maybeSingle() { return { data: table === 'profiles' ? profile : { number: 4 } }; },
        async single() { return { data: { id: profile.id } }; }
      };
      return chain;
    },
    async rpc(name, args) {
      calls.push([name, args]);
      if (name === 'get_pdv_state') return { data: state };
      return { data: { id: args.p_shift_id || 'id', table_id: 'm1', items: [], total: '13.20' } };
    },
    channel(topic, options) {
      const channel = {
        topic, options,
        on(type, filter, fn) {
          Object.assign(channel, { type, filter, message: fn });
          return channel;
        },
        subscribe(fn) { channel.status = fn; return channel; }
      };
      channels.push(channel);
      return channel;
    },
    async removeChannel(channel) { channel.removed = true; }
  };

  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = Object.assign(new EventTarget(), {
    APP_CONFIG: config, crypto: { randomUUID },
    sessionStorage: memoryStorage(), localStorage: memoryStorage(),
    supabase: { createClient() { return client; } }
  });
  vm.runInNewContext(utils, { window });
  vm.runInNewContext(source, {
    window, document, navigator, URL,
    setTimeout(fn, ms) { timers.set(++serial, { fn, ms }); return serial; },
    clearTimeout(id) { timers.delete(id); },
    fetch: async (path) => {
      calls.push(['fetch', path]);
      return { ok: true, json: async () => ({ user: profile }) };
    }
  });
  async function advance() {
    const [id, timer] = timers.entries().next().value;
    timers.delete(id);
    await timer.fn();
    await tick();
    return timer.ms;
  }
  return {
    store: window.PDVStore, window, document, navigator, timers, channels, advance,
    client, auth, state, profile, calls, signOutEvent: () => authCallback('SIGNED_OUT'),
    login: () => window.PDVStore.login(' TEST@example.org ', 'fixture')
  };
}

module.exports = { driver, tick };
