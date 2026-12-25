import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemoEngine, indicators } from '../src/engine.mjs';

test('demo dashboard is explicitly dry-run and contains market data', () => {
  const engine = createDemoEngine();
  const dashboard = engine.getDashboard();
  assert.equal(dashboard.dryRun, true);
  assert.equal(dashboard.mode, 'demo');
  assert.equal(dashboard.exchange, 'Binance');
  assert.ok(dashboard.pairs.length >= 3);
  assert.ok(dashboard.pairs[0].candles.length > 10);
  assert.ok(Array.isArray(dashboard.trades));
});

test('pause and resume are local demo controls only', () => {
  const engine = createDemoEngine();
  const paused = engine.control('toggle');
  assert.equal(paused.running, false);
  const resumed = engine.control('toggle');
  assert.equal(resumed.running, true);
});

test('indicator output is bounded and finite', () => {
  const engine = createDemoEngine();
  const pair = engine.getDashboard().pairs[0];
  const result = indicators(pair.candles);
  assert.ok(result.rsi >= 0 && result.rsi <= 100);
  assert.ok(result.score >= 0 && result.score <= 100);
  assert.ok(Number.isFinite(result.modelScore));
});
