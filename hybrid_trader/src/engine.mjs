const STARTING_WALLET = 10_000;
const STAKE_AMOUNT = 250;
const MAX_OPEN_TRADES = 3;
const CANDLE_TIME_MS = 5 * 60 * 1000;
const DEMO_TICK_MS = 8_000;

const PAIR_CONFIG = [
  { symbol: 'BTC/USDT', base: 'BTC', price: 67_250, seed: 17, volatility: 0.0011 },
  { symbol: 'ETH/USDT', base: 'ETH', price: 3_520, seed: 29, volatility: 0.0014 },
  { symbol: 'SOL/USDT', base: 'SOL', price: 172.4, seed: 43, volatility: 0.0018 },
];

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};
function seededRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let result = value;
    result = Math.imul(result ^ (result >>> 15), result | 1);
    result ^= result + Math.imul(result ^ (result >>> 7), result | 61);
    return ((result ^ (result >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeCandles(config, count = 72) {
  const random = seededRandom(config.seed);
  const candles = [];
  const now = Date.now();
  let price = config.price;

  for (let index = count - 1; index >= 0; index -= 1) {
    const open = price;
    const change = (random() - 0.47) * config.volatility * 2;
    const close = Math.max(open * (1 + change), 0.000_001);
    const high = Math.max(open, close) * (1 + random() * config.volatility);
    const low = Math.min(open, close) * (1 - random() * config.volatility);
    candles.push({
      time: new Date(now - index * CANDLE_TIME_MS).toISOString(),
      open: round(open, open < 10 ? 4 : 2),
      high: round(high, high < 10 ? 4 : 2),
      low: round(low, low < 10 ? 4 : 2),
      close: round(close, close < 10 ? 4 : 2),
      volume: round(100 + random() * 900, 2),
    });
    price = close;
  }
  return candles;
}

function ema(values, period) {
  if (!values.length) return 0;
  const multiplier = 2 / (period + 1);
  let result = values[0];
  const output = [result];
  for (let index = 1; index < values.length; index += 1) {
    result = values[index] * multiplier + result * (1 - multiplier);
    output.push(result);
  }
  return output;
}

function rsi(values, period = 14) {
  if (values.length < 2) return 50;
  let gains = 0;
  let losses = 0;
  const start = Math.max(1, values.length - period);
  for (let index = start; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }
  if (losses === 0) return 100;
  if (gains === 0) return 0;
  return 100 - 100 / (1 + gains / losses);
}

function indicators(candles) {
  const closes = candles.map((candle) => candle.close);
  const close = closes.at(-1) ?? 0;
  const previous = closes.at(-2) ?? close;
  const fast = ema(closes, 12).at(-1) ?? close;
  const slow = ema(closes, 26).at(-1) ?? close;
  const macdLine = fast - slow;
  const signalLine = ema(closes.map((_, index, all) => {
    const fastLine = ema(all.slice(0, index + 1), 12).at(-1) ?? 0;
    const slowLine = ema(all.slice(0, index + 1), 26).at(-1) ?? 0;
    return fastLine - slowLine;
  }), 9).at(-1) ?? macdLine;
  const ema50 = ema(closes, 50).at(-1) ?? close;
  const rsiValue = rsi(closes);
  const oldClose = closes.at(-11) ?? closes[0] ?? close;
  const momentum = oldClose ? ((close - oldClose) / oldClose) * 100 : 0;
  const returns = closes.slice(-21).map((value, index, all) => (
    index > 0 && all[index - 1] ? ((value - all[index - 1]) / all[index - 1]) * 100 : 0
  ));
  const mean = returns.reduce((sum, value) => sum + value, 0) / Math.max(returns.length, 1);
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(returns.length, 1);
  const volatility = Math.sqrt(variance);

  // This is a transparent heuristic score for the prototype, not a trained AI model.
  const modelScore = clamp(0.5 + momentum * 0.09 + (50 - rsiValue) * 0.008 - volatility * 0.08);
  const ruleScore = clamp(
    (rsiValue < 40 ? 0.35 : 0) +
    (macdLine > signalLine ? 0.35 : 0) +
    (close > ema50 ? 0.30 : 0),
  );
  const score = clamp(ruleScore * 0.70 + modelScore * 0.30);
  let side = null;
  let reason = 'لا توجد إشارة كافية';
  if (score >= 0.62 && rsiValue < 48 && macdLine >= signalLine) {
    side = 'buy';
    reason = 'تقاطع زخم مع درجة Hybrid مرتفعة';
  } else if (rsiValue > 65 || (macdLine < signalLine && close < ema50)) {
    side = 'sell';
    reason = 'ضعف الزخم أو تجاوز منطقة التشبع';
  }

  return {
    rsi: round(rsiValue, 1),
    macd: round(macdLine, 4),
    signal: round(signalLine, 4),
    modelScore: round(modelScore * 100, 1),
    score: round(score * 100, 1),
    side,
    reason,
    change: previous ? ((close - previous) / previous) * 100 : 0,
  };
}

function latestClose(state, symbol) {
  return state.pairs[symbol].candles.at(-1)?.close ?? PAIR_CONFIG.find((pair) => pair.symbol === symbol).price;
}

function makeTrade(state, symbol, status = 'open', id = state.nextTradeId, sample = false) {
  const price = latestClose(state, symbol);
  const entryRate = status === 'open' ? (sample ? price * 0.985 : price) : price * 0.97;
  const closeRate = status === 'closed' ? price * 1.012 : null;
  const currentRate = status === 'open' ? price : closeRate;
  const pnl = ((currentRate - entryRate) / entryRate) * STAKE_AMOUNT;
  return {
    id,
    pair: symbol,
    side: 'long',
    status,
    entryRate: round(entryRate, 4),
    currentRate: round(currentRate, 4),
    closeRate: closeRate ? round(closeRate, 4) : null,
    stakeAmount: STAKE_AMOUNT,
    stopLoss: round(entryRate * 0.97, 4),
    takeProfit: round(entryRate * 1.04, 4),
    pnl: round(pnl, 2),
    pnlPercent: round(((currentRate - entryRate) / entryRate) * 100, 2),
    openTime: new Date(Date.now() - (status === 'open' ? 35 : 190) * 60_000).toISOString(),
    closeTime: status === 'closed' ? new Date(Date.now() - 30 * 60_000).toISOString() : null,
    demo: true,
  };
}

function createInitialState() {
  const pairs = {};
  for (const config of PAIR_CONFIG) {
    const candles = makeCandles(config);
    pairs[config.symbol] = { ...config, candles, indicators: indicators(candles) };
  }
  const state = {
    running: true,
    pairs,
    trades: [],
    signals: [],
    nextTradeId: 3,
    lastAdvance: Date.now() - DEMO_TICK_MS,
  };
  state.trades.push(makeTrade(state, 'BTC/USDT', 'open', 1, true));
  state.trades.push(makeTrade(state, 'ETH/USDT', 'closed', 2));
  state.signals.push({
    pair: 'BTC/USDT',
    side: 'buy',
    score: 76.4,
    reason: 'إشارة تجريبية: زخم إيجابي مع RSI منخفض',
    time: new Date().toISOString(),
  });
  state.signals.push({
    pair: 'ETH/USDT',
    side: 'sell',
    score: 61.2,
    reason: 'إشارة تجريبية: خروج من الزخم',
    time: new Date(Date.now() - 12 * 60_000).toISOString(),
  });
  return state;
}

let state = createInitialState();

function addCandle(pair) {
  const previous = pair.candles.at(-1);
  pair.tick = (pair.tick || 0) + 1;
  const random = seededRandom(pair.seed + pair.tick * 13);
  const open = previous.close;
  const change = (random() - 0.48) * pair.volatility * 2;
  const close = Math.max(open * (1 + change), 0.000_001);
  pair.candles.push({
    time: new Date().toISOString(),
    open: round(open, open < 10 ? 4 : 2),
    high: round(Math.max(open, close) * 1.0004, close < 10 ? 4 : 2),
    low: round(Math.min(open, close) * 0.9996, close < 10 ? 4 : 2),
    close: round(close, close < 10 ? 4 : 2),
    volume: round(100 + random() * 900, 2),
  });
  if (pair.candles.length > 100) pair.candles.shift();
  pair.indicators = indicators(pair.candles);
}

function closeTrade(trade, price, reason) {
  trade.status = 'closed';
  trade.closeRate = round(price, 4);
  trade.currentRate = round(price, 4);
  trade.pnl = round(((price - trade.entryRate) / trade.entryRate) * trade.stakeAmount, 2);
  trade.pnlPercent = round(((price - trade.entryRate) / trade.entryRate) * 100, 2);
  trade.closeTime = new Date().toISOString();
  trade.closeReason = reason;
}

function advance() {
  if (!state.running || Date.now() - state.lastAdvance < DEMO_TICK_MS) return;
  state.lastAdvance = Date.now();

  for (const config of PAIR_CONFIG) {
    const pair = state.pairs[config.symbol];
    addCandle(pair);
    const price = pair.candles.at(-1).close;

    for (const trade of state.trades.filter((item) => item.status === 'open' && item.pair === config.symbol)) {
      if (price <= trade.stopLoss) closeTrade(trade, price, 'Stop Loss');
      else if (price >= trade.takeProfit) closeTrade(trade, price, 'Take Profit');
      else if (pair.indicators.side === 'sell') closeTrade(trade, price, 'Exit signal');
      else trade.currentRate = round(price, 4);
    }

    if (pair.indicators.side === 'buy') {
      state.signals.push({
        pair: config.symbol,
        side: 'buy',
        score: pair.indicators.score,
        reason: pair.indicators.reason,
        time: new Date().toISOString(),
      });
      const alreadyOpen = state.trades.some((trade) => trade.status === 'open' && trade.pair === config.symbol);
      const openCount = state.trades.filter((trade) => trade.status === 'open').length;
      if (!alreadyOpen && openCount < MAX_OPEN_TRADES) {
        state.trades.push(makeTrade(state, config.symbol, 'open', state.nextTradeId));
        state.nextTradeId += 1;
      }
    }
  }
  state.signals = state.signals.slice(-12);
}

function tradeView(trade) {
  const price = trade.status === 'open' ? latestClose(state, trade.pair) : trade.closeRate;
  const currentRate = trade.status === 'open' ? price : trade.currentRate;
  const pnl = ((currentRate - trade.entryRate) / trade.entryRate) * trade.stakeAmount;
  return {
    ...trade,
    currentRate: round(currentRate, 4),
    pnl: round(pnl, 2),
    pnlPercent: round(((currentRate - trade.entryRate) / trade.entryRate) * 100, 2),
  };
}

function getDashboard() {
  advance();
  const trades = state.trades.map(tradeView);
  const openTrades = trades.filter((trade) => trade.status === 'open');
  const closedTrades = trades.filter((trade) => trade.status === 'closed');
  const realizedPnl = closedTrades.reduce((sum, trade) => sum + trade.pnl, 0);
  const unrealizedPnl = openTrades.reduce((sum, trade) => sum + trade.pnl, 0);
  const winningTrades = closedTrades.filter((trade) => trade.pnl > 0).length;
  const pairs = PAIR_CONFIG.map((config) => {
    const pair = state.pairs[config.symbol];
    return {
      symbol: pair.symbol,
      base: pair.base,
      price: pair.candles.at(-1).close,
      change: pair.indicators.change,
      candles: pair.candles.slice(-48),
      indicators: pair.indicators,
    };
  });

  return {
    mode: 'demo',
    dryRun: true,
    exchange: 'Binance',
    connection: 'demo',
    running: state.running,
    updatedAt: new Date().toISOString(),
    wallet: {
      starting: STARTING_WALLET,
      equity: round(STARTING_WALLET + realizedPnl + unrealizedPnl, 2),
      realizedPnl: round(realizedPnl, 2),
      unrealizedPnl: round(unrealizedPnl, 2),
    },
    stats: {
      openTrades: openTrades.length,
      totalTrades: trades.length,
      winRate: closedTrades.length ? round((winningTrades / closedTrades.length) * 100, 1) : 0,
      maxOpenTrades: MAX_OPEN_TRADES,
    },
    pairs,
    trades: trades.slice().reverse(),
    signals: state.signals.slice().reverse(),
    strategy: {
      name: 'HybridStrategy',
      description: 'MVP يجمع القواعد الفنية ودرجة نموذجية تجريبية لإنتاج إشارة. ليس نموذج AI مدربًا بعد.',
      rules: ['RSI 14', 'MACD (12, 26, 9)', 'EMA 50', 'Stop Loss 3%', 'Take Profit 4%'],
      modelLabel: 'درجة تجريبية توضيحية',
    },
    risk: {
      stakeAmount: STAKE_AMOUNT,
      maxOpenTrades: MAX_OPEN_TRADES,
      stopLossPercent: 3,
      takeProfitPercent: 4,
      dailyLossLimit: null,
    },
    notice: 'بيانات المحاكاة للتجربة فقط — لا توجد أوامر حقيقية على Binance.',
  };
}

function control(action) {
  if (action === 'toggle') state.running = !state.running;
  else if (action === 'reset') state = createInitialState();
  else throw new Error('Unsupported demo action');
  return getDashboard();
}

export function createDemoEngine() {
  return { getDashboard, control };
}

export { indicators };
