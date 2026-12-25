import { readFile as defaultReadFile } from 'node:fs/promises';
import { validateStoredSignal } from '../tradingagents/adapter.mjs';

const number = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};

const PAIRS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];

function normalizeTrade(trade) {
  const isOpen = Boolean(trade.is_open);
  const entryRate = number(trade.open_rate);
  const currentRate = number(
    isOpen ? trade.current_rate : trade.close_rate,
    entryRate,
  );
  const stakeAmount = number(trade.stake_amount);
  const calculatedPnl = entryRate
    ? ((currentRate - entryRate) / entryRate) * stakeAmount
    : 0;
  const pnl = number(
    isOpen
      ? trade.total_profit_abs ?? trade.profit_abs
      : trade.close_profit_abs ?? trade.profit_abs ?? trade.realized_profit,
    calculatedPnl,
  );
  return {
    id: trade.trade_id,
    pair: trade.pair,
    side: trade.is_short ? 'short' : 'long',
    status: isOpen ? 'open' : 'closed',
    entryRate: round(entryRate, 4),
    currentRate: round(currentRate, 4),
    closeRate: trade.close_rate ? round(number(trade.close_rate), 4) : null,
    stakeAmount,
    stopLoss: trade.stop_loss_abs ? round(number(trade.stop_loss_abs), 4) : null,
    takeProfit: null,
    pnl: round(pnl, 2),
    pnlPercent: round(entryRate ? ((currentRate - entryRate) / entryRate) * 100 : 0, 2),
    openTime: trade.open_date,
    closeTime: trade.close_date ?? null,
    closeReason: trade.exit_reason ?? null,
    enterTag: trade.enter_tag ?? null,
    strategy: trade.strategy ?? null,
    demo: false,
  };
}

function normalizeCandles(payload) {
  if (!payload || !Array.isArray(payload.data)) return [];
  const columns = Array.isArray(payload.columns) ? payload.columns : [];
  return payload.data.map((row) => {
    const item = Array.isArray(row)
      ? Object.fromEntries(columns.map((column, index) => [column, row[index]]))
      : row;
    const time = item.date ?? item.time ?? item.timestamp;
    return {
      time: typeof time === 'number' ? new Date(time).toISOString() : time,
      open: number(item.open),
      high: number(item.high),
      low: number(item.low),
      close: number(item.close),
      volume: number(item.volume),
    };
  }).filter((candle) => candle.time && candle.close > 0);
}

async function readDashboardSignals(signalFile, readFileImpl) {
  if (!signalFile) return { signals: [], error: null };
  try {
    const text = await readFileImpl(signalFile, 'utf8');
    if (text.length > 4 * 1024 * 1024) throw new Error('Signal file too large');
    const payload = JSON.parse(text);
    if (!payload || payload.schema !== 'nabd-signals/v1' || !Array.isArray(payload.signals)
        || payload.signals.length > 10_000) {
      throw new Error('Unsupported signal schema');
    }
    const ids = new Set();
    const times = new Set();
    const signals = payload.signals.map((record) => {
      if (!record || typeof record.signal_id !== 'string') throw new Error('Missing signal id');
      const signal = validateStoredSignal(record);
      if (ids.has(signal.signal_id) || times.has(`${signal.pair}|${signal.as_of}`)) {
        throw new Error('Duplicate signal');
      }
      ids.add(signal.signal_id);
      times.add(`${signal.pair}|${signal.as_of}`);
      return {
        signalId: signal.signal_id,
        pair: signal.pair,
        side: signal.side,
        score: Math.round(signal.confidence * 1000) / 10,
        confidence: signal.confidence,
        reason: signal.rationale || 'TradingAgents research signal',
        time: signal.as_of,
        sources: signal.sources,
      };
    });
    signals.sort((a, b) => b.time.localeCompare(a.time) || a.signalId.localeCompare(b.signalId));
    return { signals, error: null };
  } catch {
    return {
      signals: [],
      error: 'تعذر قراءة إشارات TradingAgents المدرجة؛ تحقق من schema والملف.',
    };
  }
}

export function createFreqtradeReader({
  baseUrl,
  username,
  password,
  fetchImpl = fetch,
  signalFile = null,
  readFileImpl = defaultReadFile,
}) {
  if (!baseUrl) return null;
  const base = baseUrl.replace(/\/+$/, '');
  const headers = { Accept: 'application/json' };
  if (username && password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  async function request(path) {
    const response = await fetchImpl(`${base}${path}`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Freqtrade returned ${response.status}`);
    return response.json();
  }

  async function dashboard() {
    const signalPromise = readDashboardSignals(signalFile, readFileImpl);
    const results = await Promise.allSettled([
      request('/status'),
      request('/trades?limit=50'),
      request('/profit'),
      request('/balance'),
      request('/show_config'),
      ...PAIRS.map((pair) => request(`/pair_candles?pair=${encodeURIComponent(pair)}&timeframe=5m&limit=48`)),
    ]);
    const value = (index) => (
      results[index].status === 'fulfilled' ? results[index].value : null
    );
    if (!value(0) && !value(1) && !value(2) && !value(3)) {
      throw new Error('Unable to read Freqtrade API');
    }

    const openPayload = value(0) ?? [];
    const historyPayload = value(1) ?? {};
    const profit = value(2) ?? {};
    const balance = value(3) ?? {};
    const config = value(4) ?? {};
    const signalData = await signalPromise;
    const openTrades = Array.isArray(openPayload) ? openPayload.map(normalizeTrade) : [];
    const closedTrades = Array.isArray(historyPayload.trades)
      ? historyPayload.trades.map(normalizeTrade)
      : [];
    const trades = [...openTrades, ...closedTrades];
    const pairs = PAIRS.map((symbol, index) => {
      const candles = normalizeCandles(value(5 + index));
      const relatedTrade = trades.find((trade) => trade.pair === symbol);
      return {
        symbol,
        base: symbol.split('/')[0],
        price: candles.at(-1)?.close ?? relatedTrade?.currentRate ?? 0,
        change: candles.length > 1
          ? ((candles.at(-1).close - candles.at(-2).close) / candles.at(-2).close) * 100
          : 0,
        candles,
        indicators: null,
      };
    });
    const realizedPnl = number(profit.profit_closed_coin);
    const unrealizedPnl = openTrades.reduce((sum, trade) => sum + trade.pnl, 0);
    const startingCapital = number(balance.starting_capital, number(balance.total_bot));
    const equity = number(balance.value_bot, startingCapital + realizedPnl + unrealizedPnl);
    const exchangeName = String(config.exchange?.name ?? 'binance');
    const isTradingAgents = String(config.strategy ?? '').includes('TradingAgents');
    const baseNotice = config.dry_run === true
      ? 'متصل بـ Freqtrade في Dry Run. التحكم في الروبوت يتم من Freqtrade نفسه.'
      : 'تنبيه: إعداد Freqtrade ليس Dry Run. هذه الواجهة للقراءة فقط.';

    return {
      mode: 'freqtrade',
      dryRun: config.dry_run === true,
      exchange: exchangeName.charAt(0).toUpperCase() + exchangeName.slice(1),
      connection: 'freqtrade',
      running: config.initial_state !== 'stopped',
      updatedAt: new Date().toISOString(),
      wallet: {
        starting: round(startingCapital, 2),
        equity: round(equity, 2),
        realizedPnl: round(realizedPnl, 2),
        unrealizedPnl: round(unrealizedPnl, 2),
      },
      stats: {
        openTrades: openTrades.length,
        totalTrades: trades.length,
        winRate: number(profit.winrate),
        maxOpenTrades: number(config.max_open_trades, 0),
      },
      pairs,
      trades: trades.reverse(),
      signals: signalData.signals,
      strategy: {
        name: config.strategy ?? 'HybridStrategy',
        description: 'قراءة مباشرة من واجهة Freqtrade. لا يتم تمرير مفاتيح API إلى المتصفح.',
        rules: [
          'استراتيجية Freqtrade المخصصة',
          'إدارة المخاطر من الإعدادات',
          ...(isTradingAgents ? ['إشارات TradingAgents المدرجة + تأكيد فني'] : []),
        ],
        modelLabel: isTradingAgents
          ? 'TradingAgents research فقط؛ لا أوامر مباشرة من النموذج'
          : 'غير متاح عبر هذه القراءة',
      },
      risk: {
        stakeAmount: number(config.stake_amount),
        maxOpenTrades: number(config.max_open_trades),
        stopLossPercent: null,
        takeProfitPercent: null,
        dailyLossLimit: null,
      },
      notice: signalData.error ? `${baseNotice} ${signalData.error}` : baseNotice,
    };
  }

  return { dashboard };
}
