import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { readBinanceData } from '../tradingagents/binance_data.mjs';

const NOW = '2026-12-25T10:05:00.000Z';
const rows = [
  [Date.parse('2026-12-25T09:50:00Z'), 100, 102, 99, 101, 10],
  [Date.parse('2026-12-25T09:55:00Z'), 101, 103, 100, 102, 11],
  [Date.parse('2026-12-25T10:00:00Z'), 102, 104, 101, 103, 12],
  // This candle is still open at NOW and must not be sent as research input.
  [Date.parse('2026-12-25T10:05:00Z'), 103, 105, 102, 104, 13],
];
const options = { pair: 'BTC/USDT', timeframe: '5m', now: NOW, maxCandles: 200 };

function file(directory, name, contents) {
  const target = path.join(directory, name);
  writeFileSync(target, contents);
  return target;
}

test('reads Freqtrade positional JSON and excludes the incomplete candle', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-data-'));
  const target = file(directory, 'BTC_USDT-5m.json', JSON.stringify(rows));
  const data = readBinanceData(target, options);
  assert.equal(data.exchange, 'binance');
  assert.equal(data.source_id, 'binance_ohlcv');
  assert.equal(data.candles.length, 3);
  assert.equal(data.candles.at(-1).date, '2026-12-25T10:00:00.000Z');
});

test('supports metadata, CSV, gzip, and a bounded candle window', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-data-'));
  const wrapped = file(directory, 'wrapped.json', JSON.stringify({
    exchange: 'binance', pair: 'BTC/USDT', timeframe: '5m', candles: rows,
  }));
  assert.equal(readBinanceData(wrapped, { ...options, maxCandles: 2 }).candles.length, 2);

  const csv = file(directory, 'candles.csv',
    'date,open,high,low,close,volume\n2026-12-25T09:50:00Z,100,102,99,101,10\n2026-12-25T09:55:00Z,101,103,100,102,11\n');
  assert.equal(readBinanceData(csv, options).candles.length, 2);

  const zipped = file(directory, 'candles.json.gz', gzipSync(JSON.stringify(rows)));
  assert.equal(readBinanceData(zipped, options).candles.length, 3);

  const unixSeconds = file(directory, 'seconds.json', JSON.stringify(rows.map(
    (row) => [Math.floor(row[0] / 1000), ...row.slice(1)],
  )));
  assert.equal(readBinanceData(unixSeconds, options).candles.at(-1).date, '2026-12-25T10:00:00.000Z');

  const manyRows = Array.from({ length: 5001 }, (_, index) => [
    Date.parse('2026-12-25T10:00:00Z') - (5000 - index) * 300_000,
    100, 102, 99, 101, 10,
  ]);
  const many = file(directory, 'many.json', JSON.stringify(manyRows));
  assert.equal(readBinanceData(many, options).candles.length, 200);
});

test('rejects non-Binance metadata, invalid OHLC, ordering, and future data', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-data-'));
  const monthly = file(directory, 'monthly.json', JSON.stringify(rows));
  assert.throws(() => readBinanceData(monthly, { ...options, timeframe: '1M' }), /Monthly/);

  const wrongExchange = file(directory, 'wrong.json', JSON.stringify({
    exchange: 'yahoo', candles: rows,
  }));
  assert.throws(() => readBinanceData(wrongExchange, options), /must be binance/);

  const badOhlc = structuredClone(rows);
  badOhlc[0][2] = 50;
  const invalid = file(directory, 'invalid.json', JSON.stringify(badOhlc));
  assert.throws(() => readBinanceData(invalid, options), /OHLC/);

  const unordered = file(directory, 'unordered.json', JSON.stringify([rows[1], rows[0]]));
  assert.throws(() => readBinanceData(unordered, options), /increasing/);

  const future = file(directory, 'future.json', JSON.stringify([
    ...rows,
    [Date.parse('2026-12-25T11:00:00Z'), 103, 105, 102, 104, 13],
  ]));
  assert.throws(() => readBinanceData(future, options), /future candle/);
  const historical = readBinanceData(future, { ...options, historical: true });
  assert.equal(historical.candles.length, 3);
  assert.ok(historical.candles.every((candle) => Date.parse(candle.date) <= Date.parse(NOW)));
});
