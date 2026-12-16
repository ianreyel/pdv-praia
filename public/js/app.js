(function () {
  const {
    CATEGORIES,
    KITCHEN_LABELS,
    PAYMENT_LABELS,
    escapeHtml,
    filterProducts,
    sortKitchenOrdersFIFO,
    formatMoney,
    formatTime,
    playKitchenBeep
  } = window.PDVUtils;
  const store = window.PDVStore;

  const SESSION_KEY = 'pdv_praia_user';
  const DRAFT_STORAGE_KEY = 'pdv_praia_draft';
  const CHECKOUT_STORAGE_KEY = 'pdv_praia_checkout';
  const READY_ALERTS_KEY = 'pdv_praia_ready_alerts';
  const KITCHEN_ALERTS_KEY = 'pdv_praia_kitchen_alerts';
  const VALID_ROLES = ['atendente', 'cozinha', 'caixa', 'admin'];
  const ROLE_LABELS = {
    atendente: 'Atendente',
    cozinha: 'Cozinha',
    caixa: 'Caixa',
    admin: 'Admin'
  };
  const ROLE_SCREENS = {
    atendente: ['tables', 'customers', 'table-detail', 'categories', 'items', 'summary', 'ready', 'kitchen'],
    cozinha: ['kitchen'],
    caixa: ['tables', 'customers', 'table-detail', 'categories', 'items', 'summary', 'ready', 'kitchen', 'checkout', 'cashier'],
    admin: ['tables', 'customers', 'table-detail', 'categories', 'items', 'summary', 'ready', 'kitchen', 'checkout', 'cashier', 'admin']
  };
  const PAYMENT_METHOD_LABELS = {
    ...PAYMENT_LABELS,
    misto: 'Misto'
  };
  const CANCEL_DISH_QUICK_REASONS = [
    'Faltou ingrediente',
    'Cliente desistiu',
    'Demora no preparo',
    'Erro no lançamento'
  ];
  const CANCEL_STAGE_LABELS = {
    pending: 'Aguardando',
    preparing: 'Em preparo',
    ready: 'Pronto',
    delivered: 'Entregue'
  };
  const isSupabaseDriver = typeof store.getCurrentUser === 'function';

  function getSaoPauloIsoDate(date = new Date()) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(date);
      const year = parts.find((p) => p.type === 'year')?.value;
      const month = parts.find((p) => p.type === 'month')?.value;
      const day = parts.find((p) => p.type === 'day')?.value;
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch {
      // Fallback below
    }
    return date.toISOString().slice(0, 10);
  }

  function formatPhoneMask(raw) {
    const digits = String(raw || '').replace(/\D/g, '').slice(0, 11);
    if (digits.length === 0) return '';
    if (digits.length <= 2) return `(${digits}`;
    if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    if (digits.length <= 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }

  function normalizeTextForSearch(value) {
    return String(value ?? '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  function parsePaymentInputReais(raw) {
    const str = String(raw ?? '').trim().replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(str)) return null;
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Number(num.toFixed(2));
  }

  function computeCheckoutSummary(totalReais, payments) {
    const totalCents = Math.max(0, Math.round(Number(totalReais || 0) * 100));
    let digitalCents = 0;
    let cashCents = 0;
    for (const p of payments || []) {
      const cents = Math.round(Number(p.amountPaid || 0) * 100);
      if (p.method === 'dinheiro') cashCents += cents;
      else digitalCents += cents;
    }
    const totalPaidCents = digitalCents + cashCents;
    const digitalExcessCents = Math.max(0, digitalCents - totalCents);
    const remainingCents = Math.max(0, totalCents - totalPaidCents);
    const changeCents = digitalExcessCents > 0 ? 0 : Math.max(0, totalPaidCents - totalCents);
    const hasCash = cashCents > 0;
    const canConfirm =
      totalCents > 0 &&
      (payments || []).length > 0 &&
      remainingCents === 0 &&
      digitalExcessCents === 0;
    return {
      totalCents,
      digitalCents,
      cashCents,
      totalPaidCents,
      digitalExcessCents,
      remainingCents,
      changeCents,
      hasCash,
      canConfirm
    };
  }

  function summarizeSalesByMethod(sales) {
    const byMethod = { pix: 0, dinheiro: 0, cartao: 0 };
    let totalSold = 0;
    for (const s of sales || []) {
      totalSold += Number(s.total || 0);
      if (Array.isArray(s.payments) && s.payments.length > 0) {
        for (const p of s.payments) {
          if (byMethod[p.method] !== undefined) {
            const applied = p.amountApplied ?? p.amount_applied ?? p.amountPaid ?? p.amount_paid ?? 0;
            byMethod[p.method] += Number(applied || 0);
          }
        }
      } else if (byMethod[s.paymentMethod] !== undefined) {
        byMethod[s.paymentMethod] += Number(s.total || 0);
      }
    }
    return { totalSold, byMethod };
  }

  function formatSalePaymentSummary(sale) {
    if (Array.isArray(sale?.payments) && sale.payments.length > 1) {
      const grouped = {};
      for (const p of sale.payments) {
        const applied = Number(p.amountApplied ?? p.amount_applied ?? p.amountPaid ?? p.amount_paid ?? 0);
        if (applied <= 0) continue;
        grouped[p.method] = (grouped[p.method] || 0) + applied;
      }
      const parts = Object.entries(grouped).map(
        ([method, amount]) => `${PAYMENT_METHOD_LABELS[method] || method} R$ ${formatMoney(amount)}`
      );
      return parts.length > 0 ? `Misto (${parts.join(' + ')})` : 'Misto';
    }
    return PAYMENT_METHOD_LABELS[sale?.paymentMethod] || sale?.paymentMethod || '';
  }

  function getSaleAccountLabel(sale) {
    if (sale?.customerId || sale?.customerName) {
      return `Balcão: ${sale.customerName || sale.tableName || 'Cliente'}`;
    }
    return sale?.tableName || 'Mesa';
  }

  function loadReadyAlertsPreference() {
    try {
      if (typeof localStorage === 'undefined') return false;
      return localStorage.getItem(READY_ALERTS_KEY) === '1';
    } catch {
      return false;
    }
  }

  function saveReadyAlertsPreference(enabled) {
    appState.readyAlertsEnabled = Boolean(enabled);
    try {
      if (typeof localStorage === 'undefined') return;
      if (enabled) {
        localStorage.setItem(READY_ALERTS_KEY, '1');
      } else {
        localStorage.removeItem(READY_ALERTS_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }

  function loadKitchenAlertsPreference() {
    try {
      if (typeof localStorage === 'undefined') return false;
      return localStorage.getItem(KITCHEN_ALERTS_KEY) === '1';
    } catch {
      return false;
    }
  }

  function saveKitchenAlertsPreference(enabled) {
    appState.kitchenAlertsEnabled = Boolean(enabled);
    appState.kitchenSound = Boolean(enabled);
    try {
      if (typeof localStorage === 'undefined') return;
      if (enabled) {
        localStorage.setItem(KITCHEN_ALERTS_KEY, '1');
      } else {
        localStorage.removeItem(KITCHEN_ALERTS_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }

  function playNewKitchenOrderTone() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const notes = [587.33, 783.99, 1046.5]; // D5 -> G5 -> C6 (distinct from ready 2-tone beep)
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const startAt = ctx.currentTime + idx * 0.11;
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, startAt);
        gain.gain.setValueAtTime(0.18, startAt);
        gain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startAt);
        osc.stop(startAt + 0.23);
      });
    } catch {
      // Ignore audio restrictions if browser blocked autoplay
    }
  }

  function getNotificationPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission || 'default';
  }

  const todayIso = getSaoPauloIsoDate();

  const appState = {
    user: loadSavedUser(),
    screen: 'tables', // tables | customers | table-detail | categories | items | summary | ready | kitchen | checkout | cashier | admin
    data: { tables: [], customers: [], products: [], orders: [], sales: [], users: [], shift: null },
    connectionStatus: isSupabaseDriver
      ? (typeof store.getConnectionStatus === 'function' ? store.getConnectionStatus() : 'reconnecting')
      : (navigator.onLine === false ? 'offline' : 'online'),
    selectedTableId: null,
    selectedCustomerId: null,
    checkoutReturnScreen: 'table-detail',
    selectedCategory: 'peixes',
    menuSearchQuery: '',
    customerSearchQuery: '',
    creatingCustomer: false,
    customerFormError: '',
    draftCart: {}, // { [productId]: qty }
    draftNote: '',
    orderIdempotencyKey: null,
    submittingOrder: false,
    orderError: '',
    kitchenTab: 'active', // active | ready
    kitchenSound: true,
    kitchenAlertsEnabled: loadKitchenAlertsPreference(),
    readyAlertsEnabled: loadReadyAlertsPreference(),
    advancingOrderIds: new Set(),
    knownOrderIds: new Set(),
    knownPendingKitchenOrderIds: new Set(),
    knownReadyOrderIds: new Set(),
    initializedOrders: false,
    paymentMethod: 'pix',
    draftPaymentAmount: '',
    checkoutPayments: [], // [{ id, method, amountPaid }]
    checkoutIdempotencyKey: null,
    submittingCheckout: false,
    checkoutError: '',
    closeShiftModalOpen: false,
    closeShiftTargetId: null,
    closeShiftIdempotencyKey: null,
    closingShift: false,
    closeShiftError: '',
    confirmModal: null,
    cancelDishModal: null,
    adminTab: 'products', // products | tables | users | reports | cancellations
    adminCategoryFilter: 'all',
    editingProductId: null,
    reportFilters: {
      startDate: todayIso,
      endDate: todayIso,
      category: '',
      productId: '',
      paymentMethod: ''
    },
    reportData: null,
    reportLoading: false,
    reportError: '',
    reportIsDemoLocal: false,
    cancellationsFilters: {
      startDate: todayIso,
      endDate: todayIso,
      classification: 'all',
      productId: ''
    },
    cancellationsData: null,
    cancellationsLoading: false,
    cancellationsError: '',
    cancellationsIsDemoLocal: false,
    loginDraft: '',
    loginError: ''
  };

  let unsubscribeSync = null;
  let toastTimer = null;
  let kitchenClockTimer = null;

  function getElapsedMinutes(iso) {
    if (!iso) return 0;
    const ts = new Date(iso).getTime();
    if (Number.isNaN(ts)) return 0;
    return Math.max(0, Math.floor((Date.now() - ts) / 60000));
  }

  function formatElapsed(minutes) {
    if (minutes < 1) return 'agora';
    if (minutes < 60) return `há ${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const rem = minutes % 60;
    return rem > 0 ? `há ${hours}h ${rem}m` : `há ${hours}h`;
  }

  function generateIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function isConnectionReady() {
    return navigator.onLine !== false && appState.connectionStatus === 'online';
  }

  function setConnectionStatus(nextStatus, options = {}) {
    const normalized = nextStatus || (navigator.onLine === false ? 'offline' : 'online');
    if (appState.connectionStatus === normalized) return;
    appState.connectionStatus = normalized;
    if (!options.silent && appState.user) {
      render();
    }
  }

  function getActiveAccountKey() {
    if (appState.selectedCustomerId) return `customer:${appState.selectedCustomerId}`;
    if (appState.selectedTableId) return `table:${appState.selectedTableId}`;
    return null;
  }

  function persistDraft() {
    try {
      const accountKey = getActiveAccountKey();
      const hasItems = Object.keys(appState.draftCart).length > 0;
      if (!accountKey || (!hasItems && !appState.draftNote)) {
        sessionStorage.removeItem(DRAFT_STORAGE_KEY);
        return;
      }
      sessionStorage.setItem(
        DRAFT_STORAGE_KEY,
        JSON.stringify({
          accountKey,
          tableId: appState.selectedTableId,
          customerId: appState.selectedCustomerId,
          cart: appState.draftCart,
          note: appState.draftNote,
          idempotencyKey: appState.orderIdempotencyKey
        })
      );
    } catch {
      // Ignore storage quota/privacy mode failures
    }
  }

  function restoreDraftForAccount(accountKey) {
    try {
      const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw || !accountKey) return false;
      const saved = JSON.parse(raw);
      const savedKey = saved?.accountKey || (saved?.tableId ? `table:${saved.tableId}` : null);
      if (!saved || savedKey !== accountKey || typeof saved.cart !== 'object') return false;
      appState.draftCart = { ...saved.cart };
      appState.draftNote = String(saved.note || '');
      appState.orderIdempotencyKey = typeof saved.idempotencyKey === 'string' ? saved.idempotencyKey : null;
      appState.orderError = '';
      return true;
    } catch {
      return false;
    }
  }

  function persistCheckoutState() {
    try {
      const accountKey = getActiveAccountKey();
      if (!accountKey || (!appState.checkoutIdempotencyKey && appState.checkoutPayments.length === 0)) {
        sessionStorage.removeItem(CHECKOUT_STORAGE_KEY);
        return;
      }
      sessionStorage.setItem(
        CHECKOUT_STORAGE_KEY,
        JSON.stringify({
          accountKey,
          payments: appState.checkoutPayments,
          idempotencyKey: appState.checkoutIdempotencyKey
        })
      );
    } catch {
      // Ignore storage failures
    }
  }

  function restoreCheckoutState(accountKey) {
    try {
      const raw = sessionStorage.getItem(CHECKOUT_STORAGE_KEY);
      if (!raw || !accountKey) return false;
      const saved = JSON.parse(raw);
      if (!saved || saved.accountKey !== accountKey) return false;
      appState.checkoutPayments = Array.isArray(saved.payments) ? saved.payments : [];
      appState.checkoutIdempotencyKey = typeof saved.idempotencyKey === 'string' ? saved.idempotencyKey : null;
      return true;
    } catch {
      return false;
    }
  }

  function clearCheckoutState() {
    appState.paymentMethod = 'pix';
    appState.draftPaymentAmount = '';
    appState.checkoutPayments = [];
    appState.checkoutIdempotencyKey = null;
    appState.submittingCheckout = false;
    appState.checkoutError = '';
    try {
      sessionStorage.removeItem(CHECKOUT_STORAGE_KEY);
    } catch {
      // Ignore storage failures
    }
  }

  function loadSavedUser() {
    if (isSupabaseDriver) return null;
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !VALID_ROLES.includes(parsed.role)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function saveUser(user) {
    appState.user = user;
    if (isSupabaseDriver) return;
    if (user) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  }

  function getUserRole() {
    const role = appState.user?.role;
    return VALID_ROLES.includes(role) ? role : null;
  }

  function getDefaultScreenForRole(role) {
    return role === 'cozinha' ? 'kitchen' : 'tables';
  }

  function canAccessScreen(screen, role = getUserRole()) {
    return Boolean(role && (ROLE_SCREENS[role] || []).includes(screen));
  }

  function canCreateOrder(role = getUserRole()) {
    return ['atendente', 'caixa', 'admin'].includes(role);
  }

  function canCloseTable(role = getUserRole()) {
    return ['caixa', 'admin'].includes(role);
  }

  function canUpdateKitchenStatus(role = getUserRole()) {
    return ['cozinha', 'admin'].includes(role);
  }

  function canDeliverOrder(role = getUserRole()) {
    return ['atendente', 'caixa', 'admin'].includes(role);
  }

  function canReceiveReadyAlerts(role = getUserRole()) {
    return ['atendente', 'caixa'].includes(role);
  }

  function isReadyAlertsActive() {
    const perm = getNotificationPermission();
    if (perm === 'granted') return appState.readyAlertsEnabled !== false;
    return Boolean(appState.readyAlertsEnabled);
  }

  function getCategoryMeta(categoryId) {
    return CATEGORIES.find((c) => c.id === categoryId) || { id: categoryId || '', label: categoryId || '', icon: '🍽️' };
  }

  function isKitchenItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.goes_to_kitchen === 'boolean') return item.goes_to_kitchen;
    if (typeof item.goesToKitchen === 'boolean') return item.goesToKitchen;
    if (item.productId) {
      const product = (appState.data.products || []).find((p) => p.id === item.productId);
      if (product && typeof product.goes_to_kitchen === 'boolean') return product.goes_to_kitchen;
    }
    if (typeof item.category === 'string' && item.category.trim() !== '') {
      return item.category.trim().toLowerCase() === 'pratos';
    }
    return true;
  }

  function getKitchenItems(order) {
    return (order?.items || []).filter(isKitchenItem);
  }

  function orderHasKitchenItems(order) {
    if (!order || order.kitchenStatus === 'not_required') return false;
    if (typeof order.hasKitchenItems === 'boolean') return order.hasKitchenItems;
    if (typeof order.has_kitchen_items === 'boolean') return order.has_kitchen_items;
    return getKitchenItems(order).length > 0;
  }

  function getReadyKitchenOrders(orders = appState.data.orders) {
    return (orders || [])
      .filter(
        (o) =>
          o.kitchenStatus === 'ready' &&
          o.billStatus !== 'closed' &&
          o.billStatus !== 'canceled' &&
          orderHasKitchenItems(o)
      )
      .sort((a, b) => {
        const ta = new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
        const tb = new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
        return ta - tb;
      });
  }

  function getOrderAccountLabel(order) {
    if (order?.customerName) return `Balcão: ${order.customerName}`;
    return order?.tableName || 'Pedido';
  }

  async function showNativeReadyNotification(order) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const accountLabel = getOrderAccountLabel(order);
    const kitchenItems = getKitchenItems(order);
    const itemsSummary = kitchenItems.map((i) => `${i.qty}x ${i.name}`).join(', ');
    const title = `Pedido pronto • ${accountLabel}`;
    const options = {
      body: itemsSummary || 'Prato pronto para retirada na cozinha.',
      icon: '/icons/icon.svg',
      badge: '/icons/icon.svg',
      tag: `pdv-ready-${order.id}`,
      vibrate: [200, 100, 200],
      data: { screen: 'ready', orderId: order.id }
    };
    try {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.getRegistration === 'function') {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, options);
          return;
        }
      }
    } catch {
      // Fallback para Notification direta
    }
    try {
      const notif = new Notification(title, options);
      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus failures
        }
        if (canDeliverOrder()) {
          appState.screen = 'ready';
          render();
        }
      };
    } catch {
      // Ignore notification construction errors on restricted environments
    }
  }

  function isKitchenAlertsActive() {
    const perm = getNotificationPermission();
    if (perm === 'granted' && appState.kitchenSound) return appState.kitchenAlertsEnabled !== false;
    return Boolean(appState.kitchenAlertsEnabled);
  }

  function canRemoveOrderItem(role = getUserRole()) {
    return ['atendente', 'caixa', 'admin'].includes(role);
  }

  function canCancelDishItem(role = getUserRole()) {
    return VALID_ROLES.includes(role);
  }

  function getCancelDishClassification(stage, forceWaste = false) {
    if (forceWaste || ['preparing', 'ready', 'delivered'].includes(stage)) {
      return 'desperdicio';
    }
    return 'cancelamento';
  }

  function countUnicodeChars(value) {
    return [...String(value || '').trim()].length;
  }

  function showCancelDishModal({ order, item, forceWaste = false }) {
    if (!order || !item) return;
    const maxQty = Math.max(1, Math.floor(Number(item.qty || 1)));
    const originStage = order.kitchenStatus || 'pending';
    appState.cancelDishModal = {
      orderId: order.id,
      productId: item.productId,
      productName: item.name || 'Prato',
      accountLabel: getOrderAccountLabel(order),
      unitPrice: Number(item.price || 0),
      originStage,
      maxQty,
      quantity: 1,
      forceWaste: Boolean(forceWaste),
      reason: '',
      idempotencyKey: null,
      busy: false,
      error: ''
    };
    render();
  }

  function closeCancelDishModal() {
    if (appState.cancelDishModal?.busy) return;
    appState.cancelDishModal = null;
    render();
  }

  function renderCancelDishModal() {
    const modal = appState.cancelDishModal;
    if (!modal) return '';
    const online = isConnectionReady();
    const busy = Boolean(modal.busy);
    const classification = getCancelDishClassification(modal.originStage, modal.forceWaste);
    const isWaste = classification === 'desperdicio';
    const stageLabel = CANCEL_STAGE_LABELS[modal.originStage] || KITCHEN_LABELS[modal.originStage] || modal.originStage;
    const trimmedLen = countUnicodeChars(modal.reason);
    const reasonValid = trimmedLen >= 3;
    const confirmDisabled = busy || !online || !reasonValid;
    const showPriceInfo = getUserRole() !== 'cozinha' && Number(modal.unitPrice) > 0;
    const discountedTotal = Number(modal.unitPrice || 0) * Number(modal.quantity || 1);

    return `
      <div class="modal-backdrop" data-action="cancel-dish-backdrop">
        <div class="modal-dialog cancel-dish-dialog" role="dialog" aria-modal="true" aria-labelledby="cancel-dish-modal-title">
          <div class="cancel-dish-header">
            <h2 id="cancel-dish-modal-title" class="modal-title" style="margin:0;">Cancelar prato</h2>
            <span class="cancel-classification-badge ${isWaste ? 'waste' : 'cancel'}">
              ${isWaste ? 'Desperdício' : 'Cancelamento'}
            </span>
          </div>

          <div class="cancel-dish-summary">
            <div class="row-between">
              <strong>${escapeHtml(modal.productName)}</strong>
              <span class="cancel-stage-pill">${escapeHtml(stageLabel)}</span>
            </div>
            <div class="cancel-dish-meta">
              <span>${escapeHtml(modal.accountLabel)}</span>
              ${
                showPriceInfo
                  ? `<span>Desconto na comanda: <strong>R$ ${escapeHtml(formatMoney(discountedTotal))}</strong></span>`
                  : ''
              }
            </div>
            <div class="cancel-dish-impact ${isWaste ? 'waste' : 'cancel'}">
              ${
                isWaste
                  ? 'Registrado como Desperdício (prato já iniciado/pronto, sem reposição de estoque).'
                  : 'Registrado como Cancelamento (antes do preparo; estoque controlado será reposto).'
              }
            </div>
          </div>

          <div class="cancel-qty-row">
            <span class="cancel-qty-label">Quantidade a cancelar (máx. ${escapeHtml(modal.maxQty)}):</span>
            <div class="cancel-qty-stepper">
              <button
                type="button"
                class="qty-btn"
                aria-label="Diminuir quantidade a cancelar"
                data-cancel-qty-delta="-1"
                ${busy || modal.quantity <= 1 ? 'disabled' : ''}
              >−</button>
              <span class="qty-badge" id="cancel-dish-qty-val">${escapeHtml(modal.quantity)}</span>
              <button
                type="button"
                class="qty-btn"
                aria-label="Aumentar quantidade a cancelar"
                data-cancel-qty-delta="1"
                ${busy || modal.quantity >= modal.maxQty ? 'disabled' : ''}
              >+</button>
            </div>
          </div>

          <div class="cancel-quick-section">
            <span class="payment-amount-label">Motivos rápidos:</span>
            <div class="quick-reason-chips">
              ${CANCEL_DISH_QUICK_REASONS.map(
                (chip) => `
                <button
                  type="button"
                  class="quick-reason-chip ${modal.reason.trim() === chip ? 'active' : ''}"
                  data-cancel-chip="${escapeHtml(chip)}"
                  ${busy ? 'disabled' : ''}
                >${escapeHtml(chip)}</button>
              `
              ).join('')}
            </div>
          </div>

          <div class="cancel-reason-field">
            <label for="cancel-dish-reason" class="payment-amount-label">Justificativa obrigatória:</label>
            <textarea
              id="cancel-dish-reason"
              class="cancel-reason-textarea"
              rows="2"
              maxlength="240"
              placeholder="Toque em um motivo acima ou descreva o que aconteceu (mín. 3 caracteres)..."
              ${busy ? 'disabled' : ''}
            >${escapeHtml(modal.reason)}</textarea>
            <div id="cancel-dish-reason-hint" class="cancel-reason-hint ${reasonValid ? 'valid' : ''}">
              ${
                reasonValid
                  ? 'Justificativa pronta para confirmar.'
                  : `Informe pelo menos 3 caracteres (${escapeHtml(trimmedLen)}/3).`
              }
            </div>
          </div>

          ${
            !online
              ? `
              <div class="offline-banner" role="alert">
                <strong>Conexão instável — Reconectando...</strong>
                <span>Aguarde o sinal voltar para confirmar o cancelamento.</span>
              </div>
            `
              : ''
          }
          ${
            modal.error
              ? `
              <div class="retry-banner" role="alert">
                <div class="retry-banner-text">${escapeHtml(modal.error)}</div>
              </div>
            `
              : ''
          }

          <div class="cancel-dish-actions">
            <button
              type="button"
              class="btn-secondary"
              data-action="cancel-dish-back"
              ${busy ? 'disabled' : ''}
            >Voltar</button>
            <button
              type="button"
              id="cancel-dish-confirm-btn"
              class="btn-primary btn-danger-solid btn-with-spinner"
              data-action="cancel-dish-confirm"
              ${confirmDisabled ? 'disabled' : ''}
            >
              ${busy ? '<span class="btn-spinner" aria-hidden="true"></span><span>Cancelando...</span>' : 'Confirmar Cancelamento'}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function showConfirmModal({
    title,
    message,
    details = '',
    confirmLabel = 'Sim',
    cancelLabel = 'Não',
    danger = false,
    showReasonInput = false,
    reasonPlaceholder = 'Motivo do cancelamento (opcional)',
    onConfirm
  }) {
    appState.confirmModal = {
      title: String(title || 'Confirmar ação'),
      message: String(message || ''),
      details: String(details || ''),
      confirmLabel: String(confirmLabel || 'Sim'),
      cancelLabel: String(cancelLabel || 'Não'),
      danger: Boolean(danger),
      showReasonInput: Boolean(showReasonInput),
      reasonPlaceholder: String(reasonPlaceholder || ''),
      reasonValue: '',
      busy: false,
      error: '',
      onConfirm: typeof onConfirm === 'function' ? onConfirm : null
    };
    render();
  }

  function closeConfirmModal() {
    if (appState.confirmModal?.busy) return;
    appState.confirmModal = null;
    render();
  }

  function renderConfirmModal() {
    const modal = appState.confirmModal;
    if (!modal) return '';
    const online = isConnectionReady();
    const busy = Boolean(modal.busy);
    const confirmClass = modal.danger ? 'btn-primary btn-danger-solid btn-with-spinner' : 'btn-primary btn-with-spinner';

    return `
      <div class="modal-backdrop" data-action="confirm-modal-backdrop">
        <div class="modal-dialog confirm-modal-dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title">
          <h2 id="confirm-modal-title" class="modal-title">${escapeHtml(modal.title)}</h2>
          <p class="confirm-modal-message">${escapeHtml(modal.message)}</p>
          ${modal.details ? `<div class="confirm-modal-details">${escapeHtml(modal.details)}</div>` : ''}
          ${
            modal.showReasonInput
              ? `
              <div class="confirm-modal-reason-wrap">
                <label for="confirm-modal-reason" class="payment-amount-label">Motivo (opcional):</label>
                <input
                  id="confirm-modal-reason"
                  class="input-control"
                  type="text"
                  maxlength="140"
                  placeholder="${escapeHtml(modal.reasonPlaceholder)}"
                  value="${escapeHtml(modal.reasonValue)}"
                  ${busy ? 'disabled' : ''}
                />
              </div>
            `
              : ''
          }
          ${
            !online
              ? `
              <div class="offline-banner" role="alert">
                <strong>Conexão instável — Reconectando...</strong>
                <span>Aguarde o sinal voltar para confirmar.</span>
              </div>
            `
              : ''
          }
          ${
            modal.error
              ? `
              <div class="retry-banner" role="alert">
                <div class="retry-banner-text">${escapeHtml(modal.error)}</div>
              </div>
            `
              : ''
          }
          <div class="confirm-modal-actions">
            <button type="button" class="btn-secondary" data-action="confirm-modal-cancel" ${busy ? 'disabled' : ''}>
              ${escapeHtml(modal.cancelLabel)}
            </button>
            <button type="button" class="${confirmClass}" data-action="confirm-modal-accept" ${busy || !online ? 'disabled' : ''}>
              ${busy ? '<span class="btn-spinner" aria-hidden="true"></span><span>Enviando...</span>' : escapeHtml(modal.confirmLabel)}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  async function showNativeKitchenNewOrderNotification(order) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const accountLabel = getOrderAccountLabel(order);
    const kitchenItems = getKitchenItems(order);
    const itemsSummary = kitchenItems.map((i) => `${i.qty}x ${i.name}`).join(', ');
    const title = `Novo pedido na cozinha • ${accountLabel}`;
    const options = {
      body: itemsSummary || 'Novo prato na fila de preparo.',
      icon: '/icons/icon.svg',
      badge: '/icons/icon.svg',
      tag: `pdv-kitchen-new-${order.id}`,
      vibrate: [250, 100, 250, 100, 350],
      data: { screen: 'kitchen', orderId: order.id }
    };
    try {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.getRegistration === 'function') {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, options);
          return;
        }
      }
    } catch {
      // Fallback para Notification direta
    }
    try {
      const notif = new Notification(title, options);
      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus failures
        }
        if (canUpdateKitchenStatus()) {
          appState.screen = 'kitchen';
          appState.kitchenTab = 'active';
          render();
        }
      };
    } catch {
      // Ignore notification errors on restricted environments
    }
  }

  function notifyNewKitchenOrders(newlyArrivedOrders) {
    if (!newlyArrivedOrders.length || !canUpdateKitchenStatus()) return;
    if (appState.screen !== 'kitchen' && getUserRole() !== 'cozinha') return;
    const labels = newlyArrivedOrders.map((o) => getOrderAccountLabel(o));
    const toastText =
      labels.length === 1
        ? `Novo pedido na cozinha: ${labels[0]}!`
        : `${labels.length} novos pedidos na cozinha!`;
    showToast(toastText);
    if (!isKitchenAlertsActive() && !appState.kitchenSound) return;
    playNewKitchenOrderTone();
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate([250, 100, 250, 100, 350]);
      }
    } catch {
      // Ignore vibration failures
    }
    if (isKitchenAlertsActive()) {
      for (const order of newlyArrivedOrders) {
        showNativeKitchenNewOrderNotification(order);
      }
    }
  }

  function notifyReadyOrders(newlyReadyOrders) {
    if (!newlyReadyOrders.length || !canReceiveReadyAlerts()) return;
    const labels = newlyReadyOrders.map((o) => getOrderAccountLabel(o));
    const toastText =
      labels.length === 1
        ? `Prato pronto: ${labels[0]}!`
        : `${labels.length} pedidos prontos para retirada!`;
    showToast(toastText);
    if (!isReadyAlertsActive()) return;
    playKitchenBeep();
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate([200, 100, 200]);
      }
    } catch {
      // Ignore vibration failures
    }
    for (const order of newlyReadyOrders) {
      showNativeReadyNotification(order);
    }
  }

  function canAccessCashier(role = getUserRole()) {
    return ['caixa', 'admin'].includes(role);
  }

  function canAccessAdmin(role = getUserRole()) {
    return role === 'admin';
  }

  function canCloseShift(role = getUserRole()) {
    return role === 'admin';
  }

  function formatUserBadge(user) {
    if (!user) return '';
    const roleLabel = ROLE_LABELS[user.role] || user.role || '';
    const name = String(user.name || '').trim();
    if (!name) return roleLabel;
    if (!roleLabel || name.toLowerCase() === roleLabel.toLowerCase()) return name;
    return `${name} • ${roleLabel}`;
  }

  function resetSession() {
    if (unsubscribeSync) {
      unsubscribeSync();
      unsubscribeSync = null;
    }
    saveUser(null);
    clearDraft();
    clearCheckoutState();
    appState.closeShiftModalOpen = false;
    appState.closeShiftTargetId = null;
    appState.closeShiftIdempotencyKey = null;
    appState.closingShift = false;
    appState.closeShiftError = '';
    appState.confirmModal = null;
    appState.cancelDishModal = null;
    appState.selectedTableId = null;
    appState.selectedCustomerId = null;
    appState.checkoutReturnScreen = 'table-detail';
    appState.editingProductId = null;
    appState.menuSearchQuery = '';
    appState.customerSearchQuery = '';
    appState.creatingCustomer = false;
    appState.customerFormError = '';
    appState.reportData = null;
    appState.reportLoading = false;
    appState.reportError = '';
    appState.reportIsDemoLocal = false;
    appState.cancellationsData = null;
    appState.cancellationsLoading = false;
    appState.cancellationsError = '';
    appState.cancellationsIsDemoLocal = false;
    appState.advancingOrderIds = new Set();
    appState.data = { tables: [], customers: [], products: [], orders: [], sales: [], users: [], shift: null };
    appState.knownOrderIds = new Set();
    appState.knownPendingKitchenOrderIds = new Set();
    appState.knownReadyOrderIds = new Set();
    appState.initializedOrders = false;
  }

  function enforceScreenAccess() {
    if (!appState.user) return;
    const role = getUserRole();
    if (!role) {
      resetSession();
      return;
    }
    if (!canAccessScreen(appState.screen, role)) {
      appState.screen = getDefaultScreenForRole(role);
    }
  }

  function showToast(message) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function getTableById(tableId) {
    return (appState.data.tables || []).find((t) => t.id === tableId) || null;
  }

  function getCustomerById(customerId) {
    const found = (appState.data.customers || []).find((c) => c.id === customerId);
    if (found) return found;
    const openOrder = (appState.data.orders || []).find((o) => o.customerId === customerId && o.billStatus === 'open');
    if (openOrder) {
      return {
        id: customerId,
        name: openOrder.customerName || openOrder.tableName || 'Cliente',
        phone: null,
        active: false
      };
    }
    return null;
  }

  function getOpenOrdersForTable(tableId) {
    return (appState.data.orders || []).filter((o) => o.tableId === tableId && o.billStatus === 'open');
  }

  function getOpenOrdersForCustomer(customerId) {
    return (appState.data.orders || []).filter((o) => o.customerId === customerId && o.billStatus === 'open');
  }

  function getTableOpenTotal(tableId) {
    return getOpenOrdersForTable(tableId).reduce((sum, o) => sum + Number(o.total || 0), 0);
  }

  function getCustomerOpenTotal(customerId) {
    return getOpenOrdersForCustomer(customerId).reduce((sum, o) => sum + Number(o.total || 0), 0);
  }

  function getActiveAccount() {
    if (appState.selectedCustomerId) {
      const customer = getCustomerById(appState.selectedCustomerId);
      if (!customer) return null;
      const openOrders = getOpenOrdersForCustomer(customer.id);
      return {
        type: 'customer',
        id: customer.id,
        name: customer.name,
        label: `Balcão: ${customer.name}`,
        phone: customer.phone || '',
        active: customer.active !== false,
        isOpen: openOrders.length > 0,
        openOrders,
        total: openOrders.reduce((sum, o) => sum + Number(o.total || 0), 0)
      };
    }
    if (appState.selectedTableId) {
      const table = getTableById(appState.selectedTableId);
      if (!table) return null;
      const openOrders = getOpenOrdersForTable(table.id);
      return {
        type: 'table',
        id: table.id,
        name: table.name,
        label: table.name,
        phone: '',
        active: true,
        isOpen: table.status === 'occupied' || openOrders.length > 0,
        openOrders,
        total: openOrders.reduce((sum, o) => sum + Number(o.total || 0), 0)
      };
    }
    return null;
  }

  function getOpenCustomerAccounts() {
    const byId = new Map();
    for (const order of appState.data.orders || []) {
      if (!order.customerId || order.billStatus !== 'open') continue;
      if (!byId.has(order.customerId)) {
        const customer = (appState.data.customers || []).find((c) => c.id === order.customerId);
        byId.set(order.customerId, {
          id: order.customerId,
          name: customer?.name || order.customerName || order.tableName || 'Cliente',
          phone: customer?.phone || null,
          active: customer ? customer.active !== false : false,
          total: 0,
          orderCount: 0
        });
      }
      const entry = byId.get(order.customerId);
      entry.total += Number(order.total || 0);
      entry.orderCount += 1;
    }
    return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  function getAllCustomersWithStatus() {
    const openMap = new Map(getOpenCustomerAccounts().map((c) => [c.id, c]));
    const seen = new Set();
    const list = [];
    for (const c of appState.data.customers || []) {
      seen.add(c.id);
      const openInfo = openMap.get(c.id);
      const active = c.active !== false;
      if (!active && !openInfo) continue;
      list.push({
        id: c.id,
        name: c.name,
        phone: c.phone || '',
        active,
        isOpen: Boolean(openInfo),
        openTotal: openInfo ? openInfo.total : 0,
        orderCount: openInfo ? openInfo.orderCount : 0
      });
    }
    for (const [id, openInfo] of openMap.entries()) {
      if (seen.has(id)) continue;
      list.push({
        id,
        name: openInfo.name,
        phone: openInfo.phone || '',
        active: false,
        isOpen: true,
        openTotal: openInfo.total,
        orderCount: openInfo.orderCount
      });
    }
    return list.sort((a, b) => {
      if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
      return a.name.localeCompare(b.name, 'pt-BR');
    });
  }

  function syncDraftPaymentAmountForAccount(account) {
    if (!account) {
      appState.draftPaymentAmount = '';
      return;
    }
    const summary = computeCheckoutSummary(account.total, appState.checkoutPayments);
    appState.draftPaymentAmount = summary.remainingCents > 0 ? (summary.remainingCents / 100).toFixed(2) : '';
  }

  function getDraftItems() {
    const items = [];
    for (const [productId, qty] of Object.entries(appState.draftCart)) {
      if (qty <= 0) continue;
      const product = appState.data.products.find((p) => p.id === productId);
      if (product) {
        items.push({ product, qty });
      }
    }
    return items;
  }

  function getDraftTotals() {
    const items = getDraftItems();
    const count = items.reduce((sum, i) => sum + i.qty, 0);
    const total = items.reduce((sum, i) => sum + i.product.price * i.qty, 0);
    return { items, count, total };
  }

  function adjustDraftQty(productId, delta) {
    if (appState.submittingOrder) return;
    const product = appState.data.products.find((p) => p.id === productId);
    if (!product) return;
    const current = appState.draftCart[productId] || 0;
    const next = Math.max(0, current + delta);
    if (delta > 0) {
      if (!product.available) {
        showToast(`${product.name} está esgotado.`);
        return;
      }
      if (typeof product.stock === 'number' && next > product.stock) {
        showToast(`Máximo disponível: ${product.stock}.`);
        return;
      }
    }
    if (next === 0) {
      delete appState.draftCart[productId];
    } else {
      appState.draftCart[productId] = next;
    }
    appState.orderIdempotencyKey = null;
    appState.orderError = '';
    persistDraft();
    render();
  }

  function clearDraft() {
    appState.draftCart = {};
    appState.draftNote = '';
    appState.menuSearchQuery = '';
    appState.orderIdempotencyKey = null;
    appState.submittingOrder = false;
    appState.orderError = '';
    try {
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // Ignore storage failures
    }
  }

  function applyServerState(nextData, reason = 'refresh') {
    if (nextData && Object.hasOwn(nextData, 'user')) {
      if (!nextData.user || !VALID_ROLES.includes(nextData.user.role)) {
        resetSession();
        render();
        return;
      }
      saveUser(nextData.user);
    }

    const normalized = {
      tables: [],
      customers: [],
      products: [],
      orders: [],
      sales: [],
      users: [],
      shift: null,
      ...(nextData || {})
    };

    const prevPendingKitchen = appState.knownPendingKitchenOrderIds;
    const prevReady = appState.knownReadyOrderIds;
    const wasInitialized = appState.initializedOrders;

    appState.data = normalized;

    const pendingKitchenOrders = (normalized.orders || []).filter(
      (o) => orderHasKitchenItems(o) && o.kitchenStatus === 'pending' && o.billStatus !== 'closed' && o.billStatus !== 'canceled'
    );
    const readyKitchenOrders = getReadyKitchenOrders(normalized.orders);

    const newlyArrivedKitchenOrders = wasInitialized
      ? pendingKitchenOrders.filter((o) => !prevPendingKitchen.has(o.id))
      : [];

    const newlyReadyOrders = wasInitialized
      ? readyKitchenOrders.filter((o) => !prevReady.has(o.id))
      : [];

    appState.knownOrderIds = new Set((normalized.orders || []).map((o) => o.id));
    appState.knownPendingKitchenOrderIds = new Set(pendingKitchenOrders.map((o) => o.id));
    appState.knownReadyOrderIds = new Set(readyKitchenOrders.map((o) => o.id));
    appState.initializedOrders = true;
    enforceScreenAccess();
    render();

    if (newlyArrivedKitchenOrders.length > 0) {
      notifyNewKitchenOrders(newlyArrivedKitchenOrders);
    }

    if (newlyReadyOrders.length > 0 && (reason === 'order_ready' || !isSupabaseDriver || reason === 'refresh')) {
      notifyReadyOrders(newlyReadyOrders);
    }
  }

  async function refreshState() {
    try {
      const state = await store.fetchState();
      if (!isSupabaseDriver && navigator.onLine !== false) {
        setConnectionStatus('online', { silent: true });
      }
      applyServerState(state);
    } catch (err) {
      if (!isSupabaseDriver) {
        setConnectionStatus(navigator.onLine === false ? 'offline' : 'reconnecting');
      }
      showToast(err.message || 'Erro ao carregar dados.');
    }
  }

  function startSync() {
    if (unsubscribeSync) unsubscribeSync();
    if (isSupabaseDriver) {
      const currentStatus = typeof store.getConnectionStatus === 'function' ? store.getConnectionStatus() : 'reconnecting';
      setConnectionStatus(currentStatus, { silent: true });
      unsubscribeSync = store.subscribe(
        (nextState, reason) => applyServerState(nextState, reason),
        (nextStatus) => setConnectionStatus(nextStatus)
      );
      return;
    }
    setConnectionStatus(navigator.onLine === false ? 'offline' : 'online', { silent: true });
    unsubscribeSync = store.subscribe((nextState) => {
      if (navigator.onLine !== false) {
        setConnectionStatus('online', { silent: true });
      }
      applyServerState(nextState);
    });
  }

  function renderConnectionBar() {
    const online = isConnectionReady();
    const label = online ? 'Online' : 'Reconectando...';
    const stateClass = online ? 'online' : 'reconnecting';
    const showAlertBtn = canReceiveReadyAlerts();
    let alertBtnHtml = '';
    if (showAlertBtn) {
      const perm = getNotificationPermission();
      const active = isReadyAlertsActive();
      const btnClass = perm === 'denied' && !active ? 'denied' : active ? 'active' : '';
      const btnLabel =
        perm === 'denied' && !active
          ? '🔕 Alertas bloqueados'
          : active
          ? '🔔 Alertas ativos'
          : '🔔 Ativar alertas';
      alertBtnHtml = `
        <button type="button" class="alert-toggle-btn ${btnClass}" data-action="toggle-ready-alerts">
          ${escapeHtml(btnLabel)}
        </button>
      `;
    }
    return `
      <div class="conn-bar conn-${stateClass} ${showAlertBtn ? '' : 'conn-centered'}" data-connection-status="${escapeHtml(stateClass)}" role="status" aria-live="polite">
        <span class="conn-status">
          <span class="conn-dot" aria-hidden="true"></span>
          <span>${escapeHtml(label)}</span>
        </span>
        ${alertBtnHtml}
      </div>
    `;
  }

  function waveSvg(flipped) {
    const transform = flipped ? 'transform="scale(1,-1)"' : '';
    return `
      <div class="wave-banner">
        <svg viewBox="0 0 440 95" preserveAspectRatio="none" aria-hidden="true">
          <g ${transform} style="${flipped ? 'transform-origin: center;' : ''}">
            <path d="M0,0 L440,0 L440,34 C370,12 310,58 220,38 C135,20 72,64 0,44 Z" fill="#1E3A5F"/>
            <path d="M0,18 C75,45 140,8 225,30 C310,52 375,16 440,40" fill="none" stroke="#4A77B5" stroke-width="5"/>
            <path d="M0,34 C82,58 148,22 232,45 C318,68 380,32 440,56" fill="none" stroke="#2D568B" stroke-width="4"/>
            <path d="M0,50 C90,74 155,36 240,58 C324,80 385,48 440,68" fill="none" stroke="#4A77B5" stroke-width="3"/>
          </g>
        </svg>
      </div>
    `;
  }

  function renderLogin() {
    const loginLabel = isSupabaseDriver ? 'E-mail:' : 'Login:';
    const loginType = isSupabaseDriver ? 'email' : 'text';
    const loginPlaceholder = isSupabaseDriver ? 'seu@email.com' : 'Seu login';

    return `
      <div class="login-screen">
        ${waveSvg(false)}
        <div class="login-center">
          <form id="login-form" class="login-card">
            <div class="login-field">
              <label for="login-input">${escapeHtml(loginLabel)}</label>
              <input id="login-input" name="login" type="${escapeHtml(loginType)}" autocomplete="username" placeholder="${escapeHtml(loginPlaceholder)}" value="${escapeHtml(appState.loginDraft)}" required />
            </div>
            <div class="login-field">
              <label for="password-input">Senha:</label>
              <input id="password-input" name="password" type="password" autocomplete="current-password" placeholder="••••" required />
            </div>
            <div id="login-error" class="login-error" role="alert">${appState.loginError ? escapeHtml(appState.loginError) : ''}</div>
            <button type="submit" class="btn-primary">Entrar</button>
          </form>
          <span class="sync-badge">${escapeHtml(store.modeLabel)}</span>
        </div>
        ${waveSvg(true)}
      </div>
    `;
  }

  function renderTables() {
    const tables = [...(appState.data.tables || [])].sort((a, b) => (a.number || 0) - (b.number || 0));
    return `
      <div class="topbar">
        <span class="sync-badge">${escapeHtml(formatUserBadge(appState.user))}</span>
        <button type="button" class="btn-back" data-action="logout">Sair</button>
      </div>
      <div class="screen-body">
        <h1 class="page-title">Painel de comandas</h1>
        <div class="legend-row">
          <span class="legend-item"><span class="status-dot free"></span> Livre</span>
          <span class="legend-item"><span class="status-dot occupied"></span> Ocupado</span>
        </div>
        <div class="tables-grid">
          ${tables
            .map((t) => {
              const isOccupied = t.status === 'occupied';
              const openTotal = isOccupied ? getTableOpenTotal(t.id) : 0;
              return `
                <button type="button" class="table-btn" data-open-table="${escapeHtml(t.id)}">
                  <span class="table-btn-info">
                    <span class="table-btn-name">${escapeHtml(t.name)}</span>
                    ${isOccupied ? `<span class="table-btn-sub">R$ ${escapeHtml(formatMoney(openTotal))}</span>` : ''}
                  </span>
                  <span class="status-dot ${isOccupied ? 'occupied' : 'free'}"></span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  function renderCustomerListResults() {
    const query = normalizeTextForSearch(appState.customerSearchQuery);
    const customers = getAllCustomersWithStatus().filter((c) => {
      if (!query) return true;
      const nameMatch = normalizeTextForSearch(c.name).includes(query);
      const phoneDigits = String(c.phone || '').replace(/\D/g, '');
      const queryDigits = String(appState.customerSearchQuery || '').replace(/\D/g, '');
      const phoneMatch = queryDigits.length > 0 && phoneDigits.includes(queryDigits);
      return nameMatch || phoneMatch;
    });

    if (customers.length === 0) {
      if (appState.customerSearchQuery.trim()) {
        return `<p class="empty-state">Nenhum cliente encontrado para &ldquo;${escapeHtml(appState.customerSearchQuery.trim())}&rdquo;.</p>`;
      }
      return '<p class="empty-state">Nenhum cliente cadastrado no balcão ainda.</p>';
    }

    return `
      <div class="customers-list">
        ${customers
          .map((c) => {
            const statusText = c.isOpen ? `Em aberto • R$ ${formatMoney(c.openTotal)}` : 'Livre';
            return `
              <button type="button" class="customer-card-btn ${c.isOpen ? 'open' : ''}" data-open-customer="${escapeHtml(c.id)}">
                <div class="customer-card-info">
                  <div class="customer-card-name">
                    <span>${escapeHtml(c.name)}</span>
                    ${!c.active ? '<span class="inactive-pill">Inativo</span>' : ''}
                  </div>
                  ${c.phone ? `<div class="customer-card-phone">${escapeHtml(c.phone)}</div>` : ''}
                  <div class="customer-card-status ${c.isOpen ? 'open' : 'free'}">${escapeHtml(statusText)}</div>
                </div>
                <span class="status-dot ${c.isOpen ? 'occupied' : 'free'}"></span>
              </button>
            `;
          })
          .join('')}
      </div>
    `;
  }

  function renderCustomers() {
    const online = isConnectionReady();
    const busy = appState.creatingCustomer;
    const canRegister = typeof store.createCustomer === 'function';

    return `
      <div class="topbar">
        <span class="sync-badge">${escapeHtml(formatUserBadge(appState.user))}</span>
        <h1 class="topbar-title">Clientes</h1>
        <button type="button" class="btn-back" data-action="logout">Sair</button>
      </div>
      <div class="screen-body">
        <form id="add-customer-form" class="card form-grid">
          <h2 class="card-title" style="margin:0;">+ Novo cliente (Balcão)</h2>
          <input
            name="name"
            class="input-control"
            type="text"
            placeholder="Nome do cliente (obrigatório)"
            autocomplete="off"
            required
            ${busy ? 'disabled' : ''}
          />
          <input
            id="customer-phone-input"
            name="phone"
            class="input-control"
            type="tel"
            inputmode="tel"
            maxlength="16"
            placeholder="Telefone (opcional) ex: (11) 99999-9999"
            autocomplete="off"
            ${busy ? 'disabled' : ''}
          />
          ${
            appState.customerFormError
              ? `<div class="retry-banner-text" role="alert">${escapeHtml(appState.customerFormError)}</div>`
              : ''
          }
          ${
            !canRegister
              ? '<div class="demo-note">Cadastro de clientes persistente disponível no modo Supabase.</div>'
              : ''
          }
          <button type="submit" class="btn-primary btn-with-spinner" ${busy || !online || !canRegister ? 'disabled' : ''}>
            ${busy ? '<span class="btn-spinner" aria-hidden="true"></span><span>Cadastrando...</span>' : 'Cadastrar cliente'}
          </button>
        </form>

        <div class="menu-search-bar">
          <span class="menu-search-icon" aria-hidden="true">🔍</span>
          <input
            id="customer-search-input"
            class="menu-search-input"
            type="search"
            autocomplete="off"
            placeholder="Buscar cliente por nome ou telefone..."
            value="${escapeHtml(appState.customerSearchQuery)}"
            aria-label="Pesquisar cliente"
          />
          <button
            type="button"
            id="customer-search-clear"
            class="menu-search-clear ${appState.customerSearchQuery ? '' : 'hidden'}"
            data-action="clear-customer-search"
            aria-label="Limpar pesquisa de clientes"
          >×</button>
        </div>

        <div class="legend-row" style="margin-bottom:14px;">
          <span class="legend-item"><span class="status-dot free"></span> Livre</span>
          <span class="legend-item"><span class="status-dot occupied"></span> Em aberto</span>
        </div>

        <div id="customer-list-results">
          ${renderCustomerListResults()}
        </div>
      </div>
    `;
  }

  function renderTableDetails() {
    const account = getActiveAccount();
    if (!account) {
      appState.screen = appState.selectedCustomerId ? 'customers' : 'tables';
      return appState.screen === 'customers' ? renderCustomers() : renderTables();
    }
    const backNav = account.type === 'customer' ? 'customers' : 'tables';
    const openOrders = account.openOrders;
    const total = account.total;
    const headingText = account.type === 'customer' ? `Comanda • ${account.label}` : `Comanda da ${account.name}`;
    const totalLabel = account.type === 'customer' ? 'Total da conta:' : 'Total da mesa:';

    return `
      <div class="topbar">
        <button type="button" class="btn-back" data-nav="${escapeHtml(backNav)}">← Voltar</button>
        <h1 class="topbar-title topbar-title-compact">${escapeHtml(account.label)}</h1>
        <span class="status-dot ${account.isOpen ? 'occupied' : 'free'}"></span>
      </div>
      <div class="screen-body">
        ${
          account.type === 'customer' && !account.active
            ? `
            <div class="offline-banner" role="status">
              <strong>Cliente inativo</strong>
              <span>Novos pedidos estão bloqueados. Você ainda pode quitar o saldo pendente.</span>
            </div>
          `
            : ''
        }
        <div class="summary-card">
          <h2 class="summary-title">${escapeHtml(headingText)}</h2>
          ${
            account.type === 'customer' && account.phone
              ? `<div class="account-phone-caption">Tel: ${escapeHtml(account.phone)}</div>`
              : ''
          }
          ${
            openOrders.length === 0
              ? '<p class="empty-state">Nenhum pedido lançado ainda.</p>'
              : openOrders
                  .map(
                    (o) => `
                  <div style="margin-bottom:12px; padding-bottom:10px; border-bottom:1px solid rgba(30,58,95,0.2);">
                    <div class="row-between" style="font-size:0.82rem; font-weight:700; margin-bottom:6px;">
                      <span>Pedido ${escapeHtml(formatTime(o.createdAt))}</span>
                      <span>${escapeHtml(KITCHEN_LABELS[o.kitchenStatus] || o.kitchenStatus)}</span>
                    </div>
                    ${(o.items || [])
                      .map((item) => {
                        const isKitchenDish = isKitchenItem(item) && o.kitchenStatus !== 'not_required';
                        const showRemoveBtn =
                          canRemoveOrderItem() &&
                          o.billStatus === 'open' &&
                          Number(item.qty || 0) > 0 &&
                          Boolean(item.productId);
                        return `
                        <div class="comanda-item-row">
                          <div class="comanda-item-info">
                            <span>${escapeHtml(item.name)} (${escapeHtml(item.qty)}x)</span>
                            <strong>R$ ${escapeHtml(formatMoney(Number(item.price || 0) * Number(item.qty || 0)))}</strong>
                          </div>
                          ${
                            showRemoveBtn
                              ? `<button
                                  type="button"
                                  class="item-remove-btn"
                                  aria-label="${isKitchenDish ? `Cancelar prato ${escapeHtml(item.name)}` : `Remover 1 unidade de ${escapeHtml(item.name)}`}"
                                  data-remove-order-item="${escapeHtml(o.id)}"
                                  data-remove-product-id="${escapeHtml(item.productId)}"
                                  ${!isConnectionReady() ? 'disabled' : ''}
                                >X</button>`
                              : ''
                          }
                        </div>
                      `;
                      })
                      .join('')}
                    ${o.note ? `<div style="font-size:0.82rem; margin-top:4px;">Obs: ${escapeHtml(o.note)}</div>` : ''}
                  </div>
                `
                  )
                  .join('')
          }
          <div class="summary-total-row">
            <span>${escapeHtml(totalLabel)}</span>
            <span>R$ ${escapeHtml(formatMoney(total))}</span>
          </div>
        </div>
        <div class="stack-actions">
          ${
            canCreateOrder() && account.active
              ? '<button type="button" class="btn-primary" data-action="new-order-for-table">+ Novo pedido</button>'
              : ''
          }
          ${
            openOrders.length > 0 && canCloseTable()
              ? '<button type="button" class="btn-secondary" data-nav="checkout">Fechar conta / Caixa</button>'
              : ''
          }
        </div>
      </div>
    `;
  }

  function renderMenuSearchBar() {
    return `
      <div class="menu-search-bar">
        <span class="menu-search-icon" aria-hidden="true">🔍</span>
        <input
          id="menu-search-input"
          class="menu-search-input"
          type="search"
          autocomplete="off"
          placeholder="Buscar bebida, prato, peixe ou drink..."
          value="${escapeHtml(appState.menuSearchQuery)}"
          aria-label="Pesquisar produto no cardápio"
        />
        <button
          type="button"
          id="menu-search-clear"
          class="menu-search-clear ${appState.menuSearchQuery ? '' : 'hidden'}"
          data-action="clear-menu-search"
          aria-label="Limpar pesquisa"
        >×</button>
      </div>
    `;
  }

  function renderProductRow(item, showCategoryLabel = false) {
    const qty = appState.draftCart[item.id] || 0;
    const soldOut = !item.available;
    const catMeta = getCategoryMeta(item.category);
    const stockText = typeof item.stock === 'number' ? ` • Restam ${escapeHtml(item.stock)}` : '';
    const categoryText = showCategoryLabel && catMeta.label ? ` • ${escapeHtml(catMeta.label)}` : '';
    return `
      <div class="product-row ${soldOut ? 'sold-out' : ''}">
        <div class="product-thumb">${escapeHtml(catMeta.icon)}</div>
        <div class="product-info">
          <div class="product-name">${escapeHtml(item.name)}</div>
          <div class="product-meta">
            R$ ${escapeHtml(formatMoney(item.price))}${categoryText}${soldOut ? ' • Esgotado' : stockText}
          </div>
        </div>
        <div class="qty-controls">
          <button type="button" class="qty-btn" aria-label="Remover ${escapeHtml(item.name)}" data-qty-minus="${escapeHtml(item.id)}" ${qty === 0 ? 'disabled' : ''}>−</button>
          <span class="qty-badge">${escapeHtml(qty)}</span>
          <button type="button" class="qty-btn" aria-label="Adicionar ${escapeHtml(item.name)}" data-qty-plus="${escapeHtml(item.id)}" ${soldOut ? 'disabled' : ''}>+</button>
        </div>
      </div>
    `;
  }

  function renderCategoriesResults() {
    const trimmed = String(appState.menuSearchQuery || '').trim();
    if (!trimmed) {
      return `
        <div class="categories-grid">
          ${CATEGORIES.map(
            (cat) => `
              <button type="button" class="category-card-btn" data-select-category="${escapeHtml(cat.id)}">
                <span class="category-icon">${escapeHtml(cat.icon)}</span>
                <span>${escapeHtml(cat.label)}</span>
              </button>
            `
          ).join('')}
        </div>
      `;
    }
    const items = filterProducts(appState.data.products || [], { query: trimmed, category: 'all' });
    if (items.length === 0) {
      return `<p class="empty-state">Nenhum item encontrado para &ldquo;${escapeHtml(trimmed)}&rdquo;.</p>`;
    }
    return `
      <div class="search-results-meta">${escapeHtml(items.length)} resultado(s) no cardápio</div>
      <div class="items-list">
        ${items.map((item) => renderProductRow(item, true)).join('')}
      </div>
    `;
  }

  function renderItemsResults() {
    const trimmed = String(appState.menuSearchQuery || '').trim();
    const category = appState.selectedCategory || 'all';
    const items = filterProducts(appState.data.products || [], { query: trimmed, category });
    if (items.length === 0) {
      if (trimmed) {
        return `<p class="empty-state">Nenhum item encontrado para &ldquo;${escapeHtml(trimmed)}&rdquo;.</p>`;
      }
      return '<p class="empty-state">Nenhum item nesta categoria.</p>';
    }
    const showCategory = category === 'all';
    return `
      ${trimmed ? `<div class="search-results-meta">${escapeHtml(items.length)} resultado(s)</div>` : ''}
      <div class="items-list">
        ${items.map((item) => renderProductRow(item, showCategory)).join('')}
      </div>
    `;
  }

  function renderCategories() {
    const account = getActiveAccount();
    const { count, total } = getDraftTotals();

    return `
      <div class="topbar">
        <button type="button" class="btn-back" data-action="back-from-categories">← Voltar</button>
        <h1 class="topbar-title">Cardápio</h1>
        <span class="mesa-pill">${escapeHtml(account ? account.label : '')}</span>
      </div>
      <div class="screen-body" style="padding-bottom: 16px;">
        ${renderMenuSearchBar()}
        <div id="menu-search-results">
          ${renderCategoriesResults()}
        </div>
      </div>
      <div class="finish-bar">
        <button type="button" class="finish-bar-btn" data-nav="summary" ${count === 0 ? 'disabled' : ''}>
          <span>Finalizar pedido</span>
          ${count > 0 ? `<span>(${escapeHtml(count)} • R$ ${escapeHtml(formatMoney(total))})</span>` : ''}
        </button>
      </div>
    `;
  }

  function renderItems() {
    const account = getActiveAccount();
    const activeCategory = appState.selectedCategory || 'all';
    const { count, total } = getDraftTotals();

    return `
      <div class="topbar">
        <button type="button" class="btn-back" data-nav="categories">← Voltar</button>
        <h1 class="topbar-title">Cardápio</h1>
        <span class="mesa-pill">${escapeHtml(account ? account.label : '')}</span>
      </div>
      <div class="screen-body" style="padding-bottom: 16px;">
        ${renderMenuSearchBar()}
        <div class="category-tabs">
          <button type="button" class="cat-tab ${activeCategory === 'all' ? 'active' : ''}" data-select-category="all">
            🔍 Todos
          </button>
          ${CATEGORIES.map(
            (cat) => `
              <button type="button" class="cat-tab ${cat.id === activeCategory ? 'active' : ''}" data-select-category="${escapeHtml(cat.id)}">
                ${escapeHtml(cat.icon)} ${escapeHtml(cat.label)}
              </button>
            `
          ).join('')}
        </div>
        <div id="menu-search-results">
          ${renderItemsResults()}
        </div>
      </div>
      <div class="finish-bar">
        <button type="button" class="finish-bar-btn" data-nav="summary" ${count === 0 ? 'disabled' : ''}>
          <span>Finalizar pedido</span>
          ${count > 0 ? `<span>(${escapeHtml(count)} • R$ ${escapeHtml(formatMoney(total))})</span>` : ''}
        </button>
      </div>
    `;
  }

  function renderSummary() {
    const account = getActiveAccount();
    const { items, total } = getDraftTotals();
    const online = isConnectionReady();
    const busy = appState.submittingOrder;
    const submitDisabled = items.length === 0 || busy || !online || !account || !account.active;

    return `
      <div class="topbar">
        <button type="button" class="btn-back" data-nav="categories" ${busy ? 'disabled' : ''}>← Voltar</button>
        <h1 class="topbar-title">Pedido</h1>
        <span class="mesa-pill">${escapeHtml(account ? account.label : '')}</span>
      </div>
      <div class="screen-body">
        <div class="summary-card">
          <h2 class="summary-title">Resumo do pedido</h2>
          <div class="summary-header-row">
            <span>Produto</span>
            <span>Qtd</span>
          </div>
          ${
            items.length === 0
              ? '<p class="empty-state">Nenhum item selecionado.</p>'
              : items
                  .map(
                    ({ product, qty }) => `
                  <div class="summary-item-row">
                    <div>
                      <div class="summary-item-name">${escapeHtml(product.name)}</div>
                      <div class="summary-item-price">R$ ${escapeHtml(formatMoney(Number(product.price || 0) * qty))}</div>
                    </div>
                    <div class="summary-inline-btns">
                      <button type="button" aria-label="Remover ${escapeHtml(product.name)}" data-qty-minus="${escapeHtml(product.id)}" ${busy ? 'disabled' : ''}>−</button>
                      <span class="summary-item-qty">${escapeHtml(qty)}</span>
                      <button type="button" aria-label="Adicionar ${escapeHtml(product.name)}" data-qty-plus="${escapeHtml(product.id)}" ${busy ? 'disabled' : ''}>+</button>
                    </div>
                  </div>
                `
                  )
                  .join('')
          }
          <input
            id="order-note-input"
            class="note-input"
            type="text"
            placeholder="Observação (ex: sem cebola, gelo e limão)"
            value="${escapeHtml(appState.draftNote)}"
            ${busy ? 'disabled' : ''}
          />
          <div class="summary-total-row">
            <span>Valor total:</span>
            <span>R$ ${escapeHtml(formatMoney(total))}</span>
          </div>
        </div>
        ${
          !online
            ? `
            <div class="offline-banner" role="alert">
              <strong>Conexão instável — Reconectando...</strong>
              <span>Seus itens permanecem salvos no carrinho até o sinal voltar.</span>
            </div>
          `
            : ''
        }
        ${
          appState.orderError
            ? `
            <div class="retry-banner" role="alert">
              <div class="retry-banner-text">${escapeHtml(appState.orderError)}</div>
              <button type="button" class="btn-retry" data-action="submit-order" ${submitDisabled ? 'disabled' : ''}>
                Tentar novamente
              </button>
            </div>
          `
            : ''
        }
        <div class="stack-actions">
          <button type="button" class="btn-primary btn-with-spinner" data-action="submit-order" ${submitDisabled ? 'disabled' : ''}>
            ${busy ? '<span class="btn-spinner" aria-hidden="true"></span><span>Enviando...</span>' : 'Enviar para Cozinha'}
          </button>
          <button type="button" class="btn-secondary" data-nav="categories" ${busy ? 'disabled' : ''}>Adicionar mais itens</button>
        </div>
      </div>
    `;
  }

  function renderReady() {
    const readyOrders = getReadyKitchenOrders();
    const online = isConnectionReady();

    return `
      <div class="topbar">
        <span class="sync-badge">${escapeHtml(formatUserBadge(appState.user))}</span>
        <h1 class="topbar-title">Prontos</h1>
        <button type="button" class="btn-back" data-action="logout">Sair</button>
      </div>
      <div class="screen-body">
        <div class="ready-summary-bar">
          <span>${
            readyOrders.length === 0
              ? 'Nenhum prato aguardando retirada'
              : `${escapeHtml(readyOrders.length)} pedido(s) pronto(s) na cozinha`
          }</span>
        </div>
        ${
          !online
            ? `
            <div class="offline-banner" role="alert">
              <strong>Conexão instável — Reconectando...</strong>
              <span>Aguarde o sinal voltar para confirmar a entrega.</span>
            </div>
          `
            : ''
        }
        <div class="ready-list">
          ${
            readyOrders.length === 0
              ? '<p class="empty-state">Nenhum pedido pronto aguardando entrega no momento.</p>'
              : readyOrders
                  .map((order) => {
                    const kitchenItems = getKitchenItems(order);
                    const waitMinutes = getElapsedMinutes(order.updatedAt || order.createdAt);
                    const waitLabel = formatElapsed(waitMinutes);
                    const isOverdue = waitMinutes >= 10;
                    const busy = appState.advancingOrderIds.has(order.id);
                    const accountLabel = getOrderAccountLabel(order);

                    return `
                      <div class="ready-card ${isOverdue ? 'overdue' : ''}" data-ready-order="${escapeHtml(order.id)}">
                        <div class="ready-card-header">
                          <h2 class="ready-card-title">${escapeHtml(accountLabel)}</h2>
                          <span class="ready-status-pill">Pronto • ${escapeHtml(formatTime(order.updatedAt || order.createdAt))}</span>
                        </div>
                        <div class="kitchen-time-row">
                          <span class="kitchen-elapsed ${isOverdue ? 'overdue' : ''}">
                            ${isOverdue ? '⚠️' : '⏱'} Aguardando ${escapeHtml(waitLabel)}
                          </span>
                        </div>
                        <div class="kitchen-items">
                          ${kitchenItems
                            .map(
                              (item) => `
                              <div class="kitchen-item-line ready-item-line">
                                <div class="kitchen-item-label">
                                  <span>${escapeHtml(item.name)}</span>
                                  <strong>${escapeHtml(item.qty)}x</strong>
                                </div>
                                ${
                                  canCancelDishItem() && item.productId && order.billStatus === 'open'
                                    ? `<button
                                        type="button"
                                        class="btn-dish-cancel ready-dish-cancel-btn"
                                        data-cancel-dish-order="${escapeHtml(order.id)}"
                                        data-cancel-dish-product="${escapeHtml(item.productId)}"
                                        ${!online || busy ? 'disabled' : ''}
                                      >Cancelar / Desistiu</button>`
                                    : ''
                                }
                              </div>
                            `
                            )
                            .join('')}
                        </div>
                        ${order.note ? `<div class="kitchen-note">Obs: ${escapeHtml(order.note)}</div>` : ''}
                        <div class="kitchen-actions">
                          <button
                            type="button"
                            class="btn-primary btn-deliver btn-with-spinner"
                            data-deliver-order="${escapeHtml(order.id)}"
                            ${!online || busy ? 'disabled' : ''}
                          >
                            ${
                              busy
                                ? '<span class="btn-spinner" aria-hidden="true"></span><span>Enviando...</span>'
                                : 'Entregue'
                            }
                          </button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')
          }
        </div>
      </div>
    `;
  }

  function renderKitchen() {
    const canOperateKitchen = canUpdateKitchenStatus();
    const filteredOrders = (appState.data.orders || []).filter((o) => {
      if (!orderHasKitchenItems(o)) return false;
      if (appState.kitchenTab === 'active') {
        return o.kitchenStatus === 'pending' || o.kitchenStatus === 'preparing';
      }
      return o.kitchenStatus === 'ready' && o.billStatus !== 'closed' && o.billStatus !== 'canceled';
    });
    const sortFn = typeof sortKitchenOrdersFIFO === 'function' ? sortKitchenOrdersFIFO : (list) => [...list];
    const orders = sortFn(filteredOrders);

    let kitchenAlertBarHtml = '';
    if (canOperateKitchen) {
      const perm = getNotificationPermission();
      const alertsActive = isKitchenAlertsActive();
      const soundOn = Boolean(appState.kitchenSound);
      let statusClass = '';
      let btnLabel = '🔔 Ativar notificações e som';
      let indicatorText = 'Desligados';
      if (alertsActive && perm === 'granted') {
        statusClass = 'active';
        btnLabel = '🔔 Notificações e som ativos';
        indicatorText = 'Ativos';
      } else if (alertsActive && perm === 'denied') {
        statusClass = 'active-sound';
        btnLabel = '🔊 Som ativo (notif. bloqueadas)';
        indicatorText = 'Som ativo';
      } else if (alertsActive) {
        statusClass = 'active';
        btnLabel = '🔔 Alertas e som ativos';
        indicatorText = 'Ativos';
      } else if (!soundOn) {
        statusClass = 'muted';
        btnLabel = '🔕 Ativar notificações e som';
        indicatorText = 'Desligados';
      }
      kitchenAlertBarHtml = `
        <div class="kitchen-alert-sticky">
          <button type="button" class="kitchen-alert-btn ${statusClass}" data-action="toggle-kitchen-alerts">
            <span>${escapeHtml(btnLabel)}</span>
            <span class="kitchen-alert-indicator">${escapeHtml(indicatorText)}</span>
          </button>
        </div>
      `;
    }

    return `
      <div class="topbar">
        <span class="sync-badge">${escapeHtml(formatUserBadge(appState.user))}</span>
        <h1 class="topbar-title">Cozinha</h1>
        <button type="button" class="btn-back" data-action="logout">Sair</button>
      </div>
      ${kitchenAlertBarHtml}
      <div class="screen-body">
        <div class="kitchen-toolbar">
          <div style="display:flex; gap:6px;">
            <button type="button" class="cat-tab ${appState.kitchenTab === 'active' ? 'active' : ''}" data-kitchen-tab="active">
              Na fila
            </button>
            <button type="button" class="cat-tab ${appState.kitchenTab === 'ready' ? 'active' : ''}" data-kitchen-tab="ready">
              Prontos
            </button>
          </div>
          ${
            canOperateKitchen
              ? '<span class="fifo-badge">Ordem de chegada (FIFO)</span>'
              : '<span class="readonly-pill">Somente leitura</span>'
          }
        </div>
        <div class="kitchen-list">
          ${
            orders.length === 0
              ? `<p class="empty-state">${
                  appState.kitchenTab === 'active' ? 'Nenhum prato aguardando na cozinha.' : 'Nenhum prato pronto aguardando entrega.'
                }</p>`
              : orders
                  .map((order, index) => {
                    const queuePos = index + 1;
                    const isPreparing = order.kitchenStatus === 'preparing';
                    const isActiveOrder = order.kitchenStatus === 'pending' || isPreparing;
                    const elapsedMin = getElapsedMinutes(order.createdAt);
                    const elapsedLabel = formatElapsed(elapsedMin);
                    const isOverdue = isActiveOrder && elapsedMin >= 15;
                    const isWarning = isActiveOrder && !isOverdue && elapsedMin >= 10;
                    const alertClass = isOverdue ? 'overdue' : isWarning ? 'warning' : '';
                    const alertIcon = isOverdue ? '⚠️' : isWarning ? '⏳' : '⏱';
                    const alertSuffix = isOverdue ? ' • +15 min' : isWarning ? ' • +10 min' : '';
                    const kitchenItems = getKitchenItems(order);
                    const nextAction =
                      order.kitchenStatus === 'pending'
                        ? { status: 'preparing', label: 'Iniciar preparo' }
                        : order.kitchenStatus === 'preparing'
                        ? { status: 'ready', label: 'Marcar Pronto' }
                        : canDeliverOrder()
                        ? { status: 'delivered', label: 'Entregue' }
                        : null;

                    return `
                      <div class="kitchen-card ${isPreparing ? 'preparing' : ''} ${alertClass}" data-kitchen-order="${escapeHtml(order.id)}" data-queue-pos="${escapeHtml(queuePos)}">
                        <div class="kitchen-card-header">
                          <div class="kitchen-title-group">
                            <span class="kitchen-queue-pos">#${escapeHtml(queuePos)}</span>
                            <h2 class="kitchen-card-title">Pedido ${escapeHtml(getOrderAccountLabel(order))}</h2>
                          </div>
                          <span class="kitchen-status-pill">${escapeHtml(KITCHEN_LABELS[order.kitchenStatus] || order.kitchenStatus)} • ${escapeHtml(formatTime(order.createdAt))}</span>
                        </div>
                        <div class="kitchen-time-row">
                          <span class="kitchen-elapsed ${alertClass}" data-order-elapsed="${escapeHtml(order.id)}">
                            ${alertIcon} ${escapeHtml(elapsedLabel)}${alertSuffix}
                          </span>
                        </div>
                        <div class="kitchen-items">
                          ${kitchenItems
                            .map(
                              (item) => `
                              <div class="kitchen-item-line kitchen-item-with-cancel">
                                <div class="kitchen-item-label">
                                  <span>${escapeHtml(item.name)}</span>
                                  <strong>${escapeHtml(item.qty)}x</strong>
                                </div>
                                ${
                                  canCancelDishItem() && item.productId && order.billStatus === 'open'
                                    ? `<button
                                        type="button"
                                        class="btn-dish-cancel"
                                        data-cancel-dish-order="${escapeHtml(order.id)}"
                                        data-cancel-dish-product="${escapeHtml(item.productId)}"
                                        ${!isConnectionReady() || appState.advancingOrderIds.has(order.id) ? 'disabled' : ''}
                                      >Cancelar prato</button>`
                                    : ''
                                }
                              </div>
                            `
                            )
                            .join('')}
                        </div>
                        ${order.note ? `<div class="kitchen-note">Obs: ${escapeHtml(order.note)}</div>` : ''}
                        ${
                          canOperateKitchen && nextAction
                            ? `
                              <div class="kitchen-actions">
                                <button
                                  type="button"
                                  class="${isPreparing ? 'btn-secondary' : 'btn-primary'} btn-with-spinner"
                                  data-kitchen-advance="${escapeHtml(order.id)}"
                                  data-next-status="${escapeHtml(nextAction.status)}"
                                  ${!isConnectionReady() || appState.advancingOrderIds.has(order.id) ? 'disabled' : ''}
                                >
                                  ${
                                    appState.advancingOrderIds.has(order.id)
                                      ? '<span class="btn-spinner" aria-hidden="true"></span><span>Enviando...</span>'
                                      : escapeHtml(nextAction.label)
                                  }
                                </button>
                              </div>
                            `
                            : ''
                        }
                      </div>
                    `;
                  })
                  .join('')
          }
        </div>
      </div>
    `;
  }

  function renderCheckout() {
    if (!canCloseTable()) {
      appState.screen = getDefaultScreenForRole(getUserRole());
      return renderTables();
    }
    const account = getActiveAccount();
    if (!account) {
      appState.screen = appState.checkoutReturnScreen === 'cashier' && canAccessCashier() ? 'cashier' : 'tables';
      return appState.screen === 'cashier' ? renderCashier() : renderTables();
    }
    const openOrders = account.openOrders;
    const total = account.total;
    const summary = computeCheckoutSummary(total, appState.checkoutPayments);
    const backTarget = appState.checkoutReturnScreen === 'cashier' ? 'cashier' : 'table-detail';
    const online = isConnectionReady();
    const busy = appState.submittingCheckout;
    const confirmDisabled = busy || !online || !summary.canConfirm;
    const defaultAmountVal =
      appState.draftPaymentAmount !== ''
        ? appState.draftPaymentAmount
        : summary.remainingCents > 0
        ? (summary.remainingCents / 100).toFixed(2)
        : '';

    return `
      <div class="topbar">
        <button type="button" class="btn-back" data-nav="${escapeHtml(backTarget)}" ${busy ? 'disabled' : ''}>← Voltar</button>
        <h1 class="topbar-title">Fechar conta</h1>
        <span class="mesa-pill">${escapeHtml(account.label)}</span>
      </div>
      <div class="screen-body">
        <div class="summary-card checkout-summary-card">
          <h2 class="summary-title">${escapeHtml(account.label)} • ${escapeHtml(openOrders.length)} pedido(s)</h2>
          <div class="checkout-totals-grid">
            <div class="row-between">
              <span>Total da conta:</span>
              <strong>R$ ${escapeHtml(formatMoney(summary.totalCents / 100))}</strong>
            </div>
            <div class="row-between">
              <span>Total informado:</span>
              <strong>R$ ${escapeHtml(formatMoney(summary.totalPaidCents / 100))}</strong>
            </div>
            <div class="row-between checkout-remaining ${summary.remainingCents > 0 ? 'pending' : 'settled'}">
              <span>Falta pagar:</span>
              <strong>R$ ${escapeHtml(formatMoney(summary.remainingCents / 100))}</strong>
            </div>
            ${
              summary.hasCash || summary.changeCents > 0
                ? `
                <div class="row-between checkout-change">
                  <span>Troco:</span>
                  <strong>R$ ${escapeHtml(formatMoney(summary.changeCents / 100))}</strong>
                </div>
              `
                : ''
            }
          </div>
        </div>

        <div class="card">
          <h3 class="card-title">Adicionar pagamento (simples ou misto)</h3>
          <div class="payment-methods">
            ${['pix', 'dinheiro', 'cartao']
              .map(
                (m) => `
                <button type="button" class="pay-btn ${appState.paymentMethod === m ? 'active' : ''}" data-pay-method="${escapeHtml(m)}" ${busy ? 'disabled' : ''}>
                  ${escapeHtml(PAYMENT_LABELS[m])}
                </button>
              `
              )
              .join('')}
          </div>
          <div class="payment-entry-row">
            <div class="payment-amount-wrap">
              <label for="payment-amount-input" class="payment-amount-label">Valor em ${escapeHtml(PAYMENT_LABELS[appState.paymentMethod] || appState.paymentMethod)} (R$):</label>
              <input
                id="payment-amount-input"
                class="input-control"
                type="number"
                step="0.01"
                min="0.01"
                inputmode="decimal"
                placeholder="Ex: 10.00"
                value="${escapeHtml(defaultAmountVal)}"
                ${busy ? 'disabled' : ''}
              />
            </div>
            <button type="button" class="btn-secondary btn-add-payment" data-action="add-payment" ${busy ? 'disabled' : ''}>
              + Adicionar
            </button>
          </div>
          ${
            summary.digitalExcessCents > 0
              ? `
              <div class="retry-banner" style="margin-top:10px; margin-bottom:0;" role="alert">
                <div class="retry-banner-text">
                  Pix/Cartão excede o total da conta em R$ ${escapeHtml(formatMoney(summary.digitalExcessCents / 100))}. Apenas Dinheiro gera troco.
                </div>
              </div>
            `
              : ''
          }
        </div>

        <div class="card">
          <h3 class="card-title">Pagamentos adicionados (${escapeHtml(appState.checkoutPayments.length)})</h3>
          ${
            appState.checkoutPayments.length === 0
              ? '<p class="empty-state" style="padding:12px 0;">Adicione uma ou mais parcelas acima para quitar a conta.</p>'
              : `
                <div class="payments-list">
                  ${appState.checkoutPayments
                    .map(
                      (p) => `
                      <div class="row-between payment-line">
                        <span>
                          <strong>${escapeHtml(PAYMENT_LABELS[p.method] || p.method)}</strong>
                        </span>
                        <div class="payment-line-right">
                          <strong>R$ ${escapeHtml(formatMoney(p.amountPaid))}</strong>
                          <button type="button" class="chip-btn chip-btn-danger" data-remove-payment="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>
                            Remover
                          </button>
                        </div>
                      </div>
                    `
                    )
                    .join('')}
                </div>
              `
          }
        </div>

        ${
          !online
            ? `
            <div class="offline-banner" role="alert">
              <strong>Conexão instável — Reconectando...</strong>
              <span>Aguarde o sinal voltar para confirmar o pagamento com segurança.</span>
            </div>
          `
            : ''
        }
        ${
          appState.checkoutError
            ? `
            <div class="retry-banner" role="alert">
              <div class="retry-banner-text">${escapeHtml(appState.checkoutError)}</div>
              <button type="button" class="btn-retry" data-action="confirm-checkout" ${confirmDisabled ? 'disabled' : ''}>
                Tentar novamente
              </button>
            </div>
          `
            : ''
        }
        <button type="button" class="btn-primary btn-with-spinner" data-action="confirm-checkout" ${confirmDisabled ? 'disabled' : ''}>
          ${busy ? '<span class="btn-spinner" aria-hidden="true"></span><span>Enviando...</span>' : 'Confirmar e Liberar'}
        </button>
      </div>
    `;
  }

  function renderCashier() {
    const sales = appState.data.sales || [];
    const { totalSold, byMethod } = summarizeSalesByMethod(sales);
    const openTables = (appState.data.tables || [])
      .filter((t) => t.status === 'occupied')
      .sort((a, b) => (a.number || 0) - (b.number || 0));
    const openCustomers = getOpenCustomerAccounts();
    const shiftOpenedAt = appState.data.shift?.openedAt ? formatTime(appState.data.shift.openedAt) : '';

    return `
      <div class="topbar">
        <span class="sync-badge">${escapeHtml(formatUserBadge(appState.user))}</span>
        <h1 class="topbar-title">Caixa</h1>
        <button type="button" class="btn-back" data-action="logout">Sair</button>
      </div>
      <div class="screen-body">
        ${
          shiftOpenedAt
            ? `<div class="shift-caption">Resumo do turno • aberto às ${escapeHtml(shiftOpenedAt)}</div>`
            : '<div class="shift-caption">Resumo do turno atual</div>'
        }
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">Total vendido</div>
            <div class="stat-value">R$ ${escapeHtml(formatMoney(totalSold))}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Contas fechadas</div>
            <div class="stat-value">${escapeHtml(sales.length)}</div>
          </div>
        </div>

        <div class="card">
          <h3 class="card-title">Resumo por forma de pagamento</h3>
          <div class="row-between"><span>Pix</span><strong>R$ ${escapeHtml(formatMoney(byMethod.pix))}</strong></div>
          <div class="row-between" style="margin-top:6px;"><span>Dinheiro</span><strong>R$ ${escapeHtml(formatMoney(byMethod.dinheiro))}</strong></div>
          <div class="row-between" style="margin-top:6px;"><span>Cartão</span><strong>R$ ${escapeHtml(formatMoney(byMethod.cartao))}</strong></div>
        </div>

        <div class="card">
          <h3 class="card-title">Fechamento de contas</h3>
          ${
            openTables.length === 0 && openCustomers.length === 0
              ? '<p class="empty-state" style="padding:12px 0;">Nenhuma mesa ou conta de balcão aberta para fechamento.</p>'
              : `
                ${openTables
                  .map(
                    (t) => `
                  <div class="row-between cashier-table-row">
                    <div>
                      <strong>${escapeHtml(t.name)}</strong>
                      <div class="cashier-table-total">R$ ${escapeHtml(formatMoney(getTableOpenTotal(t.id)))}</div>
                    </div>
                    <div class="cashier-table-actions">
                      <button type="button" class="chip-btn" data-open-table="${escapeHtml(t.id)}">Comanda</button>
                      <button type="button" class="chip-btn chip-btn-primary" data-checkout-table="${escapeHtml(t.id)}">Fechar conta</button>
                    </div>
                  </div>
                `
                  )
                  .join('')}
                ${openCustomers
                  .map(
                    (c) => `
                  <div class="row-between cashier-table-row">
                    <div>
                      <strong>Balcão: ${escapeHtml(c.name)}</strong>${!c.active ? ' <span class="inactive-pill">Inativo</span>' : ''}
                      <div class="cashier-table-total">R$ ${escapeHtml(formatMoney(c.total))}</div>
                    </div>
                    <div class="cashier-table-actions">
                      <button type="button" class="chip-btn" data-open-customer="${escapeHtml(c.id)}">Comanda</button>
                      <button type="button" class="chip-btn chip-btn-primary" data-checkout-customer="${escapeHtml(c.id)}">Fechar conta</button>
                    </div>
                  </div>
                `
                  )
                  .join('')}
              `
          }
        </div>

        <div class="card">
          <div class="row-between" style="margin-bottom:8px;">
            <h3 class="card-title" style="margin:0;">Vendas do turno</h3>
          </div>
          ${
            sales.length === 0
              ? '<p class="empty-state" style="padding:14px 0;">Nenhuma conta fechada ainda.</p>'
              : sales
                  .slice(0, 15)
                  .map(
                    (s) => `
                    <div class="row-between" style="padding:7px 0; border-bottom:1px solid #ece9d8; font-size:0.92rem;">
                      <span>
                        <strong>${escapeHtml(getSaleAccountLabel(s))}</strong> • ${escapeHtml(formatSalePaymentSummary(s))}
                        <span style="color:var(--muted); font-size:0.8rem;">(${escapeHtml(formatTime(s.closedAt))})</span>
                      </span>
                      <strong>R$ ${escapeHtml(formatMoney(s.total))}</strong>
                    </div>
                  `
                  )
                  .join('')
          }
        </div>
        ${
          canCloseShift() && (sales.length > 0 || Boolean(appState.data.shift?.id))
            ? `
            <button type="button" class="btn-secondary btn-close-shift" data-action="open-close-shift-modal">
              Encerrar turno / Fechar caixa do dia
            </button>
          `
            : ''
        }
      </div>
    `;
  }

  function renderCloseShiftModal() {
    if (!appState.closeShiftModalOpen || !canCloseShift()) return '';
    const sales = appState.data.sales || [];
    const { totalSold, byMethod } = summarizeSalesByMethod(sales);
    const openTables = (appState.data.tables || []).filter((t) => t.status === 'occupied');
    const openCustomers = getOpenCustomerAccounts();
    const totalOpenAccounts = openTables.length + openCustomers.length;
    const shiftOpenedAt = appState.data.shift?.openedAt ? formatTime(appState.data.shift.openedAt) : '';
    const online = isConnectionReady();
    const busy = appState.closingShift;

    return `
      <div class="modal-backdrop" data-action="close-shift-backdrop">
        <div class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="close-shift-modal-title">
          <h2 id="close-shift-modal-title" class="modal-title">Encerrar turno / Fechar caixa do dia</h2>
          <p class="modal-subtitle">
            Confira o resumo do turno antes de confirmar. O histórico de vendas permanece preservado em auditoria.
          </p>
          ${
            shiftOpenedAt
              ? `<div class="modal-shift-meta">Turno aberto às ${escapeHtml(shiftOpenedAt)}</div>`
              : ''
          }
          <div class="modal-summary">
            <div class="row-between modal-summary-total">
              <span>Total vendido (${escapeHtml(sales.length)} conta(s))</span>
              <strong>R$ ${escapeHtml(formatMoney(totalSold))}</strong>
            </div>
            <div class="row-between">
              <span>Pix</span>
              <strong>R$ ${escapeHtml(formatMoney(byMethod.pix))}</strong>
            </div>
            <div class="row-between">
              <span>Dinheiro</span>
              <strong>R$ ${escapeHtml(formatMoney(byMethod.dinheiro))}</strong>
            </div>
            <div class="row-between">
              <span>Cartão</span>
              <strong>R$ ${escapeHtml(formatMoney(byMethod.cartao))}</strong>
            </div>
          </div>
          ${
            totalOpenAccounts > 0
              ? `
              <div class="offline-banner" role="status">
                <strong>Atenção: ${escapeHtml(totalOpenAccounts)} conta(s) aberta(s)</strong>
                <span>Contas ainda abertas entrarão no próximo turno quando forem fechadas.</span>
              </div>
            `
              : ''
          }
          ${
            !online
              ? `
              <div class="offline-banner" role="alert">
                <strong>Conexão instável — Reconectando...</strong>
                <span>Aguarde o sinal voltar para encerrar o turno.</span>
              </div>
            `
              : ''
          }
          ${
            appState.closeShiftError
              ? `
              <div class="retry-banner" role="alert">
                <div class="retry-banner-text">${escapeHtml(appState.closeShiftError)}</div>
              </div>
            `
              : ''
          }
          <div class="stack-actions">
            <button type="button" class="btn-primary btn-with-spinner" data-action="confirm-close-shift" ${busy || !online ? 'disabled' : ''}>
              ${busy ? '<span class="btn-spinner" aria-hidden="true"></span><span>Encerrando...</span>' : 'Confirmar encerramento do turno'}
            </button>
            <button type="button" class="btn-secondary" data-action="cancel-close-shift" ${busy ? 'disabled' : ''}>
              Cancelar
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function buildLocalDemoReport(filters) {
    const startDate = filters.startDate || getSaoPauloIsoDate();
    const endDate = filters.endDate || startDate;
    const category = filters.category || '';
    const productId = filters.productId || '';
    const paymentMethod = filters.paymentMethod || '';

    const byMethod = { pix: 0, dinheiro: 0, cartao: 0 };
    const productMap = new Map();
    const matchedSales = [];
    let grandTotal = 0;

    for (const s of appState.data.sales || []) {
      if (s.status === 'canceled') continue;
      const saleDay = s.closedAt ? getSaoPauloIsoDate(new Date(s.closedAt)) : '';
      if (saleDay && (saleDay < startDate || saleDay > endDate)) continue;

      const payments =
        Array.isArray(s.payments) && s.payments.length > 0
          ? s.payments
          : [{ method: s.paymentMethod, amountApplied: Number(s.total || 0), amountPaid: Number(s.total || 0), changeAmount: 0 }];
      const appliedTotal = payments.reduce((sum, p) => sum + Number(p.amountApplied ?? p.amountPaid ?? 0), 0);
      const methodShareMap = { pix: 0, dinheiro: 0, cartao: 0 };
      for (const p of payments) {
        if (methodShareMap[p.method] !== undefined) {
          methodShareMap[p.method] += Number(p.amountApplied ?? p.amountPaid ?? 0);
        }
      }
      if (paymentMethod && (methodShareMap[paymentMethod] || 0) <= 0) continue;

      const saleItems = Array.isArray(s.items) ? s.items : [];
      const itemsTotal = saleItems.reduce((sum, i) => sum + Number(i.price || 0) * Number(i.qty || 0), 0);
      const filteredItems = saleItems.filter((i) => {
        if (category && i.category !== category) return false;
        if (productId && i.productId !== productId) return false;
        return true;
      });
      if ((category || productId) && filteredItems.length === 0) continue;

      const itemRatio =
        category || productId
          ? itemsTotal > 0
            ? filteredItems.reduce((sum, i) => sum + Number(i.price || 0) * Number(i.qty || 0), 0) / itemsTotal
            : 0
          : 1;
      const methodRatio =
        paymentMethod && appliedTotal > 0 ? (methodShareMap[paymentMethod] || 0) / appliedTotal : 1;

      const filteredSaleTotal = Number((Number(s.total || 0) * itemRatio * methodRatio).toFixed(2));
      grandTotal += filteredSaleTotal;

      for (const m of ['pix', 'dinheiro', 'cartao']) {
        if (paymentMethod && paymentMethod !== m) continue;
        byMethod[m] += Number(((methodShareMap[m] || 0) * itemRatio).toFixed(2));
      }

      for (const i of filteredItems) {
        const key = i.productId || i.name;
        const prev = productMap.get(key) || { productId: i.productId || key, name: i.name, qty: 0, total: 0 };
        prev.qty += Number(i.qty || 0);
        prev.total += Number((Number(i.price || 0) * Number(i.qty || 0) * methodRatio).toFixed(2));
        productMap.set(key, prev);
      }

      matchedSales.push({
        ...s,
        filteredTotal: filteredSaleTotal
      });
    }

    const products = Array.from(productMap.values()).sort((a, b) => b.qty - a.qty || b.total - a.total);
    return {
      total: Number(grandTotal.toFixed(2)),
      byMethod: {
        pix: Number(byMethod.pix.toFixed(2)),
        dinheiro: Number(byMethod.dinheiro.toFixed(2)),
        cartao: Number(byMethod.cartao.toFixed(2))
      },
      products,
      sales: matchedSales
    };
  }

  async function loadAdminReport() {
    if (!canAccessAdmin()) return;
    const f = appState.reportFilters;
    if (!f.startDate || !f.endDate) {
      appState.reportError = 'Informe a data inicial e a data final.';
      render();
      return;
    }
    if (f.startDate > f.endDate) {
      appState.reportError = 'A data inicial não pode ser maior que a data final.';
      render();
      return;
    }

    if (typeof store.getAdminSalesReport !== 'function') {
      appState.reportLoading = false;
      appState.reportError = '';
      appState.reportIsDemoLocal = true;
      appState.reportData = buildLocalDemoReport(f);
      render();
      return;
    }

    if (!isConnectionReady()) {
      appState.reportError = 'Sem conexão no momento. Aguarde o sinal voltar para consultar o relatório.';
      render();
      return;
    }

    appState.reportLoading = true;
    appState.reportError = '';
    appState.reportIsDemoLocal = false;
    render();
    try {
      const payload = {
        startDate: f.startDate,
        endDate: f.endDate,
        ...(f.productId ? { productId: f.productId } : {}),
        ...(f.paymentMethod ? { paymentMethod: f.paymentMethod } : {}),
        ...(f.category ? { category: f.category } : {})
      };
      const data = await store.getAdminSalesReport(payload);
      appState.reportData = data;
      appState.reportLoading = false;
      appState.reportError = '';
      render();
    } catch (err) {
      appState.reportLoading = false;
      appState.reportError = err?.message || 'Não foi possível carregar o relatório.';
      showToast(appState.reportError);
      render();
    }
  }

  function renderAdminReports() {
    const f = appState.reportFilters;
    const allProducts = [...(appState.data.products || [])].sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
    );
    const filteredProductsForSelect = f.category
      ? allProducts.filter((p) => p.category === f.category)
      : allProducts;
    const report = appState.reportData;
    const loading = appState.reportLoading;
    const byMethod = report?.byMethod || { pix: 0, dinheiro: 0, cartao: 0 };

    return `
      <form id="admin-report-form" class="card form-grid">
        <div class="row-between">
          <h3 class="card-title" style="margin:0;">Relatório financeiro</h3>
          ${appState.reportIsDemoLocal ? '<span class="readonly-pill">Demo local</span>' : ''}
        </div>
        <div class="report-presets">
          <button type="button" class="chip-btn" data-report-preset="today">Hoje</button>
          <button type="button" class="chip-btn" data-report-preset="7d">7 dias</button>
          <button type="button" class="chip-btn" data-report-preset="month">Este mês</button>
        </div>
        <div class="report-date-grid">
          <label class="report-field">
            <span>Data inicial</span>
            <input name="startDate" class="input-control" type="date" value="${escapeHtml(f.startDate)}" required />
          </label>
          <label class="report-field">
            <span>Data final</span>
            <input name="endDate" class="input-control" type="date" value="${escapeHtml(f.endDate)}" required />
          </label>
        </div>
        <div class="report-filter-grid">
          <label class="report-field">
            <span>Categoria</span>
            <select name="category" id="report-category-select" class="select-control">
              <option value="">Todas</option>
              ${CATEGORIES.map(
                (c) => `<option value="${escapeHtml(c.id)}" ${f.category === c.id ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
              ).join('')}
            </select>
          </label>
          <label class="report-field">
            <span>Forma de pagamento</span>
            <select name="paymentMethod" class="select-control">
              <option value="">Todas</option>
              ${['pix', 'dinheiro', 'cartao']
                .map(
                  (m) => `<option value="${escapeHtml(m)}" ${f.paymentMethod === m ? 'selected' : ''}>${escapeHtml(PAYMENT_LABELS[m])}</option>`
                )
                .join('')}
            </select>
          </label>
        </div>
        <label class="report-field">
          <span>Produto</span>
          <select name="productId" class="select-control">
            <option value="">Todos os produtos</option>
            ${filteredProductsForSelect
              .map(
                (p) => `<option value="${escapeHtml(p.id)}" ${f.productId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
              )
              .join('')}
          </select>
        </label>
        <button type="submit" class="btn-primary btn-with-spinner" ${loading ? 'disabled' : ''}>
          ${loading ? '<span class="btn-spinner" aria-hidden="true"></span><span>Consultando...</span>' : 'Aplicar filtros'}
        </button>
      </form>

      ${
        appState.reportError
          ? `
          <div class="retry-banner" role="alert">
            <div class="retry-banner-text">${escapeHtml(appState.reportError)}</div>
          </div>
        `
          : ''
      }

      ${
        report
          ? `
          <div class="stats-grid">
            <div class="stat-box">
              <div class="stat-label">Total filtrado</div>
              <div class="stat-value">R$ ${escapeHtml(formatMoney(report.total))}</div>
            </div>
            <div class="stat-box">
              <div class="stat-label">Vendas no período</div>
              <div class="stat-value">${escapeHtml((report.sales || []).length)}</div>
            </div>
          </div>

          <div class="card">
            <h3 class="card-title">Totais por forma de pagamento</h3>
            <div class="row-between"><span>Pix</span><strong>R$ ${escapeHtml(formatMoney(byMethod.pix))}</strong></div>
            <div class="row-between" style="margin-top:6px;"><span>Dinheiro</span><strong>R$ ${escapeHtml(formatMoney(byMethod.dinheiro))}</strong></div>
            <div class="row-between" style="margin-top:6px;"><span>Cartão</span><strong>R$ ${escapeHtml(formatMoney(byMethod.cartao))}</strong></div>
          </div>

          <div class="card">
            <h3 class="card-title">Produtos vendidos</h3>
            ${
              (report.products || []).length === 0
                ? '<p class="empty-state" style="padding:12px 0;">Nenhum produto vendido neste filtro.</p>'
                : `
                  <table class="report-table">
                    <thead>
                      <tr>
                        <th>Produto</th>
                        <th class="num">Qtd</th>
                        <th class="num">Valor</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${report.products
                        .map(
                          (item) => `
                          <tr>
                            <td>${escapeHtml(item.name)}</td>
                            <td class="num">${escapeHtml(item.qty)}</td>
                            <td class="num"><strong>R$ ${escapeHtml(formatMoney(item.total))}</strong></td>
                          </tr>
                        `
                        )
                        .join('')}
                    </tbody>
                  </table>
                `
            }
          </div>

          <div class="card">
            <h3 class="card-title">Vendas do período</h3>
            ${
              (report.sales || []).length === 0
                ? '<p class="empty-state" style="padding:12px 0;">Nenhuma venda encontrada para o período selecionado.</p>'
                : report.sales
                    .map((s) => {
                      const hasDiffTotal =
                        typeof s.filteredTotal === 'number' &&
                        Math.abs(Number(s.filteredTotal) - Number(s.total || 0)) >= 0.005;
                      return `
                        <div class="report-sale-row">
                          <div class="row-between">
                            <strong>${escapeHtml(getSaleAccountLabel(s))}</strong>
                            <strong>R$ ${escapeHtml(formatMoney(s.filteredTotal ?? s.total))}</strong>
                          </div>
                          <div class="report-sale-meta">
                            <span>${escapeHtml(formatSalePaymentSummary(s))}</span>
                            <span>${escapeHtml(s.closedAt ? `${getSaoPauloIsoDate(new Date(s.closedAt))} ${formatTime(s.closedAt)}` : '')}</span>
                          </div>
                          ${
                            hasDiffTotal
                              ? `<div class="report-sale-sub">Recibo integral: R$ ${escapeHtml(formatMoney(s.total))}</div>`
                              : ''
                          }
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>
        `
          : !loading
          ? '<p class="empty-state">Toque em <strong>Aplicar filtros</strong> para carregar o relatório.</p>'
          : ''
      }
    `;
  }

  async function loadCancellationsReport() {
    if (!canAccessAdmin()) return;
    const f = appState.cancellationsFilters;
    if (!f.startDate || !f.endDate) {
      appState.cancellationsError = 'Informe a data inicial e a data final.';
      render();
      return;
    }
    if (f.startDate > f.endDate) {
      appState.cancellationsError = 'A data inicial não pode ser maior que a data final.';
      render();
      return;
    }

    if (typeof store.getCancellationsReport !== 'function') {
      appState.cancellationsLoading = false;
      appState.cancellationsError = '';
      appState.cancellationsIsDemoLocal = true;
      appState.cancellationsData = {
        summary: {
          cancelamento: { quantity: 0, total: 0 },
          desperdicio: { quantity: 0, total: 0 }
        },
        ranking: [],
        cancellations: []
      };
      render();
      return;
    }

    if (!isConnectionReady()) {
      appState.cancellationsError = 'Sem conexão no momento. Aguarde o sinal voltar para consultar os cancelamentos.';
      render();
      return;
    }

    appState.cancellationsLoading = true;
    appState.cancellationsError = '';
    appState.cancellationsIsDemoLocal = false;
    render();
    try {
      const payload = {
        startDate: f.startDate,
        endDate: f.endDate,
        classification: f.classification || 'all',
        ...(f.productId ? { productId: f.productId } : {})
      };
      const data = await store.getCancellationsReport(payload);
      appState.cancellationsData = data;
      appState.cancellationsLoading = false;
      appState.cancellationsError = '';
      render();
    } catch (err) {
      appState.cancellationsLoading = false;
      appState.cancellationsError = err?.message || 'Não foi possível carregar o relatório de desperdícios.';
      showToast(appState.cancellationsError);
      render();
    }
  }

  function getCancellationAccountLabel(entry) {
    if (entry?.customerId || entry?.customerName) {
      return `Balcão: ${entry.customerName || entry.tableName || 'Cliente'}`;
    }
    return entry?.tableName || 'Mesa';
  }

  function renderAdminCancellations() {
    if (!canAccessAdmin()) return '';
    const f = appState.cancellationsFilters;
    const allProducts = [...(appState.data.products || [])].sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
    );
    const data = appState.cancellationsData;
    const loading = appState.cancellationsLoading;
    const wasteSummary = data?.summary?.desperdicio || { quantity: 0, total: 0 };
    const cancelSummary = data?.summary?.cancelamento || { quantity: 0, total: 0 };
    const ranking = data?.ranking || [];
    const cancellations = data?.cancellations || [];

    return `
      <form id="admin-cancellations-form" class="card form-grid">
        <div class="row-between">
          <h3 class="card-title" style="margin:0;">Desperdícios e Cancelamentos</h3>
          ${appState.cancellationsIsDemoLocal ? '<span class="readonly-pill">Demo local</span>' : ''}
        </div>
        <div class="report-presets">
          <button type="button" class="chip-btn" data-cancel-report-preset="today">Hoje</button>
          <button type="button" class="chip-btn" data-cancel-report-preset="7d">7 dias</button>
          <button type="button" class="chip-btn" data-cancel-report-preset="month">Este mês</button>
        </div>
        <div class="report-date-grid">
          <label class="report-field">
            <span>Data inicial</span>
            <input name="startDate" class="input-control" type="date" value="${escapeHtml(f.startDate)}" required />
          </label>
          <label class="report-field">
            <span>Data final</span>
            <input name="endDate" class="input-control" type="date" value="${escapeHtml(f.endDate)}" required />
          </label>
        </div>
        <div class="report-filter-grid">
          <label class="report-field">
            <span>Tipo</span>
            <select name="classification" class="select-control">
              <option value="all" ${f.classification === 'all' ? 'selected' : ''}>Todos</option>
              <option value="desperdicio" ${f.classification === 'desperdicio' ? 'selected' : ''}>Desperdício</option>
              <option value="cancelamento" ${f.classification === 'cancelamento' ? 'selected' : ''}>Cancelamento</option>
            </select>
          </label>
          <label class="report-field">
            <span>Produto</span>
            <select name="productId" class="select-control">
              <option value="">Todos os produtos</option>
              ${allProducts
                .map(
                  (p) => `<option value="${escapeHtml(p.id)}" ${f.productId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
                )
                .join('')}
            </select>
          </label>
        </div>
        <button type="submit" class="btn-primary btn-with-spinner" ${loading ? 'disabled' : ''}>
          ${loading ? '<span class="btn-spinner" aria-hidden="true"></span><span>Consultando...</span>' : 'Aplicar filtros'}
        </button>
      </form>

      ${
        appState.cancellationsError
          ? `
          <div class="retry-banner" role="alert">
            <div class="retry-banner-text">${escapeHtml(appState.cancellationsError)}</div>
          </div>
        `
          : ''
      }

      ${
        data
          ? `
          <div class="stats-grid">
            <div class="stat-box stat-box-waste">
              <div class="stat-label">Total em Desperdício</div>
              <div class="stat-value">R$ ${escapeHtml(formatMoney(wasteSummary.total))}</div>
              <div class="stat-sub">${escapeHtml(wasteSummary.quantity)} un.</div>
            </div>
            <div class="stat-box stat-box-cancel">
              <div class="stat-label">Total em Cancelamentos</div>
              <div class="stat-value">R$ ${escapeHtml(formatMoney(cancelSummary.total))}</div>
              <div class="stat-sub">${escapeHtml(cancelSummary.quantity)} un.</div>
            </div>
          </div>

          ${
            ranking.length > 0
              ? `
              <div class="card">
                <h3 class="card-title">Pratos mais afetados</h3>
                <table class="report-table">
                  <thead>
                    <tr>
                      <th>Prato</th>
                      <th class="num">Qtd</th>
                      <th class="num">Valor perdido</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${ranking
                      .map(
                        (item) => `
                        <tr>
                          <td>${escapeHtml(item.productName)}</td>
                          <td class="num">${escapeHtml(item.quantity)}</td>
                          <td class="num"><strong>R$ ${escapeHtml(formatMoney(item.totalLost))}</strong></td>
                        </tr>
                      `
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            `
              : ''
          }

          <div class="card">
            <h3 class="card-title">Histórico de cancelamentos e desperdícios (${escapeHtml(cancellations.length)})</h3>
            ${
              cancellations.length === 0
                ? '<p class="empty-state" style="padding:12px 0;">Nenhum cancelamento ou desperdício registrado neste filtro.</p>'
                : cancellations
                    .map((c) => {
                      const isWaste = c.classification === 'desperdicio';
                      const stageLabel = CANCEL_STAGE_LABELS[c.originStage] || c.originStage || '';
                      const actorRoleLabel = ROLE_LABELS[c.canceledByRole] || c.canceledByRole || '';
                      const whenLabel = c.createdAt
                        ? `${getSaoPauloIsoDate(new Date(c.createdAt))} ${formatTime(c.createdAt)}`
                        : '';
                      return `
                        <div class="cancel-log-row ${isWaste ? 'waste' : 'cancel'}">
                          <div class="row-between cancel-log-top">
                            <span class="cancel-log-badge ${isWaste ? 'waste' : 'cancel'}">
                              ${isWaste ? 'Desperdício' : 'Cancelamento'}
                            </span>
                            <span class="cancel-log-time">${escapeHtml(whenLabel)}</span>
                          </div>
                          <div class="row-between cancel-log-main">
                            <strong>${escapeHtml(c.quantity)}x ${escapeHtml(c.productName)}</strong>
                            <strong class="cancel-log-loss">R$ ${escapeHtml(formatMoney(c.totalLost))}</strong>
                          </div>
                          <div class="cancel-log-meta">
                            <span>${escapeHtml(getCancellationAccountLabel(c))}</span>
                            <span>Estágio: <strong>${escapeHtml(stageLabel)}</strong></span>
                            <span>${c.stockRestored ? 'Estoque reposto' : 'Sem reposição'}</span>
                          </div>
                          <div class="cancel-log-reason">
                            <strong>Justificativa:</strong> ${escapeHtml(c.reason)}
                          </div>
                          <div class="cancel-log-actor">
                            Cancelado por: <strong>${escapeHtml(c.canceledByName || 'Operador')}</strong>${
                              actorRoleLabel ? ` (${escapeHtml(actorRoleLabel)})` : ''
                            }
                          </div>
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>
        `
          : !loading
          ? '<p class="empty-state">Toque em <strong>Aplicar filtros</strong> para consultar cancelamentos e desperdícios.</p>'
          : ''
      }
    `;
  }

  function renderAdmin() {
    const products = (appState.data.products || []).filter(
      (p) => appState.adminCategoryFilter === 'all' || p.category === appState.adminCategoryFilter
    );
    const tables = [...(appState.data.tables || [])].sort((a, b) => (a.number || 0) - (b.number || 0));

    return `
      <div class="topbar">
        <span class="sync-badge">${escapeHtml(formatUserBadge(appState.user))}</span>
        <h1 class="topbar-title">Gestão</h1>
        <button type="button" class="btn-back" data-action="logout">Sair</button>
      </div>
      <div class="screen-body">
        <div class="category-tabs">
          <button type="button" class="cat-tab ${appState.adminTab === 'reports' ? 'active' : ''}" data-admin-tab="reports">📊 Relatórios</button>
          <button type="button" class="cat-tab ${appState.adminTab === 'cancellations' ? 'active' : ''}" data-admin-tab="cancellations">⚠️ Desperdícios</button>
          <button type="button" class="cat-tab ${appState.adminTab === 'products' ? 'active' : ''}" data-admin-tab="products">Produtos & Peixes</button>
          <button type="button" class="cat-tab ${appState.adminTab === 'tables' ? 'active' : ''}" data-admin-tab="tables">Mesas</button>
          <button type="button" class="cat-tab ${appState.adminTab === 'users' ? 'active' : ''}" data-admin-tab="users">Equipe & Papéis</button>
        </div>

        ${appState.adminTab === 'reports' ? renderAdminReports() : ''}
        ${appState.adminTab === 'cancellations' ? renderAdminCancellations() : ''}

        ${
          appState.adminTab === 'products'
            ? `
            <form id="add-product-form" class="card form-grid">
              <h3 class="card-title" style="margin:0;">+ Novo produto / Peixe do dia</h3>
              <select name="category" class="select-control">
                ${CATEGORIES.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label)}</option>`).join('')}
              </select>
              <input name="name" class="input-control" type="text" placeholder="Nome (ex: Robalo grelhado, Peixe 5)" required />
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
                <input name="price" class="input-control" type="number" step="0.01" min="0" placeholder="Preço (R$)" required />
                <input name="stock" class="input-control" type="number" min="0" placeholder="Qtd (opcional)" />
              </div>
              <button type="submit" class="btn-primary">Cadastrar produto</button>
            </form>

            <div class="category-tabs">
              <button type="button" class="cat-tab ${appState.adminCategoryFilter === 'all' ? 'active' : ''}" data-admin-cat="all">Todos</button>
              ${CATEGORIES.map(
                (c) => `
                  <button type="button" class="cat-tab ${appState.adminCategoryFilter === c.id ? 'active' : ''}" data-admin-cat="${escapeHtml(c.id)}">
                    ${escapeHtml(c.label)}
                  </button>
                `
              ).join('')}
            </div>

            ${products
              .map((p) => {
                const isEditing = appState.editingProductId === p.id;
                if (isEditing) {
                  return `
                    <form class="card form-grid" data-edit-product-form="${escapeHtml(p.id)}">
                      <input name="name" class="input-control" value="${escapeHtml(p.name)}" required />
                      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
                        <input name="price" class="input-control" type="number" step="0.01" min="0" value="${escapeHtml(p.price)}" required />
                        <input name="stock" class="input-control" type="number" min="0" placeholder="Ilimitado" value="${escapeHtml(p.stock ?? '')}" />
                      </div>
                      <div style="display:flex; gap:8px;">
                        <button type="submit" class="btn-primary">Salvar</button>
                        <button type="button" class="btn-secondary" data-cancel-edit="1">Cancelar</button>
                      </div>
                    </form>
                  `;
                }
                return `
                  <div class="card">
                    <div class="row-between">
                      <div>
                        <strong>${escapeHtml(p.name)}</strong>
                        <div style="font-size:0.84rem; color:var(--muted);">
                          R$ ${escapeHtml(formatMoney(p.price))} • ${escapeHtml(p.category)}${typeof p.stock === 'number' ? ` • Estoque: ${escapeHtml(p.stock)}` : ''}
                        </div>
                      </div>
                      <div style="display:flex; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
                        <button type="button" class="chip-btn" data-toggle-avail="${escapeHtml(p.id)}">
                          ${p.available ? '✅ Ativo' : '⛔ Esgotado'}
                        </button>
                        <button type="button" class="chip-btn" data-start-edit="${escapeHtml(p.id)}">Editar</button>
                        <button type="button" class="chip-btn" data-delete-product="${escapeHtml(p.id)}">Excluir</button>
                      </div>
                    </div>
                  </div>
                `;
              })
              .join('')}
          `
            : ''
        }

        ${
          appState.adminTab === 'tables'
            ? `
            <form id="add-table-form" class="card form-grid">
              <h3 class="card-title" style="margin:0;">Adicionar mesa</h3>
              <input name="name" class="input-control" type="text" placeholder="Ex: Mesa ${escapeHtml(tables.length + 1)} (ou Guarda-sol 1)" />
              <button type="submit" class="btn-primary">+ Adicionar mesa</button>
            </form>
            ${tables
              .map(
                (t) => `
                <div class="card row-between">
                  <span><strong>${escapeHtml(t.name)}</strong> (${t.status === 'occupied' ? 'Ocupado' : 'Livre'})</span>
                  <button type="button" class="chip-btn" data-delete-table="${escapeHtml(t.id)}" ${t.status === 'occupied' ? 'disabled' : ''}>
                    Remover
                  </button>
                </div>
              `
              )
              .join('')}
          `
            : ''
        }

        ${
          appState.adminTab === 'users'
            ? `
            <div class="card">
              <h3 class="card-title">Equipe e papéis de acesso</h3>
              ${
                (appState.data.users || []).length === 0
                  ? '<p class="empty-state" style="padding:12px 0;">Nenhum membro cadastrado.</p>'
                  : (appState.data.users || [])
                      .map((u) => {
                        const isSelf = u.id === appState.user?.id;
                        const roleLabel = ROLE_LABELS[u.role] || u.role || '';
                        const isActive = u.active !== false;
                        if (isSupabaseDriver) {
                          return `
                            <form class="team-member-card" data-user-role-form="${escapeHtml(u.id)}">
                              <div class="row-between">
                                <div>
                                  <strong>${escapeHtml(u.name || u.login)}</strong>${isSelf ? ' <span class="team-self">(Você)</span>' : ''}
                                  <div class="team-login">@${escapeHtml(u.login)}</div>
                                </div>
                                <span class="role-badge">${escapeHtml(roleLabel)}</span>
                              </div>
                              <div class="team-member-controls">
                                <select name="role" class="select-control" ${isSelf ? 'disabled' : ''}>
                                  ${VALID_ROLES.map(
                                    (r) => `<option value="${escapeHtml(r)}" ${u.role === r ? 'selected' : ''}>${escapeHtml(ROLE_LABELS[r])}</option>`
                                  ).join('')}
                                </select>
                                <label class="team-active-toggle">
                                  <input type="checkbox" name="active" ${isActive ? 'checked' : ''} ${isSelf ? 'disabled' : ''} />
                                  <span>Ativo</span>
                                </label>
                                <button type="submit" class="chip-btn" ${isSelf ? 'disabled' : ''}>Salvar</button>
                              </div>
                            </form>
                          `;
                        }
                        return `
                          <form class="team-member-card" data-user-pass-form="${escapeHtml(u.id)}">
                            <div class="row-between">
                              <div>
                                <strong>${escapeHtml(u.name || u.login)}</strong>${isSelf ? ' <span class="team-self">(Você)</span>' : ''}
                                <div class="team-login">@${escapeHtml(u.login)}</div>
                              </div>
                              <span class="role-badge">${escapeHtml(roleLabel)}</span>
                            </div>
                            <div class="team-member-controls">
                              <input name="password" class="input-control" type="password" placeholder="Nova senha" style="height:38px;" required />
                              <button type="submit" class="chip-btn">Atualizar senha</button>
                            </div>
                          </form>
                        `;
                      })
                      .join('')
              }
            </div>
          `
            : ''
        }
      </div>
    `;
  }

  function renderBottomNav() {
    const role = getUserRole();
    if (!role) return '';
    const activeKitchenCount = (appState.data.orders || []).filter(
      (o) => orderHasKitchenItems(o) && (o.kitchenStatus === 'pending' || o.kitchenStatus === 'preparing')
    ).length;
    const readyKitchenCount = getReadyKitchenOrders().length;

    const openCustomersCount = getOpenCustomerAccounts().length;
    const tabs = [];
    if (role !== 'cozinha') {
      tabs.push({ id: 'tables', label: 'Mesas', icon: '🪑' });
      tabs.push({ id: 'customers', label: 'Clientes', icon: '👤', badge: openCustomersCount });
    }
    if (canDeliverOrder(role)) {
      tabs.push({
        id: 'ready',
        label: 'Prontos',
        icon: '🛎️',
        badge: readyKitchenCount,
        badgeClass: 'nav-badge-ready'
      });
    }
    tabs.push({ id: 'kitchen', label: 'Cozinha', icon: '🍳', badge: activeKitchenCount });
    if (role === 'caixa' || role === 'admin') {
      tabs.push({ id: 'cashier', label: 'Caixa', icon: '💵' });
    }
    if (role === 'admin') {
      tabs.push({ id: 'admin', label: 'Gestão', icon: '⚙️' });
    }

    let activeGroup = appState.screen;
    if (appState.screen === 'checkout' && appState.checkoutReturnScreen === 'cashier' && canAccessCashier(role)) {
      activeGroup = 'cashier';
    } else if (['table-detail', 'categories', 'items', 'summary', 'checkout'].includes(appState.screen)) {
      activeGroup = appState.selectedCustomerId ? 'customers' : 'tables';
    }

    return `
      <nav class="bottom-nav ${tabs.length >= 6 ? 'bottom-nav-compact' : ''}">
        ${tabs
          .map(
            (t) => `
            <button type="button" class="nav-item ${activeGroup === t.id ? 'active' : ''}" data-nav="${escapeHtml(t.id)}">
              <span>${escapeHtml(t.icon)}</span>
              <span>${escapeHtml(t.label)}</span>
              ${t.badge ? `<span class="nav-badge ${t.badgeClass || ''}">${escapeHtml(t.badge)}</span>` : ''}
            </button>
          `
          )
          .join('')}
      </nav>
    `;
  }

  function render() {
    const root = document.getElementById('app');
    if (!root) return;

    enforceScreenAccess();

    if (!appState.user) {
      root.classList.remove('kds-wide');
      root.innerHTML = renderLogin();
      return;
    }

    root.classList.toggle('kds-wide', appState.screen === 'kitchen');

    let html = '';
    switch (appState.screen) {
      case 'tables':
        html = renderTables();
        break;
      case 'customers':
        html = renderCustomers();
        break;
      case 'table-detail':
        html = renderTableDetails();
        break;
      case 'categories':
        html = renderCategories();
        break;
      case 'items':
        html = renderItems();
        break;
      case 'summary':
        html = renderSummary();
        break;
      case 'ready':
        html = renderReady();
        break;
      case 'kitchen':
        html = renderKitchen();
        break;
      case 'checkout':
        html = renderCheckout();
        break;
      case 'cashier':
        html = renderCashier();
        break;
      case 'admin':
        html = renderAdmin();
        break;
      default:
        appState.screen = getDefaultScreenForRole(getUserRole());
        root.classList.toggle('kds-wide', appState.screen === 'kitchen');
        html = appState.screen === 'kitchen' ? renderKitchen() : renderTables();
    }

    root.innerHTML = `${renderConnectionBar()}${html}${renderBottomNav()}${renderCloseShiftModal()}${renderConfirmModal()}${renderCancelDishModal()}`;
  }

  // Event delegation
  document.addEventListener('click', async (event) => {
    if (event.target?.dataset?.action === 'close-shift-backdrop') {
      if (!appState.closingShift) {
        appState.closeShiftModalOpen = false;
        appState.closeShiftError = '';
        render();
      }
      return;
    }

    if (event.target?.dataset?.action === 'confirm-modal-backdrop') {
      closeConfirmModal();
      return;
    }

    if (event.target?.dataset?.action === 'cancel-dish-backdrop') {
      closeCancelDishModal();
      return;
    }

    const target = event.target.closest('button, [data-nav]');
    if (!target) return;

    try {
      if (target.dataset.action === 'cancel-dish-back') {
        closeCancelDishModal();
        return;
      }

      if (target.dataset.cancelQtyDelta) {
        const modal = appState.cancelDishModal;
        if (!modal || modal.busy) return;
        const delta = Number(target.dataset.cancelQtyDelta || 0);
        const nextQty = Math.min(modal.maxQty, Math.max(1, modal.quantity + delta));
        if (nextQty !== modal.quantity) {
          modal.quantity = nextQty;
          modal.idempotencyKey = null;
          modal.error = '';
          render();
        }
        return;
      }

      if (target.dataset.cancelChip) {
        const modal = appState.cancelDishModal;
        if (!modal || modal.busy) return;
        modal.reason = target.dataset.cancelChip;
        modal.idempotencyKey = null;
        modal.error = '';
        render();
        return;
      }

      if (target.dataset.action === 'cancel-dish-confirm') {
        const modal = appState.cancelDishModal;
        if (!modal || modal.busy) return;
        const trimmedReason = String(modal.reason || '').trim();
        if (countUnicodeChars(trimmedReason) < 3) {
          modal.error = 'Informe uma justificativa com pelo menos 3 caracteres.';
          render();
          return;
        }
        if (!isConnectionReady()) {
          modal.error = 'Sem conexão no momento. Aguarde o sinal voltar para confirmar o cancelamento.';
          showToast('Reconectando... Aguarde o sinal voltar.');
          render();
          return;
        }
        if (!modal.idempotencyKey) {
          modal.idempotencyKey = generateIdempotencyKey();
        }
        modal.busy = true;
        modal.error = '';
        render();
        try {
          if (typeof store.cancelDishItem !== 'function') {
            throw new Error('Cancelamento de prato com justificativa disponível somente no modo Supabase.');
          }
          const result = await store.cancelDishItem({
            orderId: modal.orderId,
            productId: modal.productId,
            quantity: modal.quantity,
            reason: trimmedReason,
            forceWaste: Boolean(modal.forceWaste),
            idempotencyKey: modal.idempotencyKey
          });
          const effectiveClass = result?.cancellation?.classification || getCancelDishClassification(modal.originStage, modal.forceWaste);
          const classLabel = effectiveClass === 'desperdicio' ? 'Desperdício' : 'Cancelamento';
          const canceledName = modal.productName;
          const canceledQty = modal.quantity;
          appState.cancelDishModal = null;
          showToast(`${canceledQty}x ${canceledName} cancelado (${classLabel}) e descontado da comanda.`);
          await refreshState();
        } catch (err) {
          if (appState.cancelDishModal === modal) {
            modal.busy = false;
            modal.error = err?.message || 'Não foi possível cancelar o prato. Tente novamente.';
            showToast(modal.error);
            render();
          }
        }
        return;
      }

      if (target.dataset.cancelDishOrder) {
        if (!canCancelDishItem()) {
          showToast('Acesso não permitido para cancelar pratos.');
          return;
        }
        const orderId = target.dataset.cancelDishOrder;
        const productId = target.dataset.cancelDishProduct;
        const order = (appState.data.orders || []).find((o) => o.id === orderId && o.billStatus === 'open');
        const item = (order?.items || []).find((i) => i.productId === productId);
        if (!order || !item) {
          showToast('Prato não encontrado no pedido.');
          return;
        }
        showCancelDishModal({ order, item });
        return;
      }
      if (target.dataset.action === 'confirm-modal-cancel') {
        closeConfirmModal();
        return;
      }

      if (target.dataset.action === 'confirm-modal-accept') {
        const modal = appState.confirmModal;
        if (!modal || modal.busy) return;
        if (!isConnectionReady()) {
          modal.error = 'Sem conexão no momento. Aguarde o sinal voltar para confirmar.';
          showToast('Reconectando... Aguarde o sinal voltar.');
          render();
          return;
        }
        modal.busy = true;
        modal.error = '';
        render();
        try {
          if (modal.onConfirm) {
            await modal.onConfirm(modal.reasonValue || '');
          }
          appState.confirmModal = null;
          render();
        } catch (err) {
          if (appState.confirmModal === modal) {
            modal.busy = false;
            modal.error = err?.message || 'Não foi possível concluir a operação. Tente novamente.';
            showToast(modal.error);
            render();
          }
        }
        return;
      }

      if (target.dataset.removeOrderItem) {
        if (!canRemoveOrderItem()) {
          showToast('Acesso não permitido para remover itens da comanda.');
          return;
        }
        const orderId = target.dataset.removeOrderItem;
        const productId = target.dataset.removeProductId;
        const order = (appState.data.orders || []).find((o) => o.id === orderId && o.billStatus === 'open');
        const item = (order?.items || []).find((i) => i.productId === productId);
        if (!order || !item) {
          showToast('Item não encontrado na comanda.');
          return;
        }
        if (isKitchenItem(item) && order.kitchenStatus !== 'not_required') {
          showCancelDishModal({ order, item });
          return;
        }
        const currentQty = Number(item.qty || 0);
        const remainingQty = currentQty - 1;
        const totalUnitsInOrder = (order.items || []).reduce((sum, i) => sum + Number(i.qty || 0), 0);
        const isLastUnitOfOrder = totalUnitsInOrder <= 1;
        const idempotencyKey = generateIdempotencyKey();

        const title = isLastUnitOfOrder
          ? 'Cancelar última unidade?'
          : remainingQty > 0
          ? 'Remover 1 unidade?'
          : 'Remover última unidade do item?';
        const message =
          remainingQty > 0
            ? `Remover 1x ${item.name}? Restarão ${remainingQty}.`
            : isLastUnitOfOrder
            ? `Remover a última unidade de ${item.name}? O pedido será cancelado automaticamente.`
            : `Remover a última unidade de ${item.name}?`;

        showConfirmModal({
          title,
          message,
          details: `${getOrderAccountLabel(order)} • R$ ${formatMoney(item.price)} por unidade`,
          confirmLabel: 'Sim',
          cancelLabel: 'Não',
          danger: true,
          showReasonInput: isLastUnitOfOrder,
          reasonPlaceholder: 'Motivo do cancelamento (opcional)',
          onConfirm: async (reason) => {
            if (typeof store.removeOrderItemUnit !== 'function') {
              throw new Error('Remoção unitária disponível somente no modo Supabase.');
            }
            await store.removeOrderItemUnit({
              orderId: order.id,
              productId: item.productId,
              idempotencyKey,
              reason: String(reason || '').trim()
            });
            showToast(
              isLastUnitOfOrder
                ? 'Última unidade removida e pedido cancelado.'
                : `1x ${item.name} removido da comanda.`
            );
            await refreshState();
          }
        });
        return;
      }

      if (target.dataset.action === 'toggle-kitchen-alerts') {
        if (!canUpdateKitchenStatus()) return;
        if (isKitchenAlertsActive()) {
          saveKitchenAlertsPreference(false);
          showToast('Notificações e som da cozinha desativados.');
          render();
          return;
        }
        playNewKitchenOrderTone();
        if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
          let perm = Notification.permission;
          if (perm === 'default') {
            try {
              perm = await Notification.requestPermission();
            } catch {
              perm = Notification.permission;
            }
          }
          saveKitchenAlertsPreference(true);
          if (perm === 'granted') {
            showToast('Notificações e som da cozinha ativados!');
          } else if (perm === 'denied') {
            showToast('Notificações bloqueadas no navegador. Alerta sonoro e vibração ativados na cozinha.');
          } else {
            showToast('Alerta sonoro e visual ativado na cozinha.');
          }
        } else {
          saveKitchenAlertsPreference(true);
          showToast('Alerta sonoro e visual ativado na cozinha.');
        }
        render();
        return;
      }
      if (target.dataset.action === 'logout') {
        if (typeof store.logout === 'function') {
          await store.logout().catch(() => {});
        }
        resetSession();
        appState.loginDraft = '';
        appState.loginError = '';
        render();
        return;
      }

      if (target.dataset.nav) {
        if (appState.submittingOrder || appState.submittingCheckout) return;
        const nextScreen = target.dataset.nav;
        if (!canAccessScreen(nextScreen)) {
          showToast('Acesso não permitido para o seu perfil.');
          return;
        }
        if (nextScreen === 'checkout') {
          appState.checkoutReturnScreen = appState.screen === 'cashier' ? 'cashier' : 'table-detail';
          appState.checkoutError = '';
          const accountKey = getActiveAccountKey();
          if (!restoreCheckoutState(accountKey)) {
            appState.checkoutPayments = [];
            appState.checkoutIdempotencyKey = null;
          }
          syncDraftPaymentAmountForAccount(getActiveAccount());
        }
        appState.screen = nextScreen;
        render();
        if (nextScreen === 'admin' && appState.adminTab === 'reports' && !appState.reportData && !appState.reportLoading) {
          loadAdminReport();
        }
        return;
      }

      if (target.dataset.checkoutTable) {
        if (appState.submittingCheckout) return;
        if (!canCloseTable()) {
          showToast('Acesso restrito ao caixa ou administração.');
          return;
        }
        const tableId = target.dataset.checkoutTable;
        const nextKey = `table:${tableId}`;
        if (getActiveAccountKey() !== nextKey) {
          clearCheckoutState();
        }
        appState.selectedCustomerId = null;
        appState.selectedTableId = tableId;
        appState.checkoutReturnScreen = 'cashier';
        appState.checkoutError = '';
        restoreCheckoutState(nextKey);
        syncDraftPaymentAmountForAccount(getActiveAccount());
        appState.screen = 'checkout';
        render();
        return;
      }

      if (target.dataset.checkoutCustomer) {
        if (appState.submittingCheckout) return;
        if (!canCloseTable()) {
          showToast('Acesso restrito ao caixa ou administração.');
          return;
        }
        const customerId = target.dataset.checkoutCustomer;
        const nextKey = `customer:${customerId}`;
        if (getActiveAccountKey() !== nextKey) {
          clearCheckoutState();
        }
        appState.selectedTableId = null;
        appState.selectedCustomerId = customerId;
        appState.checkoutReturnScreen = 'cashier';
        appState.checkoutError = '';
        restoreCheckoutState(nextKey);
        syncDraftPaymentAmountForAccount(getActiveAccount());
        appState.screen = 'checkout';
        render();
        return;
      }

      if (target.dataset.openTable) {
        if (appState.submittingOrder || appState.submittingCheckout) return;
        if (!canCreateOrder()) {
          showToast('Acesso não permitido para o seu perfil.');
          return;
        }
        const tableId = target.dataset.openTable;
        const table = getTableById(tableId);
        const nextKey = `table:${tableId}`;
        const sameAccount = getActiveAccountKey() === nextKey;
        appState.selectedCustomerId = null;
        appState.selectedTableId = tableId;
        if (!sameAccount) {
          if (!restoreDraftForAccount(nextKey)) {
            clearDraft();
          }
        }
        if (table && table.status === 'occupied') {
          appState.screen = 'table-detail';
        } else {
          appState.screen = 'categories';
        }
        render();
        return;
      }

      if (target.dataset.openCustomer) {
        if (appState.submittingOrder || appState.submittingCheckout) return;
        if (!canCreateOrder()) {
          showToast('Acesso não permitido para o seu perfil.');
          return;
        }
        const customerId = target.dataset.openCustomer;
        const nextKey = `customer:${customerId}`;
        const sameAccount = getActiveAccountKey() === nextKey;
        appState.selectedTableId = null;
        appState.selectedCustomerId = customerId;
        if (!sameAccount) {
          if (!restoreDraftForAccount(nextKey)) {
            clearDraft();
          }
        }
        const account = getActiveAccount();
        if (account && (account.isOpen || !account.active)) {
          appState.screen = 'table-detail';
        } else {
          appState.screen = 'categories';
        }
        render();
        return;
      }

      if (target.dataset.action === 'new-order-for-table') {
        if (appState.submittingOrder) return;
        if (!canCreateOrder()) {
          showToast('Acesso não permitido para o seu perfil.');
          return;
        }
        const account = getActiveAccount();
        if (!account || !account.active) {
          showToast('Cliente inativo. Apenas quitação do saldo pendente é permitida.');
          return;
        }
        if (!restoreDraftForAccount(getActiveAccountKey())) {
          clearDraft();
        }
        appState.screen = 'categories';
        render();
        return;
      }

      if (target.dataset.action === 'back-from-categories') {
        const account = getActiveAccount();
        if (account && account.isOpen) {
          appState.screen = 'table-detail';
        } else {
          appState.screen = account?.type === 'customer' ? 'customers' : 'tables';
        }
        render();
        return;
      }

      if (target.dataset.action === 'clear-customer-search') {
        appState.customerSearchQuery = '';
        const input = document.getElementById('customer-search-input');
        if (input) {
          input.value = '';
          input.focus();
        }
        const clearBtn = document.getElementById('customer-search-clear');
        if (clearBtn) clearBtn.classList.add('hidden');
        const container = document.getElementById('customer-list-results');
        if (container) {
          container.innerHTML = renderCustomerListResults();
        } else {
          render();
        }
        return;
      }

      if (target.dataset.action === 'clear-menu-search') {
        appState.menuSearchQuery = '';
        const input = document.getElementById('menu-search-input');
        if (input) {
          input.value = '';
          input.focus();
        }
        const clearBtn = document.getElementById('menu-search-clear');
        if (clearBtn) clearBtn.classList.add('hidden');
        const container = document.getElementById('menu-search-results');
        if (container) {
          container.innerHTML = appState.screen === 'categories' ? renderCategoriesResults() : renderItemsResults();
        } else {
          render();
        }
        return;
      }

      if (target.dataset.action === 'toggle-ready-alerts') {
        if (!canReceiveReadyAlerts()) return;
        if (isReadyAlertsActive()) {
          saveReadyAlertsPreference(false);
          showToast('Alertas de pedido pronto desativados.');
          render();
          return;
        }
        playKitchenBeep();
        if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
          let perm = Notification.permission;
          if (perm === 'default') {
            try {
              perm = await Notification.requestPermission();
            } catch {
              perm = Notification.permission;
            }
          }
          if (perm === 'granted') {
            saveReadyAlertsPreference(true);
            showToast('Alertas ativados! Você será avisado quando um prato ficar pronto.');
          } else if (perm === 'denied') {
            saveReadyAlertsPreference(true);
            showToast('Notificações do navegador bloqueadas. Alertas sonoros e vibração ativados no app.');
          } else {
            saveReadyAlertsPreference(true);
            showToast('Alertas sonoros e visuais ativados.');
          }
        } else {
          saveReadyAlertsPreference(true);
          showToast('Alertas sonoros e visuais ativados.');
        }
        render();
        return;
      }

      if (target.dataset.deliverOrder) {
        if (!canDeliverOrder()) {
          showToast('Acesso não permitido para confirmar entrega.');
          return;
        }
        if (!isConnectionReady()) {
          showToast('Reconectando... Aguarde o sinal voltar.');
          return;
        }
        const orderId = target.dataset.deliverOrder;
        if (appState.advancingOrderIds.has(orderId)) return;
        appState.advancingOrderIds.add(orderId);
        render();
        try {
          await store.updateOrderStatus(orderId, 'delivered');
          appState.advancingOrderIds.delete(orderId);
          showToast('Pedido marcado como entregue!');
          await refreshState();
        } catch (err) {
          appState.advancingOrderIds.delete(orderId);
          showToast(err?.message || 'Não foi possível confirmar a entrega.');
          render();
        }
        return;
      }

      if (target.dataset.selectCategory) {
        if (!canCreateOrder()) return;
        appState.selectedCategory = target.dataset.selectCategory;
        appState.screen = 'items';
        render();
        return;
      }

      if (target.dataset.qtyPlus) {
        if (!canCreateOrder()) return;
        adjustDraftQty(target.dataset.qtyPlus, 1);
        return;
      }

      if (target.dataset.qtyMinus) {
        if (!canCreateOrder()) return;
        adjustDraftQty(target.dataset.qtyMinus, -1);
        return;
      }

      if (target.dataset.action === 'submit-order') {
        if (appState.submittingOrder) return;
        if (!canCreateOrder()) {
          showToast('Acesso não permitido para o seu perfil.');
          return;
        }
        const account = getActiveAccount();
        const { items } = getDraftTotals();
        if (items.length === 0 || !account) return;
        if (!account.active) {
          showToast('Cliente inativo. Não é possível abrir novos pedidos.');
          return;
        }
        if (!appState.orderIdempotencyKey) {
          appState.orderIdempotencyKey = generateIdempotencyKey();
          persistDraft();
        }
        if (!isConnectionReady()) {
          appState.orderError = 'Sem conexão no momento. Seus itens estão salvos — tente novamente quando o sinal voltar.';
          showToast('Reconectando... Aguarde o sinal voltar.');
          render();
          return;
        }
        appState.submittingOrder = true;
        appState.orderError = '';
        render();
        try {
          const payload = {
            ...(account.type === 'customer' ? { customerId: account.id } : { tableId: account.id }),
            items: items.map((i) => ({ productId: i.product.id, qty: i.qty })),
            note: appState.draftNote,
            attendant: appState.user.name,
            idempotencyKey: appState.orderIdempotencyKey
          };
          const created = await store.createOrder(payload);
          const createdOrder = created?.order;
          const goesToKitchen = createdOrder ? orderHasKitchenItems(createdOrder) : items.some((i) => isKitchenItem(i.product));
          const returnScreen = account.type === 'customer' ? 'customers' : 'tables';
          clearDraft();
          appState.screen = returnScreen;
          showToast(goesToKitchen ? 'Pedido enviado para a cozinha!' : 'Pedido registrado na comanda!');
          await refreshState();
        } catch (err) {
          appState.submittingOrder = false;
          if (!isSupabaseDriver && navigator.onLine === false) {
            setConnectionStatus('offline', { silent: true });
          }
          appState.orderError =
            navigator.onLine === false
              ? 'Sem conexão. Seus itens continuam salvos — tente novamente quando o sinal voltar.'
              : err?.message || 'Não foi possível enviar o pedido. Tente novamente.';
          showToast(appState.orderError);
          render();
        }
        return;
      }

      if (target.dataset.kitchenTab) {
        appState.kitchenTab = target.dataset.kitchenTab;
        render();
        return;
      }

      if (target.dataset.action === 'toggle-sound') {
        if (!canUpdateKitchenStatus()) return;
        appState.kitchenSound = !appState.kitchenSound;
        if (appState.kitchenSound) playKitchenBeep();
        render();
        return;
      }

      if (target.dataset.kitchenAdvance) {
        if (!canUpdateKitchenStatus()) {
          showToast('Apenas a cozinha ou administração podem atualizar o preparo.');
          return;
        }
        if (!isConnectionReady()) {
          showToast('Reconectando... Aguarde o sinal voltar.');
          return;
        }
        const orderId = target.dataset.kitchenAdvance;
        if (appState.advancingOrderIds.has(orderId)) return;
        appState.advancingOrderIds.add(orderId);
        render();
        try {
          await store.updateOrderStatus(orderId, target.dataset.nextStatus);
          appState.advancingOrderIds.delete(orderId);
          await refreshState();
        } catch (err) {
          appState.advancingOrderIds.delete(orderId);
          showToast(err?.message || 'Não foi possível atualizar o pedido.');
          render();
        }
        return;
      }

      if (target.dataset.payMethod) {
        if (appState.submittingCheckout || !canCloseTable()) return;
        const nextMethod = target.dataset.payMethod;
        if (['pix', 'dinheiro', 'cartao'].includes(nextMethod)) {
          appState.paymentMethod = nextMethod;
          appState.checkoutError = '';
          if (appState.draftPaymentAmount === '') {
            syncDraftPaymentAmountForAccount(getActiveAccount());
          }
        }
        render();
        return;
      }

      if (target.dataset.action === 'add-payment') {
        if (appState.submittingCheckout || !canCloseTable()) return;
        const account = getActiveAccount();
        if (!account) return;
        const inputEl = document.getElementById('payment-amount-input');
        const rawAmount = inputEl ? inputEl.value : appState.draftPaymentAmount;
        const parsed = parsePaymentInputReais(rawAmount);
        if (parsed === null) {
          showToast('Informe um valor positivo com até duas casas decimais.');
          return;
        }
        const nextPayments = [
          ...appState.checkoutPayments,
          { id: generateIdempotencyKey(), method: appState.paymentMethod, amountPaid: parsed }
        ];
        const nextSummary = computeCheckoutSummary(account.total, nextPayments);
        if (nextSummary.digitalExcessCents > 0) {
          showToast('Pix/Cartão não pode exceder o total da conta.');
          return;
        }
        appState.checkoutPayments = nextPayments;
        appState.checkoutIdempotencyKey = null;
        appState.checkoutError = '';
        appState.draftPaymentAmount = nextSummary.remainingCents > 0 ? (nextSummary.remainingCents / 100).toFixed(2) : '';
        persistCheckoutState();
        render();
        return;
      }

      if (target.dataset.removePayment) {
        if (appState.submittingCheckout || !canCloseTable()) return;
        const paymentId = target.dataset.removePayment;
        appState.checkoutPayments = appState.checkoutPayments.filter((p) => p.id !== paymentId);
        appState.checkoutIdempotencyKey = null;
        appState.checkoutError = '';
        syncDraftPaymentAmountForAccount(getActiveAccount());
        persistCheckoutState();
        render();
        return;
      }

      if (target.dataset.action === 'confirm-checkout') {
        if (appState.submittingCheckout) return;
        if (!canCloseTable()) {
          showToast('Acesso restrito ao caixa ou administração.');
          return;
        }
        const account = getActiveAccount();
        if (!account) return;
        const summary = computeCheckoutSummary(account.total, appState.checkoutPayments);
        if (!summary.canConfirm) {
          showToast(
            summary.digitalExcessCents > 0
              ? 'Pix/Cartão excede o total da conta.'
              : 'Informe o valor total da conta antes de confirmar.'
          );
          render();
          return;
        }
        if (!appState.checkoutIdempotencyKey) {
          appState.checkoutIdempotencyKey = generateIdempotencyKey();
          persistCheckoutState();
        }
        if (!isConnectionReady()) {
          appState.checkoutError = 'Sem conexão no momento. Aguarde o sinal voltar e toque em Tentar novamente.';
          showToast('Reconectando... Aguarde o sinal voltar.');
          render();
          return;
        }
        appState.submittingCheckout = true;
        appState.checkoutError = '';
        render();
        try {
          const paymentsPayload = appState.checkoutPayments.map((p) => ({
            method: p.method,
            amountPaid: p.amountPaid
          }));
          if (typeof store.closeAccount === 'function') {
            await store.closeAccount({
              ...(account.type === 'customer' ? { customerId: account.id } : { tableId: account.id }),
              payments: paymentsPayload,
              idempotencyKey: appState.checkoutIdempotencyKey
            });
          } else {
            if (account.type !== 'table') {
              throw new Error('Fechamento de conta de balcão disponível somente no modo Supabase.');
            }
            const distinctMethods = new Set(paymentsPayload.map((p) => p.method));
            if (distinctMethods.size > 1) {
              throw new Error('Pagamento misto disponível somente no modo Supabase.');
            }
            await store.closeTable(account.id, paymentsPayload[0].method, appState.checkoutIdempotencyKey);
          }
          const wasCustomer = account.type === 'customer';
          clearCheckoutState();
          appState.selectedTableId = null;
          appState.selectedCustomerId = null;
          appState.screen =
            appState.checkoutReturnScreen === 'cashier' && canAccessCashier()
              ? 'cashier'
              : wasCustomer
              ? 'customers'
              : 'tables';
          showToast(wasCustomer ? 'Conta do balcão fechada!' : 'Conta fechada e mesa liberada!');
          await refreshState();
        } catch (err) {
          appState.submittingCheckout = false;
          if (!isSupabaseDriver && navigator.onLine === false) {
            setConnectionStatus('offline', { silent: true });
          }
          appState.checkoutError =
            navigator.onLine === false
              ? 'Sem conexão. Aguarde o sinal voltar e toque em Tentar novamente.'
              : err?.message || 'Não foi possível fechar a conta. Tente novamente.';
          showToast(appState.checkoutError);
          render();
        }
        return;
      }

      if (target.dataset.action === 'open-close-shift-modal') {
        if (!canCloseShift()) {
          showToast('Apenas a administração pode encerrar o turno.');
          return;
        }
        const currentShiftId = appState.data.shift?.id || null;
        if (appState.closeShiftTargetId !== currentShiftId) {
          appState.closeShiftTargetId = currentShiftId;
          appState.closeShiftIdempotencyKey = null;
        }
        appState.closeShiftError = '';
        appState.closeShiftModalOpen = true;
        render();
        return;
      }

      if (target.dataset.action === 'cancel-close-shift') {
        if (appState.closingShift) return;
        appState.closeShiftModalOpen = false;
        appState.closeShiftError = '';
        render();
        return;
      }

      if (target.dataset.action === 'confirm-close-shift') {
        if (appState.closingShift) return;
        if (!canCloseShift()) {
          showToast('Apenas a administração pode encerrar o turno.');
          return;
        }
        if (!isConnectionReady()) {
          appState.closeShiftError = 'Sem conexão no momento. Aguarde o sinal voltar para encerrar o turno.';
          showToast('Reconectando... Aguarde o sinal voltar.');
          render();
          return;
        }
        if (!appState.closeShiftIdempotencyKey) {
          appState.closeShiftIdempotencyKey = generateIdempotencyKey();
        }
        appState.closingShift = true;
        appState.closeShiftError = '';
        render();
        try {
          if (typeof store.closeShift === 'function') {
            await store.closeShift(
              appState.closeShiftTargetId || appState.data.shift?.id,
              appState.closeShiftIdempotencyKey
            );
          } else {
            await store.clearSales();
          }
          appState.closingShift = false;
          appState.closeShiftModalOpen = false;
          appState.closeShiftTargetId = null;
          appState.closeShiftIdempotencyKey = null;
          appState.closeShiftError = '';
          showToast('Turno encerrado com sucesso!');
          await refreshState();
        } catch (err) {
          appState.closingShift = false;
          appState.closeShiftError = err?.message || 'Não foi possível encerrar o turno. Tente novamente.';
          showToast(appState.closeShiftError);
          render();
        }
        return;
      }

      if (target.dataset.adminTab) {
        if (!canAccessAdmin()) return;
        appState.adminTab = target.dataset.adminTab;
        render();
        if (appState.adminTab === 'reports' && !appState.reportLoading) {
          loadAdminReport();
        } else if (appState.adminTab === 'cancellations' && !appState.cancellationsLoading) {
          loadCancellationsReport();
        }
        return;
      }

      if (target.dataset.cancelReportPreset) {
        if (!canAccessAdmin()) return;
        const today = getSaoPauloIsoDate();
        const preset = target.dataset.cancelReportPreset;
        if (preset === 'today') {
          appState.cancellationsFilters.startDate = today;
          appState.cancellationsFilters.endDate = today;
        } else if (preset === '7d') {
          appState.cancellationsFilters.startDate = getSaoPauloIsoDate(new Date(Date.now() - 6 * 86400000));
          appState.cancellationsFilters.endDate = today;
        } else if (preset === 'month') {
          appState.cancellationsFilters.startDate = `${today.slice(0, 8)}01`;
          appState.cancellationsFilters.endDate = today;
        }
        loadCancellationsReport();
        return;
      }

      if (target.dataset.reportPreset) {
        if (!canAccessAdmin()) return;
        const today = getSaoPauloIsoDate();
        const preset = target.dataset.reportPreset;
        if (preset === 'today') {
          appState.reportFilters.startDate = today;
          appState.reportFilters.endDate = today;
        } else if (preset === '7d') {
          appState.reportFilters.startDate = getSaoPauloIsoDate(new Date(Date.now() - 6 * 86400000));
          appState.reportFilters.endDate = today;
        } else if (preset === 'month') {
          appState.reportFilters.startDate = `${today.slice(0, 8)}01`;
          appState.reportFilters.endDate = today;
        }
        loadAdminReport();
        return;
      }

      if (target.dataset.adminCat) {
        if (!canAccessAdmin()) return;
        appState.adminCategoryFilter = target.dataset.adminCat;
        render();
        return;
      }

      if (target.dataset.toggleAvail) {
        if (!canAccessAdmin()) return;
        const p = appState.data.products.find((item) => item.id === target.dataset.toggleAvail);
        if (!p) return;
        await store.updateProduct(p.id, { available: !p.available });
        await refreshState();
        return;
      }

      if (target.dataset.startEdit) {
        if (!canAccessAdmin()) return;
        appState.editingProductId = target.dataset.startEdit;
        render();
        return;
      }

      if (target.dataset.cancelEdit) {
        if (!canAccessAdmin()) return;
        appState.editingProductId = null;
        render();
        return;
      }

      if (target.dataset.deleteProduct) {
        if (!canAccessAdmin()) return;
        const productId = target.dataset.deleteProduct;
        const product = (appState.data.products || []).find((p) => p.id === productId);
        showConfirmModal({
          title: 'Remover produto?',
          message: product ? `Remover "${product.name}" do cardápio?` : 'Remover este produto do cardápio?',
          confirmLabel: 'Sim',
          cancelLabel: 'Não',
          danger: true,
          onConfirm: async () => {
            await store.deleteProduct(productId);
            showToast('Produto removido.');
            await refreshState();
          }
        });
        return;
      }

      if (target.dataset.deleteTable) {
        if (!canAccessAdmin()) return;
        const tableId = target.dataset.deleteTable;
        const table = getTableById(tableId);
        showConfirmModal({
          title: 'Remover mesa?',
          message: table ? `Remover "${table.name}" do painel de mesas?` : 'Remover esta mesa?',
          confirmLabel: 'Sim',
          cancelLabel: 'Não',
          danger: true,
          onConfirm: async () => {
            await store.deleteTable(tableId);
            showToast('Mesa removida.');
            await refreshState();
          }
        });
        return;
      }
    } catch (err) {
      showToast(err.message || 'Ocorreu um erro.');
      render();
    }
  });

  document.addEventListener('input', (event) => {
    if (event.target.id === 'login-input' || event.target.id === 'password-input') {
      if (event.target.id === 'login-input') {
        appState.loginDraft = event.target.value;
      }
      if (appState.loginError) {
        appState.loginError = '';
        const errEl = document.getElementById('login-error');
        if (errEl) errEl.textContent = '';
      }
    } else if (event.target.id === 'menu-search-input') {
      appState.menuSearchQuery = event.target.value;
      const clearBtn = document.getElementById('menu-search-clear');
      if (clearBtn) clearBtn.classList.toggle('hidden', !appState.menuSearchQuery);
      const container = document.getElementById('menu-search-results');
      if (container) {
        container.innerHTML = appState.screen === 'categories' ? renderCategoriesResults() : renderItemsResults();
      }
    } else if (event.target.id === 'customer-search-input') {
      appState.customerSearchQuery = event.target.value;
      const clearBtn = document.getElementById('customer-search-clear');
      if (clearBtn) clearBtn.classList.toggle('hidden', !appState.customerSearchQuery);
      const container = document.getElementById('customer-list-results');
      if (container) {
        container.innerHTML = renderCustomerListResults();
      }
    } else if (event.target.id === 'customer-phone-input') {
      event.target.value = formatPhoneMask(event.target.value);
    } else if (event.target.id === 'order-note-input') {
      appState.draftNote = event.target.value;
      appState.orderIdempotencyKey = null;
      appState.orderError = '';
      persistDraft();
    } else if (event.target.id === 'payment-amount-input') {
      appState.draftPaymentAmount = event.target.value;
    } else if (event.target.id === 'confirm-modal-reason' && appState.confirmModal) {
      appState.confirmModal.reasonValue = event.target.value;
    } else if (event.target.id === 'cancel-dish-reason' && appState.cancelDishModal) {
      appState.cancelDishModal.reason = event.target.value;
      appState.cancelDishModal.idempotencyKey = null;
      appState.cancelDishModal.error = '';
      const trimmedLen = countUnicodeChars(event.target.value);
      const valid = trimmedLen >= 3;
      const confirmBtn = document.getElementById('cancel-dish-confirm-btn');
      if (confirmBtn) {
        confirmBtn.disabled = Boolean(appState.cancelDishModal.busy) || !isConnectionReady() || !valid;
      }
      const hintEl = document.getElementById('cancel-dish-reason-hint');
      if (hintEl) {
        hintEl.classList.toggle('valid', valid);
        hintEl.textContent = valid
          ? 'Justificativa pronta para confirmar.'
          : `Informe pelo menos 3 caracteres (${trimmedLen}/3).`;
      }
    }
  });

  document.addEventListener('change', (event) => {
    if (event.target.id === 'report-category-select' && canAccessAdmin()) {
      appState.reportFilters.category = event.target.value;
      appState.reportFilters.productId = '';
      render();
    }
  });

  document.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;

    try {
      if (form.id === 'login-form') {
        const fd = new FormData(form);
        const loginValue = String(fd.get('login') || '').trim();
        const passwordValue = String(fd.get('password') || '');
        appState.loginDraft = loginValue;
        appState.loginError = '';

        let user;
        try {
          user = await store.login(loginValue, passwordValue);
          if (!user || typeof user !== 'object' || !VALID_ROLES.includes(user.role)) {
            throw new Error('Invalid user');
          }
        } catch {
          appState.loginError = 'Login ou senha inválidos.';
          showToast('Login ou senha inválidos.');
          render();
          return;
        }

        appState.loginDraft = '';
        appState.loginError = '';
        saveUser(user);
        appState.screen = getDefaultScreenForRole(user.role);
        await refreshState();
        startSync();
        return;
      }

      if (form.id === 'add-customer-form') {
        if (!canCreateOrder()) {
          showToast('Acesso não permitido para o seu perfil.');
          return;
        }
        if (appState.creatingCustomer) return;
        if (typeof store.createCustomer !== 'function') {
          showToast('Cadastro de clientes disponível somente no modo Supabase.');
          return;
        }
        if (!isConnectionReady()) {
          appState.customerFormError = 'Sem conexão no momento. Aguarde o sinal voltar.';
          render();
          return;
        }
        const fd = new FormData(form);
        const name = String(fd.get('name') || '').trim();
        const phone = String(fd.get('phone') || '').trim();
        if (!name) {
          appState.customerFormError = 'Informe o nome do cliente.';
          render();
          return;
        }
        appState.creatingCustomer = true;
        appState.customerFormError = '';
        render();
        try {
          await store.createCustomer({ name, phone: phone || undefined });
          appState.creatingCustomer = false;
          appState.customerFormError = '';
          showToast(`Cliente ${name} cadastrado!`);
          await refreshState();
        } catch (err) {
          appState.creatingCustomer = false;
          appState.customerFormError = err?.message || 'Não foi possível cadastrar o cliente.';
          showToast(appState.customerFormError);
          render();
        }
        return;
      }

      if (form.id === 'admin-report-form') {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        appState.reportFilters = {
          startDate: String(fd.get('startDate') || '').trim(),
          endDate: String(fd.get('endDate') || '').trim(),
          category: String(fd.get('category') || '').trim(),
          productId: String(fd.get('productId') || '').trim(),
          paymentMethod: String(fd.get('paymentMethod') || '').trim()
        };
        await loadAdminReport();
        return;
      }

      if (form.id === 'admin-cancellations-form') {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        appState.cancellationsFilters = {
          startDate: String(fd.get('startDate') || '').trim(),
          endDate: String(fd.get('endDate') || '').trim(),
          classification: String(fd.get('classification') || 'all').trim() || 'all',
          productId: String(fd.get('productId') || '').trim()
        };
        await loadCancellationsReport();
        return;
      }

      if (form.id === 'add-product-form') {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        const stockVal = String(fd.get('stock') || '').trim();
        await store.createProduct({
          category: fd.get('category'),
          name: fd.get('name'),
          price: Number(fd.get('price')),
          stock: stockVal === '' ? null : Number(stockVal),
          available: true
        });
        form.reset();
        showToast('Produto cadastrado!');
        await refreshState();
        return;
      }

      if (form.dataset.editProductForm) {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        const stockVal = String(fd.get('stock') || '').trim();
        await store.updateProduct(form.dataset.editProductForm, {
          name: fd.get('name'),
          price: Number(fd.get('price')),
          stock: stockVal === '' ? null : Number(stockVal)
        });
        appState.editingProductId = null;
        showToast('Produto atualizado!');
        await refreshState();
        return;
      }

      if (form.id === 'add-table-form') {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        await store.createTable(fd.get('name'));
        form.reset();
        showToast('Mesa adicionada!');
        await refreshState();
        return;
      }

      if (form.dataset.userRoleForm) {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        const nextRole = String(fd.get('role') || '');
        if (!VALID_ROLES.includes(nextRole)) {
          showToast('Papel inválido.');
          return;
        }
        const isActive = form.querySelector('input[name="active"]')?.checked !== false;
        await store.updateUser(form.dataset.userRoleForm, { role: nextRole, active: isActive });
        showToast('Perfil atualizado!');
        await refreshState();
        return;
      }

      if (form.dataset.userPassForm) {
        if (!canAccessAdmin()) {
          showToast('Acesso restrito à administração.');
          return;
        }
        const fd = new FormData(form);
        await store.updateUser(form.dataset.userPassForm, { password: fd.get('password') });
        form.reset();
        showToast('Senha atualizada!');
        await refreshState();
        return;
      }
    } catch (err) {
      showToast(err.message || 'Erro ao salvar.');
    }
  });

  window.addEventListener('offline', () => {
    setConnectionStatus('offline');
  });

  window.addEventListener('online', () => {
    if (isSupabaseDriver) return;
    if (!appState.user) {
      setConnectionStatus('online', { silent: true });
      return;
    }
    setConnectionStatus('reconnecting');
    refreshState().then(() => {
      if (navigator.onLine !== false && appState.user) {
        startSync();
      }
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (appState.cancelDishModal && !appState.cancelDishModal.busy) {
        closeCancelDishModal();
        return;
      }
      if (appState.confirmModal && !appState.confirmModal.busy) {
        closeConfirmModal();
        return;
      }
      if (appState.closeShiftModalOpen && !appState.closingShift) {
        appState.closeShiftModalOpen = false;
        appState.closeShiftError = '';
        render();
      }
    }
  });

  function startKitchenClock() {
    if (kitchenClockTimer) clearInterval(kitchenClockTimer);
    kitchenClockTimer = setInterval(() => {
      if (
        appState.user &&
        (appState.screen === 'kitchen' || appState.screen === 'ready') &&
        !appState.closeShiftModalOpen &&
        !appState.confirmModal &&
        !appState.cancelDishModal
      ) {
        render();
      }
    }, 30000);
  }

  async function init() {
    startKitchenClock();
    if ('serviceWorker' in navigator && navigator.serviceWorker) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
      if (typeof navigator.serviceWorker.addEventListener === 'function') {
        navigator.serviceWorker.addEventListener('message', (event) => {
          const msgType = event.data?.type;
          const targetScreen = event.data?.screen;
          if (!appState.user) return;
          if ((msgType === 'OPEN_SCREEN' || msgType === 'OPEN_READY_SCREEN') && targetScreen === 'kitchen' && canUpdateKitchenStatus()) {
            appState.screen = 'kitchen';
            appState.kitchenTab = 'active';
            render();
            return;
          }
          if ((msgType === 'OPEN_READY_SCREEN' || msgType === 'OPEN_SCREEN') && canDeliverOrder()) {
            appState.screen = 'ready';
            render();
          }
        });
      }
    }
    if (isSupabaseDriver) {
      try {
        const user = await store.getCurrentUser();
        if (user && VALID_ROLES.includes(user.role)) {
          saveUser(user);
          appState.screen = getDefaultScreenForRole(user.role);
          await refreshState();
          startSync();
          return;
        }
      } catch {
        // Sem sessão ativa no Supabase Auth
      }
      resetSession();
      render();
      return;
    }
    if (appState.user) {
      appState.screen = getDefaultScreenForRole(getUserRole());
      await refreshState();
      startSync();
    } else {
      render();
    }
  }

  init();
})();
