import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFreqtradeReader } from '../src/freqtrade.mjs';

const signalRecord = {
  signal_id: 'ta-dashboard',
  type: 'nabd_signal',
  pair: 'BTC/USDT',
  as_of: '2026-12-25T10:00:00.000Z',
  side: 'hold',
  confidence: 0.8,
  source: 'tradingagents',
  validation: 'nabd-v1',
  rationale: 'validated research example',
  sources: ['binance_ohlcv'],
};

function fakeFetch(calls) {
  return async (url, options) => {
    calls.push({ url, options });
    const pathname = new URL(url).pathname;
    let payload = {};
    if (pathname.endsWith('/status')) payload = [];
    else if (pathname.endsWith('/trades')) payload = { trades: [] };
    else if (pathname.endsWith('/profit')) payload = { profit_closed_coin: 0, winrate: 0 };
    else if (pathname.endsWith('/balance')) payload = { starting_capital: 1000, value_bot: 1000 };
    else if (pathname.endsWith('/show_config')) payload = {
      dry_run: true,
      strategy: 'TradingAgentsHybridStrategy',
      exchange: { name: 'binance' },
      initial_state: 'running',
      max_open_trades: 3,
      stake_amount: 100,
    };
    else if (pathname.endsWith('/pair_candles')) payload = { columns: [], data: [] };
    return { ok: true, json: async () => payload };
  };
}

function signalFile(payload) {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-dashboard-'));
  const target = path.join(directory, 'signals.json');
  writeFileSync(target, JSON.stringify(payload));
  return target;
}

test('Freqtrade dashboard displays validated signals without order endpoints', async () => {
  const calls = [];
  const reader = createFreqtradeReader({
    baseUrl: 'http://freqtrade.test/api/v1',
    fetchImpl: fakeFetch(calls),
    signalFile: signalFile({ schema: 'nabd-signals/v1', signals: [signalRecord] }),
  });
  const dashboard = await reader.dashboard();
  assert.equal(dashboard.dryRun, true);
  assert.equal(dashboard.signals.length, 1);
  assert.equal(dashboard.signals[0].side, 'hold');
  assert.equal(dashboard.signals[0].score, 80);
  assert.equal(dashboard.signals[0].signalId, 'ta-dashboard');
  assert.ok(dashboard.strategy.rules.some((rule) => rule.includes('TradingAgents')));
  assert.ok(calls.every(({ options }) => !options.method || options.method === 'GET'));
  assert.ok(calls.every(({ url }) => !/order|trade\/add|trade\/delete/i.test(url)));
});

test('invalid signal data is not displayed as a validated signal', async () => {
  for (const invalid of [
    { ...signalRecord, confidence: 4 },
    { ...signalRecord, source: undefined },
    { ...signalRecord, rationale: null },
    { ...signalRecord, unexpected: 'not in schema' },
  ]) {
    const reader = createFreqtradeReader({
      baseUrl: 'http://freqtrade.test/api/v1',
      fetchImpl: fakeFetch([]),
      signalFile: signalFile({ schema: 'nabd-signals/v1', signals: [invalid] }),
    });
    const dashboard = await reader.dashboard();
    assert.deepEqual(dashboard.signals, []);
    assert.match(dashboard.notice, /تعذر قراءة إشارات TradingAgents/);
  }
});
