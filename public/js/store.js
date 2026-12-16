(function () {
  const cfg = window.APP_CONFIG || {};
  const isSupabaseMode = Boolean(cfg.SUPABASE_URL || cfg.SUPABASE_ANON_KEY);

  function makeId(prefix) {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `${prefix}-${window.crypto.randomUUID().slice(0, 8)}`;
    }
    return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function nodeRequest(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Erro HTTP ${res.status}`);
    }
    return data;
  }

  function createNodeDriver() {
    let eventSource = null;

    return {
      modeLabel: 'Servidor Local / Nuvem Node',
      async login(login, password) {
        const res = await nodeRequest('/api/login', {
          method: 'POST',
          body: JSON.stringify({ login, password })
        });
        return res.user;
      },
      async fetchState() {
        return nodeRequest('/api/state');
      },
      subscribe(onState) {
        if (eventSource) eventSource.close();
        eventSource = new EventSource('/api/events');
        eventSource.addEventListener('state', (evt) => {
          try {
            onState(JSON.parse(evt.data));
          } catch {
            // Ignore malformed chunk
          }
        });
        return () => {
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
        };
      },
      createOrder: (payload) => nodeRequest('/api/orders', { method: 'POST', body: JSON.stringify(payload) }),
      updateOrderStatus: (orderId, kitchenStatus) =>
        nodeRequest(`/api/orders/${encodeURIComponent(orderId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ kitchenStatus })
        }),
      closeTable: (tableId, paymentMethod, idempotencyKey) =>
        nodeRequest(`/api/tables/${encodeURIComponent(tableId)}/close`, {
          method: 'POST',
          body: JSON.stringify({ paymentMethod, idempotencyKey })
        }),
      createTable: (name) => nodeRequest('/api/tables', { method: 'POST', body: JSON.stringify({ name }) }),
      deleteTable: (tableId) => nodeRequest(`/api/tables/${encodeURIComponent(tableId)}`, { method: 'DELETE' }),
      createProduct: (product) => nodeRequest('/api/products', { method: 'POST', body: JSON.stringify(product) }),
      updateProduct: (id, patch) =>
        nodeRequest(`/api/products/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
      deleteProduct: (id) => nodeRequest(`/api/products/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      async clearSales() {
        throw new Error('Encerramento de turno disponível somente no modo Supabase.');
      },
      updateUser: (id, patch) =>
        nodeRequest(`/api/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })
    };
  }

  // O site é estático. Carregar o SDK oficial somente no modo Supabase.
  let sdkPromise;
  function loadSDK() {
    if (window.supabase?.createClient) return Promise.resolve(window.supabase);
    if (!sdkPromise) {
      sdkPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js';
        script.integrity = 'sha384-52qrr4g2otI6DO3GY9aVkrMvpcIQmZsUFXzMF3SqV/x7cWDxfdXmNBaNj1lio1MV';
        script.crossOrigin = 'anonymous';
        script.onload = () => window.supabase?.createClient ? resolve(window.supabase) : reject();
        script.onerror = () => reject();
        document.head.appendChild(script);
      }).catch(() => {
        sdkPromise = null;
        throw new Error('Não foi possível carregar a conexão com o servidor.');
      });
    }
    return sdkPromise;
  }

  function normalizeAccount(row) {
    return {
      tableId: row.table_id, tableName: row.table_name,
      customerId: row.customer_id ?? null, customerName: row.customer_id ? row.table_name : null
    };
  }

  function normalizeOrder(row) {
    return {
      id: row.id, ...normalizeAccount(row),
      items: row.items, note: row.note || '', total: Number(row.total),
      attendant: row.attendant_name || row.attendant || 'Atendente',
      attendantId: row.attendant_id, kitchenStatus: row.kitchen_status,
      hasKitchenItems: row.has_kitchen_items, has_kitchen_items: row.has_kitchen_items,
      billStatus: row.bill_status, createdAt: row.created_at, updatedAt: row.updated_at
    };
  }

  function normalizeCancellation(row) {
    return {
      id: row.id, orderId: row.order_id, productId: row.product_id, quantity: Number(row.quantity),
      originStage: row.origin_stage, classification: row.classification, stockRestored: row.stock_restored
    };
  }

  function normalizeSale(row) {
    const total = Number(row.total);
    // Vendas anteriores à 005 registravam apenas a forma de pagamento e o total.
    const payments = row.payments ?? [{
      method: row.payment_method, amount_paid: total, amount_applied: total, change_amount: 0
    }];
    return {
      id: row.id, ...normalizeAccount(row),
      paymentMethod: row.payment_method, total, items: row.items,
      payments: payments.map(p => ({
        method: p.method, amountPaid: Number(p.amount_paid),
        amountApplied: Number(p.amount_applied), changeAmount: Number(p.change_amount)
      })),
      orderCount: row.order_count, closedAt: row.closed_at, closedBy: row.closed_by,
      shiftId: row.shift_id, status: row.status
    };
  }

  function normalizeShift(row) {
    return row && { id: row.id, openedAt: row.opened_at, closedAt: row.closed_at, closedBy: row.closed_by };
  }

  function normalizeState(data) {
    return {
      user: data.user, users: data.users || [], tables: data.tables || [],
      customers: (data.customers || []).map(c => ({
        id: c.id, name: c.name, phone: c.phone, active: c.active, createdAt: c.created_at
      })),
      products: (data.products || []).map(p => ({ ...p, price: Number(p.price) })),
      orders: window.PDVUtils.sortKitchenOrdersFIFO((data.orders || []).map(normalizeOrder)),
      sales: (data.sales || []).map(normalizeSale),
      shift: normalizeShift(data.shift)
    };
  }

  function createSupabaseDriver() {
    const supabaseUrl = String(cfg.SUPABASE_URL || '').trim();
    const storageKey = 'pdv-auth-' + supabaseUrl;
    const loginError = 'Login ou senha inválidos.';
    const signedOut = 'Sessão encerrada. Entre novamente.';
    const offline = 'Reconectando. Tente novamente em instantes.';
    const failed = 'Operação não concluída. Confira os dados e tente novamente.';
    const attempts = new Map();
    let client;
    let authListener;
    let ending;
    let signingIn = false;
    let latestRead;
    let closingChannel;
    let user = null;
    let shiftId = null;
    let epoch = 0;
    let sync;
    let status = 'disconnected';

    // O app legado restaura o perfil antes do carregamento assíncrono do SDK.
    // Nunca iniciar essa restauração em uma aba sem sessão Auth.
    if (!window.sessionStorage.getItem(storageKey)) window.localStorage.removeItem('pdv_praia_user');

    function setStatus(value) {
      status = value;
      sync?.onStatus(value);
    }

    function clearSession() {
      epoch++;
      attempts.clear();
      latestRead = null;
      user = null;
      shiftId = null;
      const previous = sync;
      previous?.stop();
      status = 'signed_out';
      window.localStorage.removeItem('pdv_praia_user');
      previous?.onStatus(status);
      previous?.onState(normalizeState({ user: null, shift: null }));
    }

    async function connect() {
      if (ending) await ending;
      if (client) return client;
      const sdk = await loadSDK();
      if (client) return client;
      const url = new URL(supabaseUrl);
      if (!cfg.SUPABASE_ANON_KEY || (url.protocol !== 'https:' &&
          !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
        throw new Error('Configuração da nuvem inválida.');
      }
      client = sdk.createClient(supabaseUrl, cfg.SUPABASE_ANON_KEY, {
        auth: {
          storage: window.sessionStorage, storageKey, persistSession: true,
          autoRefreshToken: true, detectSessionInUrl: false
        }
      });
      authListener = client.auth.onAuthStateChange((event) => {
        // Não aguardar outras chamadas de Auth dentro do callback do SDK.
        if (event === 'SIGNED_OUT') clearSession();
      }).data.subscription;
      return client;
    }

    async function logout() {
      if (ending) return ending;
      if (!client && window.sessionStorage.getItem(storageKey)) {
        await connect().catch(() => {});
      }
      authListener?.unsubscribe();
      authListener = null;
      const current = client;
      client = null;
      clearSession();
      if (!current) {
        window.sessionStorage.removeItem(storageKey);
        return;
      }
      ending = (async () => {
        try {
          const { error } = await current.auth.signOut({ scope: 'local' });
          if (error) throw error;
        } catch {
          throw new Error('Sessão local encerrada. Não foi possível confirmar a saída no servidor.');
        } finally {
          await current.auth.stopAutoRefresh();
          window.sessionStorage.removeItem(storageKey);
          window.sessionStorage.removeItem(storageKey + '-code-verifier');
          window.sessionStorage.removeItem(storageKey + '-user');
          ending = null;
        }
      })();
      return ending;
    }

    async function login(login, password) {
      if (signingIn) throw new Error(loginError);
      signingIn = true;
      try {
        return await authenticate(login, password);
      } finally {
        signingIn = false;
      }
    }

    async function authenticate(login, password) {
      if (ending) await ending;
      if (user) await logout();
      const version = epoch;
      try {
        const sb = await connect();
        if (version !== epoch) throw new Error();
        const username = String(login || '').trim().toLowerCase();
        const local = ['localhost', '127.0.0.1'].includes(new URL(supabaseUrl).hostname);
        const email = local && username && !username.includes('@') ? username + '@pdvpraia.local' : username;
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error || !data?.session || version !== epoch) throw new Error();
        const result = await sb.from('profiles').select('id,login,name,role,active')
          .eq('id', data.user.id).eq('active', true).maybeSingle();
        if (result.error || !result.data?.active || result.data.id !== data.user.id || version !== epoch) {
          throw new Error();
        }
        user = result.data;
        status = 'disconnected';
        return user;
      } catch {
        if (client && version === epoch) await logout().catch(() => {});
        throw new Error(loginError);
      }
    }

    // Somente mensagens locais vão à interface, inclusive em falhas de transporte.
    async function request(run) {
      const version = epoch;
      const sb = await connect();
      if (version !== epoch) throw new Error(signedOut);
      let response;
      try {
        response = await run(sb);
      } catch {
        throw new Error(offline);
      }
      if (version !== epoch) throw new Error(signedOut);
      const { data, error } = response;
      if (error) {
        if (response.status === 401) {
          await logout().catch(() => {});
          throw new Error(signedOut);
        }
        if (error.code === '42501') throw new Error('Acesso negado.');
        if (response.status === 0) throw new Error(offline);
        throw new Error(failed);
      }
      return data;
    }

    function fetchState() {
      // A leitura manual após uma escrita pode ultrapassar uma leitura do Realtime.
      const version = epoch;
      const read = request(sb => sb.rpc('get_pdv_state')).then(async data => {
        if (version !== epoch) throw new Error(signedOut);
        if (read !== latestRead) return latestRead;
        if (!data?.user?.active || (user && user.id !== data.user.id)) {
          await logout().catch(() => {});
          throw new Error(signedOut);
        }
        const state = normalizeState(data);
        user = state.user;
        shiftId = state.shift?.id || null;
        return state;
      });
      latestRead = read;
      return read;
    }

    function requireOnline() {
      if (!user) throw new Error(signedOut);
      if (navigator.onLine === false || (sync && status !== 'online')) throw new Error(offline);
    }

    async function rpc(name, args) {
      requireOnline();
      const result = await request(sb => sb.rpc(name, args));
      // PostgREST pode representar um retorno composto como uma lista unitária.
      const row = Array.isArray(result) ? result[0] : result;
      if (!row?.id) throw new Error(failed);
      return row;
    }

    // Separar retentativas de mesas e balcão, mesmo quando os IDs coincidem.
    function accountKey({ tableId, customerId }) {
      requireOnline();
      const id = tableId ?? customerId;
      if ((tableId != null && customerId != null) || typeof id !== 'string' || !id.trim()) {
        throw new Error('Selecione uma mesa ou um cliente.');
      }
      return (tableId != null ? 'mesa:' : 'cliente:') + id;
    }

    // Uma tentativa por conta, turno ou item. Conservar o UUID em caso de resposta perdida.
    async function submit(name, id, args, key) {
      requireOnline();
      const slot = name + ':' + id;
      const fingerprint = JSON.stringify(args);
      let attempt = attempts.get(slot);
      if (!attempt || attempt.fingerprint !== fingerprint || (key && attempt.key !== key)) {
        if (attempt?.pending) throw new Error('Operação em andamento.');
        attempt = { fingerprint, key: key || window.crypto.randomUUID() };
        attempts.set(slot, attempt);
      }
      if (!attempt.pending) {
        attempt.pending = rpc(name, { ...args, p_idempotency_key: attempt.key })
          .then(row => {
            if (attempts.get(slot) === attempt) attempts.delete(slot);
            return row;
          }).finally(() => { attempt.pending = null; });
      }
      return attempt.pending;
    }

    // Broadcast só invalida o estado. Recarregar pela RLS após cada reconexão
    // cobre também mudanças ocorridas enquanto o aparelho estava sem sinal.
    function subscribe(onState, onStatus = () => {}) {
      sync?.stop();
      let channel;
      let channelOwner;
      let retryTimer;
      let refreshTimer;
      let delay = 1000;
      let generation = 0;
      let stopped = false;

      function disconnect() {
        generation++;
        clearTimeout(retryTimer);
        clearTimeout(refreshTimer);
        refreshTimer = null;
        const old = channel;
        channel = null;
        if (old) closingChannel = channelOwner.removeChannel(old).catch(() => {});
      }

      function retry() {
        if (stopped) return;
        disconnect();
        if (navigator.onLine === false) {
          setStatus('offline');
          return;
        }
        setStatus('reconnecting');
        retryTimer = setTimeout(start, delay);
        delay = Math.min(delay * 2, 30000);
      }

      async function start() {
        if (stopped) return;
        disconnect();
        if (navigator.onLine === false) return setStatus('offline');
        setStatus('reconnecting');
        const current = generation;
        let reading = false;
        let queued = null;

        async function refresh(reason = 'refresh') {
          if (current !== generation) return;
          if (reason === 'order_ready') {
            // O aviso de pronto substitui o refresh agendado pela mesma transação.
            clearTimeout(refreshTimer);
            refreshTimer = null;
          }
          if (reading) {
            if (queued !== 'order_ready') queued = reason;
            return;
          }
          reading = true;
          try {
            const state = await fetchState();
            if (current !== generation || queued === 'order_ready') return;
            delay = 1000;
            setStatus('online');
            onState(state, reason);
          } catch {
            if (current === generation) retry();
          } finally {
            reading = false;
            if (queued && current === generation) {
              const next = queued;
              queued = null;
              refresh(next);
            }
          }
        }

        function schedule() {
          if (current !== generation) return;
          // O INSERT e o UPDATE já publicam refresh no canal privado, inclusive
          // quando a última unidade deixa de ser visível à cozinha pela RLS.
          if (user?.role === 'cozinha') return refresh();
          if (!refreshTimer) {
            refreshTimer = setTimeout(() => {
              refreshTimer = null;
              return refresh();
            }, 80);
          }
        }

        try {
          const sb = await connect();
          if (current !== generation) return;
          // Revalidar também se o servidor recusar a entrada no canal privado.
          if (!user || delay > 1000) {
            await fetchState();
            if (current !== generation) return;
          }
          await closingChannel;
          if (current !== generation) return;
          await sb.realtime.setAuth();
          if (current !== generation) return;
          channelOwner = sb;
          channel = sb.channel('pdv:state', { config: { private: true } });
          channel.on('broadcast', { event: 'order_ready' }, () => refresh('order_ready'));
          channel.on('broadcast', { event: 'refresh' }, schedule).subscribe(event => {
            if (current !== generation) return;
            if (event === 'SUBSCRIBED') refresh();
            if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(event)) retry();
          });
        } catch {
          if (current === generation) retry();
        }
      }

      function visible() {
        if (document.visibilityState === 'visible') start();
      }

      function stop() {
        if (stopped) return;
        stopped = true;
        disconnect();
        window.removeEventListener('online', start);
        window.removeEventListener('offline', retry);
        document.removeEventListener('visibilitychange', visible);
        sync = null;
        status = 'disconnected';
      }

      if (status === 'signed_out') {
        onStatus(status);
        return () => {};
      }
      sync = { stop, onState, onStatus };
      window.addEventListener('online', start);
      window.addEventListener('offline', retry);
      document.addEventListener('visibilitychange', visible);
      start();
      return stop;
    }

    function fields(values, allowed) {
      return Object.fromEntries(allowed.filter(k => Object.hasOwn(values, k)).map(k => [k, values[k]]));
    }

    function identifier(value) {
      if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Identificador inválido.');
      return value;
    }

    // Cadastros administrativos usam as permissões de coluna e as políticas da 001.
    async function manage(run) {
      requireOnline();
      if (user.role !== 'admin') throw new Error('Acesso negado.');
      return request(sb => run(sb).select('id').single());
    }

    const productFields = ['name', 'category', 'price', 'stock', 'available', 'goes_to_kitchen'];

    // Compatibilidade até o Antigravity ligar o botão existente diretamente a logout().
    document.addEventListener('click', event => {
      if (event.target.closest?.('[data-action="logout"]')) logout().catch(() => {});
    }, true);

    return {
      modeLabel: 'Nuvem Supabase (4G)',
      login, logout, fetchState, subscribe,
      getConnectionStatus: () => status,
      getCurrentUser: async () => (await fetchState()).user,

      async createCustomer({ name, phone }) {
        requireOnline();
        if (typeof name !== 'string' || !name.trim()) throw new Error('Informe o nome do cliente.');
        if (phone != null && typeof phone !== 'string') throw new Error('Telefone inválido.');
        return request(sb => sb.from('pdv_customers').insert({
          name: name.trim(), phone: phone?.trim() || null
        }).select('id').single());
      },
      async createOrder(payload) {
        const account = accountKey(payload);
        const items = payload.items.map(({ productId, qty }) => ({ productId, qty }));
        items.sort((a, b) => String(a.productId).localeCompare(String(b.productId)));
        const row = await submit('create_order', account, {
          p_table_id: payload.tableId ?? null,
          ...(payload.customerId != null ? { p_customer_id: payload.customerId } : {}),
          p_items: items, p_note: String(payload.note || '').trim()
        }, payload.idempotencyKey ?? payload.idempotency_key);
        return { order: normalizeOrder(row) };
      },
      async removeOrderItemUnit({ orderId, productId, idempotencyKey, idempotency_key, reason = '' }) {
        const row = await submit('remove_order_item_unit', JSON.stringify([orderId, productId]), {
          p_order_id: identifier(orderId), p_product_id: identifier(productId),
          p_reason: String(reason ?? '').trim()
        }, idempotencyKey ?? idempotency_key);
        return { order: normalizeOrder(row) };
      },
      async cancelDishItem({ orderId, productId, quantity = 1, reason, forceWaste = false,
        idempotencyKey, idempotency_key }) {
        requireOnline();
        if (typeof reason !== 'string' || [...reason.trim()].length < 3) {
          throw new Error('Informe uma justificativa com pelo menos três caracteres.');
        }
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 2147483647 || typeof forceWaste !== 'boolean') {
          throw new Error('Quantidade ou classificação inválida.');
        }
        const row = await submit('cancel_dish_item', JSON.stringify([orderId, productId]), {
          p_order_id: identifier(orderId), p_product_id: identifier(productId),
          p_quantity: quantity, p_reason: reason.trim(), p_force_waste: forceWaste
        }, idempotencyKey ?? idempotency_key);
        return { cancellation: normalizeCancellation(row) };
      },
      async updateOrderStatus(orderId, kitchenStatus) {
        const row = await rpc('update_kitchen_status', { p_order_id: orderId, p_kitchen_status: kitchenStatus });
        return { order: normalizeOrder(row) };
      },
      async closeTable(tableId, paymentMethod, key) {
        const row = await submit('close_table', tableId, {
          p_table_id: tableId, p_payment_method: paymentMethod
        }, key);
        return { sale: normalizeSale(row) };
      },
      async closeAccount(payload) {
        const account = accountKey(payload);
        const { tableId, customerId, payments } = payload;
        if (!Array.isArray(payments) || !payments.length) throw new Error('Informe o pagamento.');
        const installments = payments.map(p => {
          if (!['pix', 'dinheiro', 'cartao'].includes(p?.method) ||
              !Number.isFinite(p.amountPaid) || p.amountPaid <= 0) throw new Error('Pagamento inválido.');
          return { method: p.method, amount_paid: p.amountPaid };
        });
        const row = await submit('close_account', account, {
          p_table_id: tableId ?? null, p_customer_id: customerId ?? null, p_payments: installments
        }, payload.idempotencyKey ?? payload.idempotency_key);
        return { sale: normalizeSale(row) };
      },
      async getAdminSalesReport({ startDate, endDate, productId, paymentMethod, category }) {
        requireOnline();
        const report = await request(sb => sb.rpc('get_admin_sales_report', {
          p_start_date: startDate, p_end_date: endDate, p_product_id: productId ?? null,
          p_payment_method: paymentMethod ?? null, p_category: category ?? null
        }));
        if (!report?.by_method) throw new Error(failed);
        return {
          total: Number(report.total), byMethod: report.by_method,
          products: report.products.map(p => ({
            productId: p.product_id, name: p.name, qty: Number(p.qty), total: Number(p.total)
          })),
          sales: report.sales.map(s => ({ ...normalizeSale(s), filteredTotal: Number(s.filtered_total) }))
        };
      },
      async getCancellationsReport({ startDate, endDate, classification = 'all', productId }) {
        requireOnline();
        const report = await request(sb => sb.rpc('get_cancellations_report', {
          p_start_date: startDate, p_end_date: endDate,
          p_classification: classification, p_product_id: productId ?? null
        }));
        if (!report?.summary || !Array.isArray(report.ranking) || !Array.isArray(report.cancellations)) {
          throw new Error(failed);
        }
        const totals = row => ({ quantity: Number(row.quantity), total: Number(row.total) });
        return {
          summary: {
            cancelamento: totals(report.summary.cancelamento),
            desperdicio: totals(report.summary.desperdicio)
          },
          ranking: report.ranking.map(p => ({
            productId: p.product_id, productName: p.product_name,
            quantity: Number(p.quantity), totalLost: Number(p.total_lost)
          })),
          cancellations: report.cancellations.map(c => ({
            ...normalizeCancellation(c), tableId: c.table_id, tableName: c.table_name,
            customerId: c.customer_id, customerName: c.customer_name, productName: c.product_name,
            category: c.category, unitPrice: Number(c.unit_price), totalLost: Number(c.total_lost),
            reason: c.reason, canceledBy: c.canceled_by, canceledByName: c.canceled_by_name,
            canceledByRole: c.canceled_by_role, createdAt: c.created_at
          }))
        };
      },
      async closeShift(id = shiftId, key) {
        if (!id) throw new Error('Nenhum turno aberto.');
        const row = await submit('close_shift', id, { p_shift_id: id }, key);
        if (shiftId === id) shiftId = null;
        return { shift: normalizeShift(row) };
      },
      clearSales() {
        return this.closeShift();
      },
      async createTable(name) {
        requireOnline();
        const last = await request(sb => sb.from('pdv_tables').select('number')
          .order('number', { ascending: false }).limit(1).maybeSingle());
        const number = (last?.number || 0) + 1;
        return manage(sb => sb.from('pdv_tables').insert({
          id: makeId('mesa'), number, name: String(name || '').trim() || 'Mesa ' + number
        }));
      },
      deleteTable: id => manage(sb => sb.from('pdv_tables').delete().eq('id', identifier(id))),
      createProduct: product => manage(sb => sb.from('pdv_products').insert({
        id: makeId('p'), goes_to_kitchen: product.category === 'pratos', ...fields(product, productFields)
      })),
      updateProduct: (id, patch) => manage(sb => sb.from('pdv_products')
        .update(fields(patch, productFields)).eq('id', identifier(id))),
      deleteProduct: id => manage(sb => sb.from('pdv_products').delete().eq('id', identifier(id))),
      async updateUser(id, patch) {
        if (Object.hasOwn(patch, 'password')) {
          requireOnline();
          if (user.id !== id) throw new Error('A senha deve ser alterada pelo titular no Supabase Auth.');
          await request(sb => sb.auth.updateUser({ password: patch.password }));
          return { id };
        }
        return manage(sb => sb.from('profiles')
          .update(fields(patch, ['name', 'login', 'role', 'active'])).eq('id', identifier(id)));
      }
    };
  }

  window.PDVStore = isSupabaseMode ? createSupabaseDriver() : createNodeDriver();
})();
