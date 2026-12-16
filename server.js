'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'db.json');
const scrypt = promisify(crypto.scrypt);
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 5 };

function securityHeaders() {
  const connections = ["'self'", 'https://*.supabase.co', 'wss://*.supabase.co'];
  if (!process.env.NODE_ENV || process.env.NODE_ENV === 'development') {
    connections.push('http://127.0.0.1:54321', 'ws://127.0.0.1:54321',
      'http://localhost:54321', 'ws://localhost:54321');
  }
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js",
      "style-src 'self'", "style-src-attr 'unsafe-inline'",
      'connect-src ' + connections.join(' '),
      "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

// Somente para o demonstrador Node. As contas de produção pertencem ao Supabase Auth.
function localPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32, SCRYPT_OPTIONS);
  return { salt, passwordHash: hash.toString('hex') };
}

async function verifyLocalPassword(user, password) {
  const candidate = await scrypt(password, user?.salt || 'unknown', 32, SCRYPT_OPTIONS);
  const expected = Buffer.from(user?.passwordHash || '', 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(expected, candidate);
}

function createInitialData() {
  return {
    users: [
      { id: 'u-atendente', login: 'atendente', ...localPassword('123'), role: 'atendente', name: 'Atendente' },
      { id: 'u-cozinha', login: 'cozinha', ...localPassword('123'), role: 'cozinha', name: 'Cozinha' },
      { id: 'u-caixa', login: 'caixa', ...localPassword('123'), role: 'caixa', name: 'Caixa' },
      { id: 'u-admin', login: 'admin', ...localPassword('123'), role: 'admin', name: 'Admin' }
    ],
    tables: [
      { id: 'mesa-1', number: 1, name: 'Mesa 1', status: 'free' },
      { id: 'mesa-2', number: 2, name: 'Mesa 2', status: 'free' },
      { id: 'mesa-3', number: 3, name: 'Mesa 3', status: 'free' },
      { id: 'mesa-4', number: 4, name: 'Mesa 4', status: 'free' }
    ],
    products: [
      { id: 'p-peixe-1', category: 'peixes', name: 'Peixe 1', price: 25.0, available: true, stock: null },
      { id: 'p-peixe-2', category: 'peixes', name: 'Peixe 2', price: 30.0, available: true, stock: null },
      { id: 'p-peixe-3', category: 'peixes', name: 'Peixe 3', price: 35.0, available: true, stock: null },
      { id: 'p-peixe-4', category: 'peixes', name: 'Peixe 4', price: 25.0, available: true, stock: null },
      { id: 'p-prato-1', category: 'pratos', name: 'Prato 1', price: 35.0, available: true, stock: null },
      { id: 'p-prato-2', category: 'pratos', name: 'Prato 2', price: 40.0, available: true, stock: null },
      { id: 'p-prato-3', category: 'pratos', name: 'Prato 3', price: 45.0, available: true, stock: null },
      { id: 'p-prato-4', category: 'pratos', name: 'Prato 4', price: 50.0, available: true, stock: null },
      { id: 'p-prato-5', category: 'pratos', name: 'Prato 5', price: 55.0, available: true, stock: null },
      { id: 'p-bebida-1', category: 'bebidas', name: 'Bebida 1', price: 8.0, available: true, stock: null },
      { id: 'p-bebida-2', category: 'bebidas', name: 'Bebida 2', price: 10.0, available: true, stock: null },
      { id: 'p-bebida-3', category: 'bebidas', name: 'Bebida 3', price: 12.0, available: true, stock: null },
      { id: 'p-drink-1', category: 'drinks', name: 'Drink 1', price: 20.0, available: true, stock: null },
      { id: 'p-drink-2', category: 'drinks', name: 'Drink 2', price: 25.0, available: true, stock: null },
      { id: 'p-drink-3', category: 'drinks', name: 'Drink 3', price: 28.0, available: true, stock: null }
    ],
    orders: [],
    sales: []
  };
}

function loadDb(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(dbPath)) {
    const initial = createInitialData();
    saveDb(dbPath, initial);
    return initial;
  }
  const raw = fs.readFileSync(dbPath, 'utf8');
  const db = JSON.parse(raw);
  let migrated = false;
  for (const user of db.users) {
    if (!Object.hasOwn(user, 'password')) continue;
    Object.assign(user, localPassword(String(user.password)));
    delete user.password;
    migrated = true;
  }
  if (migrated) saveDb(dbPath, db);
  return db;
}

function saveDb(dbPath, data) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${dbPath}.tmp`;
  const serialized = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
  fs.renameSync(tmpPath, dbPath);
  return serialized;
}

function publicRecord({ idempotencyKey, ...record }) {
  return record;
}

function getPublicState(db) {
  return {
    tables: db.tables,
    products: db.products,
    orders: db.orders.map(publicRecord),
    sales: db.sales.map(publicRecord),
    users: db.users.map(({ id, login, role, name }) => ({ id, login, role, name }))
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      req.resume();
      reject(Object.assign(new Error('Envie os dados em JSON.'), { status: 415 }));
      return;
    }
    let body = '';
    let bytes = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) {
        reject(Object.assign(new Error('Requisição muito grande.'), { status: 413 }));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        const data = JSON.parse(body);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
        resolve(data);
      } catch {
        reject(new SyntaxError('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(data);
}

function serveStaticFile(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404);
        res.end('Not found');
      } else {
        res.writeHead(500);
        res.end('Server error');
      }
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
    });
    res.end(content);
  });
}

function requestKey(body) {
  const key = Object.hasOwn(body, 'idempotencyKey') ? body.idempotencyKey : body.idempotency_key;
  // Clientes Node antigos não enviam a chave. A interface atual envia o UUID desde a A3.
  if (key === undefined) return undefined;
  if (typeof key !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) {
    throw new SyntaxError('Chave inválida');
  }
  return key.toLowerCase();
}

function quantities(items) {
  if (!Array.isArray(items) || !items.length) return null;
  const grouped = new Map();
  for (const item of items) {
    if (typeof item?.productId !== 'string' || !Number.isSafeInteger(item.qty) || item.qty <= 0) return null;
    const qty = (grouped.get(item.productId) || 0) + item.qty;
    if (qty > 2147483647) return null;
    grouped.set(item.productId, qty);
  }
  return grouped;
}

function validPrice(price) {
  return Number.isFinite(price) && price >= 0 && price <= 99999999.99;
}

function validStock(stock) {
  return stock === null || (Number.isInteger(stock) && stock >= 0 && stock <= 2147483647);
}

function createAppServer(dbPath = DEFAULT_DB_PATH) {
  // Em produção o navegador usa o Supabase Auth, a RLS e as RPCs.
  const staticOnly = process.env.NODE_ENV === 'production';
  const headers = securityHeaders();
  let db = staticOnly ? null : loadDb(dbPath);
  let committed = JSON.stringify(db);
  const sseClients = new Set();
  const loginLimits = new Map();

  function commitAndBroadcast() {
    try {
      committed = saveDb(dbPath, db);
    } catch (error) {
      // Restaurar a versão anterior antes que outro pedido possa observar a alteração.
      db = JSON.parse(committed);
      throw error;
    }
    const payload = `event: state\ndata: ${JSON.stringify(getPublicState(db))}\n\n`;
    for (const client of sseClients) {
      client.write(payload);
    }
  }

  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, mode: staticOnly ? 'static' : 'node' });
        return;
      }
      if (staticOnly && pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Rota não encontrada.' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, getPublicState(db));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(`event: state\ndata: ${JSON.stringify(getPublicState(db))}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/login') {
        const { login, password } = await readJsonBody(req);
        const now = Date.now();
        const address = req.socket.remoteAddress;
        for (const [ip, entry] of loginLimits) {
          if (entry.until <= now) loginLimits.delete(ip);
        }
        const limit = loginLimits.get(address) || { count: 0, until: now + 60000 };
        if (limit.count >= 10) {
          res.setHeader('Retry-After', Math.ceil((limit.until - now) / 1000));
          sendJson(res, 429, { error: 'Aguarde um momento e tente novamente.' });
          return;
        }
        limit.count++;
        loginLimits.set(address, limit);
        const user = db.users.find(u => u.login.toLowerCase() === String(login || '').trim().toLowerCase());
        if (typeof password !== 'string' || !await verifyLocalPassword(user, password)) {
          sendJson(res, 401, { error: 'Login ou senha inválidos.' });
          return;
        }
        loginLimits.delete(address);
        sendJson(res, 200, {
          user: { id: user.id, login: user.login, role: user.role, name: user.name }
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/orders') {
        const body = await readJsonBody(req);
        const idempotencyKey = requestKey(body);
        const grouped = quantities(body.items);
        if (!grouped) {
          sendJson(res, 400, { error: 'Itens ou quantidades inválidos.' });
          return;
        }
        const note = String(body.note || '').trim();
        const attendant = String(body.attendant || 'Atendente').trim();
        const prior = idempotencyKey && db.orders.find(o => o.idempotencyKey === idempotencyKey);
        if (prior) {
          if (prior.tableId !== body.tableId || prior.note !== note || prior.attendant !== attendant ||
              prior.items.length !== grouped.size || prior.items.some(i => grouped.get(i.productId) !== i.qty)) {
            sendJson(res, 409, { error: 'Chave já utilizada em outro pedido.' });
            return;
          }
          sendJson(res, 201, { order: publicRecord(prior) });
          return;
        }
        const table = db.tables.find((t) => t.id === body.tableId);
        if (!table) {
          sendJson(res, 404, { error: 'Mesa não encontrada.' });
          return;
        }
        const resolvedItems = [];
        for (const [productId, qty] of grouped) {
          const product = db.products.find((p) => p.id === productId);
          if (!product || !validPrice(product.price) || !validStock(product.stock)) {
            sendJson(res, 400, { error: 'Item inválido no pedido.' });
            return;
          }
          if (!product.available) {
            sendJson(res, 409, { error: `${product.name} está esgotado no momento.` });
            return;
          }
          if (typeof product.stock === 'number' && product.stock < qty) {
            sendJson(res, 409, { error: `Estoque insuficiente para ${product.name} (${product.stock} restante).` });
            return;
          }
          resolvedItems.push({
            productId: product.id,
            name: product.name,
            category: product.category,
            price: product.price,
            qty
          });
        }

        const totalCents = resolvedItems.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0);
        if (!validPrice(totalCents / 100)) {
          sendJson(res, 400, { error: 'Total do pedido inválido.' });
          return;
        }
        for (const item of resolvedItems) {
          const product = db.products.find((p) => p.id === item.productId);
          if (typeof product.stock === 'number') {
            product.stock -= item.qty;
            if (product.stock <= 0) {
              product.stock = 0;
              product.available = false;
            }
          }
        }

        const order = {
          id: `ord-${crypto.randomUUID()}`,
          idempotencyKey,
          tableId: table.id,
          tableName: table.name,
          items: resolvedItems,
          note,
          attendant,
          total: totalCents / 100,
          kitchenStatus: 'pending',
          billStatus: 'open',
          createdAt: new Date().toISOString()
        };

        db.orders.push(order);
        table.status = 'occupied';
        commitAndBroadcast();
        sendJson(res, 201, { order: publicRecord(order) });
        return;
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/orders/')) {
        const { kitchenStatus } = await readJsonBody(req);
        const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length));
        const order = db.orders.find((o) => o.id === orderId);
        if (!order) {
          sendJson(res, 404, { error: 'Pedido não encontrado.' });
          return;
        }
        if (order.billStatus !== 'open') {
          sendJson(res, 409, { error: 'Pedido encerrado.' });
          return;
        }
        const next = { pending: 'preparing', preparing: 'ready', ready: 'delivered' };
        if (!kitchenStatus || next[order.kitchenStatus] !== kitchenStatus) {
          sendJson(res, 400, { error: 'Status de cozinha inválido.' });
          return;
        }
        order.kitchenStatus = kitchenStatus;
        order.updatedAt = new Date().toISOString();
        commitAndBroadcast();
        sendJson(res, 200, { order: publicRecord(order) });
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/tables/') && pathname.endsWith('/close')) {
        const body = await readJsonBody(req);
        const { paymentMethod = 'pix' } = body;
        const idempotencyKey = requestKey(body);
        const tableId = decodeURIComponent(pathname.slice('/api/tables/'.length, -'/close'.length));
        const table = db.tables.find((t) => t.id === tableId);
        const prior = idempotencyKey && db.sales.find(s => s.idempotencyKey === idempotencyKey);
        if (prior) {
          if (prior.tableId !== tableId || prior.paymentMethod !== paymentMethod) {
            sendJson(res, 409, { error: 'Chave já utilizada em outro fechamento.' });
            return;
          }
          sendJson(res, 200, { sale: publicRecord(prior), table });
          return;
        }
        if (!table) {
          sendJson(res, 404, { error: 'Mesa não encontrada.' });
          return;
        }
        const validMethods = ['pix', 'dinheiro', 'cartao'];
        if (!validMethods.includes(paymentMethod)) {
          sendJson(res, 400, { error: 'Forma de pagamento inválida.' });
          return;
        }

        const openOrders = db.orders.filter((o) => o.tableId === table.id && o.billStatus === 'open');
        if (!openOrders.length) {
          sendJson(res, 409, { error: 'Mesa sem pedidos abertos.' });
          return;
        }
        const total = openOrders.reduce((sum, o) => sum + Math.round(o.total * 100), 0) / 100;
        if (!validPrice(total) || openOrders.some(o => !validPrice(o.total))) {
          sendJson(res, 400, { error: 'Total da conta inválido.' });
          return;
        }
        const itemsSummary = openOrders.flatMap((o) => o.items);

        for (const o of openOrders) {
          o.billStatus = 'closed';
          o.kitchenStatus = 'delivered';
        }

        const sale = {
          id: `sale-${crypto.randomUUID()}`,
          idempotencyKey,
          tableId: table.id,
          tableName: table.name,
          paymentMethod,
          total,
          orderCount: openOrders.length,
          items: itemsSummary,
          closedAt: new Date().toISOString()
        };

        db.sales.unshift(sale);
        table.status = 'free';
        commitAndBroadcast();
        sendJson(res, 200, { sale: publicRecord(sale), table });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/tables') {
        const body = await readJsonBody(req);
        const nextNum = db.tables.reduce((max, t) => Math.max(max, Number(t.number) || 0), 0) + 1;
        const name = String(body.name || `Mesa ${nextNum}`).trim();
        const table = {
          id: `mesa-${crypto.randomUUID().slice(0, 6)}`,
          number: nextNum,
          name,
          status: 'free'
        };
        db.tables.push(table);
        commitAndBroadcast();
        sendJson(res, 201, { table });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/tables/')) {
        const tableId = decodeURIComponent(pathname.slice('/api/tables/'.length));
        const idx = db.tables.findIndex((t) => t.id === tableId);
        if (idx === -1) {
          sendJson(res, 404, { error: 'Mesa não encontrada.' });
          return;
        }
        if (db.tables[idx].status === 'occupied') {
          sendJson(res, 409, { error: 'Feche a conta da mesa antes de removê-la.' });
          return;
        }
        db.tables.splice(idx, 1);
        commitAndBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/products') {
        const body = await readJsonBody(req);
        const category = String(body.category || '').toLowerCase();
        const validCategories = ['bebidas', 'peixes', 'pratos', 'drinks'];
        const name = String(body.name || '').trim();
        const price = body.price;
        const stock = body.stock ?? null;
        if (!validCategories.includes(category) || !name || !validPrice(price) || !validStock(stock)) {
          sendJson(res, 400, { error: 'Dados do produto inválidos.' });
          return;
        }
        const product = {
          id: `p-${crypto.randomUUID().slice(0, 8)}`,
          category,
          name,
          price: Number(price.toFixed(2)),
          available: body.available !== false && (stock === null || stock > 0),
          stock
        };
        db.products.push(product);
        commitAndBroadcast();
        sendJson(res, 201, { product });
        return;
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/products/')) {
        const body = await readJsonBody(req);
        const productId = decodeURIComponent(pathname.slice('/api/products/'.length));
        const product = db.products.find((p) => p.id === productId);
        if (!product) {
          sendJson(res, 404, { error: 'Produto não encontrado.' });
          return;
        }
        if ((body.price !== undefined && !validPrice(body.price)) ||
            (body.stock !== undefined && !validStock(body.stock))) {
          sendJson(res, 400, { error: 'Preço ou estoque inválido.' });
          return;
        }
        if (body.name !== undefined) {
          const trimmed = String(body.name).trim();
          if (!trimmed) {
            sendJson(res, 400, { error: 'Nome inválido.' });
            return;
          }
          product.name = trimmed;
        }
        if (body.price !== undefined) {
          product.price = Number(body.price.toFixed(2));
        }
        if (body.category !== undefined && ['bebidas', 'peixes', 'pratos', 'drinks'].includes(body.category)) {
          product.category = body.category;
        }
        if (body.stock !== undefined) {
          product.stock = body.stock;
        }
        if (body.available !== undefined) {
          product.available = Boolean(body.available);
        }
        if (product.stock === 0) product.available = false;
        commitAndBroadcast();
        sendJson(res, 200, { product });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/products/')) {
        const productId = decodeURIComponent(pathname.slice('/api/products/'.length));
        const idx = db.products.findIndex((p) => p.id === productId);
        if (idx === -1) {
          sendJson(res, 404, { error: 'Produto não encontrado.' });
          return;
        }
        db.products.splice(idx, 1);
        commitAndBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sales/clear') {
        sendJson(res, 410, { error: 'O histórico de vendas não pode ser apagado.' });
        return;
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/users/')) {
        const body = await readJsonBody(req);
        const userId = decodeURIComponent(pathname.slice('/api/users/'.length));
        const user = db.users.find((u) => u.id === userId);
        if (!user) {
          sendJson(res, 404, { error: 'Usuário não encontrado.' });
          return;
        }
        if (body.password !== undefined) {
          if (typeof body.password !== 'string' || body.password.trim().length < 12) {
            sendJson(res, 400, { error: 'Use uma senha de pelo menos 12 caracteres.' });
            return;
          }
          Object.assign(user, localPassword(body.password));
        }
        if (body.name !== undefined && String(body.name).trim()) {
          user.name = String(body.name).trim();
        }
        commitAndBroadcast();
        sendJson(res, 200, { user: { id: user.id, login: user.login, role: user.role, name: user.name } });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Rota não encontrada.' });
        return;
      }

      serveStaticFile(pathname, res);
    } catch (err) {
      if (err.status === 413 || err.status === 415) {
        sendJson(res, err.status, { error: err.message });
      } else if (err instanceof SyntaxError || err instanceof URIError) {
        sendJson(res, 400, { error: 'Requisição inválida.' });
      } else {
        sendJson(res, 500, { error: 'Erro interno do servidor.' });
      }
    }
  });

  server.on('close', () => {
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
  });

  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const server = createAppServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`PDV Praia rodando em http://localhost:${port}`);
  });
}

module.exports = { createAppServer, createInitialData };
