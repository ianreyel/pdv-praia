(function () {
  const CATEGORIES = [
    { id: 'bebidas', label: 'Bebidas', icon: '🥤' },
    { id: 'peixes', label: 'Peixes', icon: '🐟' },
    { id: 'pratos', label: 'Pratos', icon: '🍽️' },
    { id: 'drinks', label: 'Drinks', icon: '🍹' }
  ];

  const KITCHEN_LABELS = {
    not_required: 'Sem preparo',
    pending: 'Aguardando',
    preparing: 'Em preparo',
    ready: 'Pronto',
    delivered: 'Entregue'
  };

  const PAYMENT_LABELS = {
    pix: 'Pix',
    dinheiro: 'Dinheiro',
    cartao: 'Cartão'
  };

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeSearch(value) {
    return String(value ?? '').trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  }

  // A consulta é texto literal. O escape para HTML fica a cargo da renderização.
  function filterProducts(products = [], { query, category } = {}) {
    const term = normalizeSearch(query);
    const selected = normalizeSearch(category);
    return products.filter(product => {
      const group = normalizeSearch(product.category);
      if (selected && selected !== 'all' && group !== selected) return false;
      return !term || group.includes(term) || normalizeSearch(product.name).includes(term);
    });
  }

  function sortKitchenOrdersFIFO(orders = []) {
    return orders.map(order => {
      const created = order.createdAt ?? order.created_at;
      const ms = Date.parse(created);
      // Date.parse trunca os microssegundos que distinguem chegadas no PostgreSQL.
      const fraction = String(created).match(/\.(\d+)/)?.[1] || '';
      const micros = Number(fraction.slice(3, 6).padEnd(3, '0'));
      return { order, ms: Number.isFinite(ms) ? ms : Infinity, micros, id: String(order.id) };
    }).sort((a, b) => a.ms - b.ms || a.micros - b.micros ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    ).map(entry => entry.order);
  }

  function formatMoney(value) {
    const num = Number(value || 0);
    return num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  function playKitchenBeep() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(784, ctx.currentTime);
      osc.frequency.setValueAtTime(988, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {
      // Ignore audio restrictions if browser blocked autoplay
    }
  }

  window.PDVUtils = {
    CATEGORIES,
    KITCHEN_LABELS,
    PAYMENT_LABELS,
    escapeHtml,
    filterProducts,
    sortKitchenOrdersFIFO,
    formatMoney,
    formatTime,
    playKitchenBeep
  };
})();
