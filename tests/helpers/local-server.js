'use strict';

const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createAppServer } = require('../../server');

async function localServer(t, initialData) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'pdv-c5-'));
  const dbPath = path.join(dir, 'db.json');
  if (initialData) fs.writeFileSync(dbPath, JSON.stringify(initialData));

  let server;
  async function start() {
    server = createAppServer(dbPath);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  async function stop() {
    if (!server?.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeIdleConnections?.();
    await closed;
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await start();

  function request(route, options) {
    return fetch(`http://127.0.0.1:${server.address().port}${route}`, options);
  }
  async function api(method, route, body) {
    const response = await request('/api/' + route, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  }
  return {
    request, api, dbPath,
    snapshot: () => JSON.parse(fs.readFileSync(dbPath, 'utf8')),
    state: async () => (await api('GET', 'state')).data,
    restart: async () => { await stop(); await start(); }
  };
}

module.exports = { localServer };
