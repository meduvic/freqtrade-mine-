const state = { dashboard: null, pair: 'BTC/USDT', loading: false };
const byId = (id) => document.getElementById(id);
const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const dateFormat = new Intl.DateTimeFormat('ar', { hour: '2-digit', minute: '2-digit' });

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  })[character]);
}

function numeric(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function formatNumber(value, digits = 2) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(numeric(value));
}

function formatMoney(value) {
  return `${formatNumber(value)} USDT`;
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateFormat.format(date);
}

function setText(id, value) {
  const element = byId(id);
  if (element) element.textContent = value;
}

function setPnlClass(id, value) {
  const element = byId(id);
  if (!element) return;
  element.classList.remove('positive-text', 'negative-text');
  element.classList.add(numeric(value) >= 0 ? 'positive-text' : 'negative-text');
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || 'تعذر إتمام الطلب');
  return payload;
}

function toast(message, isError = false) {
  const element = byId('toast');
  element.textContent = message;
  element.style.borderColor = isError ? 'rgba(255,124,145,.5)' : 'rgba(53,214,177,.4)';
  element.hidden = false;
  window.clearTimeout(toast.timeout);
  toast.timeout = window.setTimeout(() => { element.hidden = true; }, 3500);
}

function renderConnection(data) {
  const badge = byId('connection-badge');
  badge.classList.remove('status-demo', 'status-live', 'status-error');
  if (data.connection === 'unavailable') {
    badge.classList.add('status-error');
    setText('connection-text', 'تعذر الاتصال');
  } else if (data.mode === 'freqtrade') {
    badge.classList.add('status-live');
    setText('connection-text', data.dryRun ? 'Freqtrade · Dry Run' : 'Freqtrade · قراءة فقط');
  } else {
    badge.classList.add('status-demo');
    setText('connection-text', 'وضع المحاكاة');
  }
  setText('chart-mode', data.connection === 'unavailable'
    ? 'لا توجد بيانات حقيقية'
    : data.mode === 'freqtrade' ? 'بيانات Freqtrade' : 'بيانات محاكاة');
  const notice = byId('notice');
  const message = data.connectionError || data.notice;
  notice.textContent = message || '';
  notice.hidden = !message;
  byId('toggle-button').disabled = data.mode !== 'demo';
  byId('reset-button').disabled = data.mode !== 'demo';
  byId('toggle-button').title = data.mode === 'demo' ? 'تحكم في المحاكاة المحلية' : 'التحكم متاح من Freqtrade';
}

function renderStats(data) {
  const wallet = data.wallet || {};
  const stats = data.stats || {};
  const unavailable = data.connection === 'unavailable';
  const totalPnl = numeric(wallet.realizedPnl) + numeric(wallet.unrealizedPnl);
  setText('equity-value', unavailable ? '—' : formatNumber(wallet.equity));
  setText('pnl-value', unavailable ? '—' : `${totalPnl >= 0 ? '+' : ''}${formatNumber(totalPnl)}`);
  setPnlClass('pnl-value', totalPnl);
  setText('open-trades-value', unavailable ? '—' : numeric(stats.openTrades));
  setText('open-trades-caption', unavailable ? 'لا توجد بيانات محفظة' : `من حد أقصى ${numeric(stats.maxOpenTrades, 3)} مراكز`);
  setText('win-rate-value', unavailable ? '—' : formatNumber(stats.winRate, 1));
  setText('risk-stake', unavailable ? '—' : formatMoney(data.risk?.stakeAmount));
  setText('risk-max-trades', unavailable ? '—' : numeric(data.risk?.maxOpenTrades, numeric(stats.maxOpenTrades, 3)));
}

function renderPairTabs(data) {
  const container = byId('pair-tabs');
  container.innerHTML = (data.pairs || []).map((pair) => `
    <button type="button" class="pair-tab ${pair.symbol === state.pair ? 'active' : ''}" data-pair="${escapeHtml(pair.symbol)}">
      ${escapeHtml(pair.symbol)}
    </button>
  `).join('');
  if (!data.pairs?.some((pair) => pair.symbol === state.pair)) {
    state.pair = data.pairs?.[0]?.symbol || '';
    renderPairTabs(data);
  }
}

function chartSvg(candles) {
  if (!candles?.length) return '<div class="chart-empty">لا توجد بيانات رسم متاحة لهذا الزوج حاليًا.</div>';
  const values = candles.map((candle) => numeric(candle.close));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const range = maximum - minimum || 1;
  const width = 800;
  const height = 250;
  const padding = { top: 18, right: 12, bottom: 28, left: 12 };
  const points = values.map((value, index) => ({
    x: padding.left + (index / Math.max(values.length - 1, 1)) * (width - padding.left - padding.right),
    y: padding.top + ((maximum - value) / range) * (height - padding.top - padding.bottom),
  }));
  const line = points.map((point, index) => `${index ? 'L' : 'M'} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(' ');
  const area = `${line} L ${points.at(-1).x.toFixed(2)} ${height - padding.bottom} L ${points[0].x.toFixed(2)} ${height - padding.bottom} Z`;
  const grid = [0.2, 0.45, 0.7, 0.95].map((ratio) => {
    const y = padding.top + ratio * (height - padding.top - padding.bottom);
    return `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" stroke="rgba(151,184,214,.10)" stroke-dasharray="4 7" />`;
  }).join('');
  const last = points.at(-1);
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="رسم أسعار الإغلاق">
    <defs><linearGradient id="areaGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#35d6b1" stop-opacity=".25"/><stop offset="100%" stop-color="#35d6b1" stop-opacity="0"/></linearGradient></defs>
    ${grid}
    <path d="${area}" fill="url(#areaGradient)" />
    <path d="${line}" fill="none" stroke="#35d6b1" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
    <circle cx="${last.x}" cy="${last.y}" r="5" fill="#07111f" stroke="#35d6b1" stroke-width="3" />
    <text x="${padding.left}" y="${height - 7}" fill="#627b95" font-size="10" direction="ltr">${escapeHtml(formatDate(candles[0].time))}</text>
    <text x="${width - padding.right}" y="${height - 7}" text-anchor="end" fill="#627b95" font-size="10" direction="ltr">${escapeHtml(formatDate(candles.at(-1).time))}</text>
  </svg>`;
}

function renderChart(data) {
  const pair = data.pairs?.find((item) => item.symbol === state.pair) || data.pairs?.[0];
  if (!pair) {
    setText('chart-pair', '—');
    setText('chart-price', '—');
    byId('price-chart').innerHTML = '<div class="chart-empty">لا توجد أزواج متاحة.</div>';
    return;
  }
  state.pair = pair.symbol;
  setText('chart-pair', pair.symbol);
  setText('chart-price', formatNumber(pair.price, pair.price < 10 ? 4 : 2));
  const change = numeric(pair.change);
  const changeElement = byId('chart-change');
  changeElement.textContent = `${change >= 0 ? '+' : ''}${formatNumber(change)}%`;
  changeElement.classList.remove('positive', 'negative');
  changeElement.classList.add(change >= 0 ? 'positive' : 'negative');
  byId('price-chart').innerHTML = chartSvg(pair.candles);
  setText('chart-updated', data.updatedAt ? formatDate(data.updatedAt) : '—');
  renderPairTabs(data);
}

function renderStrategy(data) {
  const strategy = data.strategy || {};
  const isDemo = data.mode === 'demo';
  const score = numeric(data.pairs?.find((pair) => pair.symbol === state.pair)?.indicators?.score);
  const rules = (strategy.rules || []).map((rule) => `<li>${escapeHtml(rule)}</li>`).join('');
  const scoreBlock = isDemo ? `
    <div class="score-header"><span>درجة Hybrid الحالية</span><strong>${formatNumber(score, 1)}%</strong></div>
    <div class="score-track"><div class="score-fill" style="width:${Math.max(0, Math.min(100, score))}%"></div></div>` : '';
  const modelNote = isDemo
    ? 'النموذج التوضيحي غير مدرب على بيانات حقيقية.'
    : (strategy.modelLabel || 'بيانات Freqtrade فقط');
  byId('strategy-content').innerHTML = `
    <p class="strategy-name">${escapeHtml(strategy.name || 'HybridStrategy')}</p>
    <p class="strategy-description">${escapeHtml(strategy.description || '')}</p>
    ${scoreBlock}
    <ul class="rules-list">${rules}</ul>
    <p class="model-note">${escapeHtml(modelNote)}</p>
  `;
}

function renderOrders(data) {
  const trades = data.trades || [];
  setText('orders-count', `${trades.length} عملية`);
  if (!trades.length) {
    byId('orders-body').innerHTML = '<tr><td colspan="7" class="empty-row">لا توجد عمليات بعد. ستظهر الأوامر هنا عند توليد إشارات.</td></tr>';
    return;
  }
  byId('orders-body').innerHTML = trades.map((trade) => {
    const isOpen = trade.status === 'open';
    const pnl = numeric(trade.pnl);
    const side = trade.side === 'short' ? 'بيع' : 'شراء';
    return `<tr>
      <td>${escapeHtml(trade.pair)}</td>
      <td><span class="order-type ${trade.side === 'short' ? 'sell' : ''}">${side}</span></td>
      <td><span class="order-status ${isOpen ? 'open' : 'closed'}">${isOpen ? 'مفتوح' : 'مغلق'}</span></td>
      <td class="number">${formatNumber(trade.entryRate, 4)}</td>
      <td class="number">${formatNumber(trade.currentRate, 4)}</td>
      <td class="number ${pnl >= 0 ? 'positive-text' : 'negative-text'}">${pnl >= 0 ? '+' : ''}${formatNumber(pnl)} USDT</td>
      <td class="ltr">${escapeHtml(formatDate(isOpen ? trade.openTime : trade.closeTime))}</td>
    </tr>`;
  }).join('');
}

function renderSignals(data) {
  const signals = data.signals || [];
  if (!signals.length) {
    const message = data.mode === 'freqtrade'
      ? 'لا توجد إشارات TradingAgents مدرجة في الملف الحالي.'
      : data.connection === 'unavailable'
        ? 'لا توجد إشارات لأن بيانات Freqtrade غير متاحة.'
        : 'لا توجد إشارات في الاتصال الحالي. جرّب المحاكاة المحلية.';
    byId('signals-list').innerHTML = `<div class="signals-empty">${message}</div>`;
    return;
  }
  byId('signals-list').innerHTML = signals.slice(0, 6).map((signal) => {
    const side = ['buy', 'sell', 'hold'].includes(signal.side) ? signal.side : 'hold';
    const label = side === 'buy' ? 'شراء' : side === 'sell' ? 'بيع' : 'محايد';
    const icon = side === 'buy' ? '↗' : side === 'sell' ? '↘' : '→';
    return `<article class="signal-item">
      <span class="signal-direction ${side === 'sell' ? 'sell' : ''}">${icon}</span>
      <div class="signal-copy">
        <div class="signal-title"><span>${escapeHtml(signal.pair)} · ${label}</span><span class="signal-score">${formatNumber(signal.score, 1)}%</span></div>
        <p class="signal-reason">${escapeHtml(signal.reason || 'إشارة استراتيجية')}</p>
        <span class="signal-time">${escapeHtml(formatDate(signal.time))} · ${escapeHtml(signal.signalId || '')}</span>
      </div>
    </article>`;
  }).join('');
}

function render(data) {
  state.dashboard = data;
  renderConnection(data);
  renderStats(data);
  renderChart(data);
  renderStrategy(data);
  renderOrders(data);
  renderSignals(data);
  setText('toggle-text', data.running ? 'إيقاف مؤقت' : 'تشغيل المحاكاة');
  setText('toggle-icon', data.running ? 'Ⅱ' : '▶');
}

async function loadDashboard() {
  if (state.loading) return;
  state.loading = true;
  try {
    const data = await request('/api/dashboard');
    render(data);
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.loading = false;
  }
}

async function control(action) {
  try {
    const data = await request('/api/control', { method: 'POST', body: JSON.stringify({ action }) });
    render(data);
    toast(action === 'reset' ? 'تمت إعادة المحاكاة' : data.running ? 'تم تشغيل المحاكاة' : 'تم إيقاف المحاكاة مؤقتًا');
  } catch (error) {
    toast(error.message, true);
  }
}

byId('refresh-button').addEventListener('click', loadDashboard);
byId('toggle-button').addEventListener('click', () => control('toggle'));
byId('reset-button').addEventListener('click', () => control('reset'));
byId('pair-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-pair]');
  if (!button || !state.dashboard) return;
  state.pair = button.dataset.pair;
  renderChart(state.dashboard);
  renderStrategy(state.dashboard);
  renderPairTabs(state.dashboard);
});

loadDashboard();
window.setInterval(() => { if (!document.hidden) loadDashboard(); }, 5000);
