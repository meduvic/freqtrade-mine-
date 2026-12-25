// Local-only Binance OHLCV input for the TradingAgents research prompt.
// This module has no network or exchange-client code.
import { readFileSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_INPUT_CANDLES = 100_000;
const DEFAULT_MAX_CANDLES = 200;
const MAX_CANDLES = 5_000;
const PRICE_FIELDS = ['open', 'high', 'low', 'close'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function finiteNumber(value, label, { positive = false } = {}) {
  if (value === null || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
    throw new Error(`${label} must be numeric`);
  }
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || (positive ? number <= 0 : number < 0)) {
    throw new Error(`${label} must be ${positive ? 'a positive' : 'a non-negative'} finite number`);
  }
  return number;
}

function timestamp(value) {
  let date;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Freqtrade positional JSON stores milliseconds; generic JSON/CSV
    // exporters often use ten-digit Unix seconds instead.
    date = new Date(Math.abs(value) < 100_000_000_000 ? value * 1000 : value);
  } else if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    // CSV exporters commonly use Unix seconds (10 digits) or milliseconds (13).
    if (/^\d{10}$/.test(text)) date = new Date(Number(text) * 1000);
    else if (/^\d{13}$/.test(text)) date = new Date(Number(text));
    else date = new Date(text);
  } else throw new Error('Candle date is missing');
  if (Number.isNaN(date.getTime())) throw new Error('Candle date is invalid');
  return date;
}

function timeframeMs(timeframe) {
  const match = /^(\d+)(m|h|d|w|M)$/.exec(String(timeframe));
  if (!match) throw new Error('timeframe must use m, h, d, or w (for example 5m)');
  if (match[2] === 'M') throw new Error('Monthly timeframes are not supported; use an explicit closed-candle export');
  const amount = Number(match[1]);
  if (amount <= 0) throw new Error('timeframe amount must be positive');
  const unit = match[2];
  const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit];
  const interval = amount * multiplier;
  if (!Number.isFinite(interval) || interval <= 0) throw new Error('timeframe is too large');
  return interval;
}

function normalizeRow(row, columns) {
  if (Array.isArray(row)) {
    if (columns) {
      row = Object.fromEntries(columns.map((column, index) => [column, row[index]]));
    } else {
      if (row.length < 5) throw new Error('Positional OHLCV rows need at least 5 columns');
      row = {
        date: row[0], open: row[1], high: row[2], low: row[3], close: row[4], volume: row[5] ?? 0,
      };
    }
  }
  if (!isObject(row)) throw new Error('Each candle must be an object or positional array');
  const dateValue = row.date ?? row.timestamp ?? row.time;
  const candle = { date: timestamp(dateValue).toISOString() };
  for (const field of PRICE_FIELDS) {
    if (row[field] === undefined) throw new Error(`Candle ${field} is missing`);
    candle[field] = finiteNumber(row[field], `Candle ${field}`, { positive: true });
  }
  candle.volume = finiteNumber(row.volume ?? 0, 'Candle volume');
  if (candle.high < Math.max(candle.open, candle.close)
      || candle.low > Math.min(candle.open, candle.close)
      || candle.high < candle.low) {
    throw new Error('Candle OHLC relationships are inconsistent');
  }
  return candle;
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) throw new Error('CSV needs a header and at least one candle');
  const parseLine = (line) => {
    const fields = [];
    let field = '';
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      if (quoted) {
        if (character === '"' && line[index + 1] === '"') {
          field += '"';
          index += 1;
        } else if (character === '"') quoted = false;
        else field += character;
      } else if (character === '"') quoted = true;
      else if (character === ',') {
        fields.push(field);
        field = '';
      } else field += character;
    }
    if (quoted) throw new Error('CSV contains an unclosed quoted field');
    fields.push(field);
    return fields;
  };
  const rows = lines.map(parseLine);
  const header = rows[0].map((field) => field.trim().toLowerCase());
  const hasHeader = (header.includes('date') || header.includes('timestamp') || header.includes('time'))
    && header.includes('open') && header.includes('close');
  return hasHeader ? rows.slice(1).map((row) => normalizeRow(row, header)) : rows.map((row) => normalizeRow(row));
}

function normalizePayload(payload, options) {
  let rows;
  let columns;
  let metadata = {};
  if (Array.isArray(payload)) rows = payload;
  else if (isObject(payload)) {
    metadata = payload;
    if (metadata.exchange && String(metadata.exchange).toLowerCase() !== 'binance') {
      throw new Error('Research data exchange must be binance');
    }
    if (metadata.pair && options.pair && metadata.pair !== options.pair) {
      throw new Error(`Research data pair ${metadata.pair} does not match ${options.pair}`);
    }
    if (metadata.timeframe && options.timeframe && metadata.timeframe !== options.timeframe) {
      throw new Error(`Research data timeframe ${metadata.timeframe} does not match ${options.timeframe}`);
    }
    rows = metadata.candles ?? metadata.data;
    columns = Array.isArray(metadata.columns) ? metadata.columns.map(String) : undefined;
  } else throw new Error('Research data must be a JSON array or object');
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Research data has no candles');
  // A 90-day 5m download has about 26k rows. Bound the input independently
  // from the much smaller number of candles sent to the research model.
  if (rows.length > MAX_INPUT_CANDLES) {
    throw new Error(`Research data has more than ${MAX_INPUT_CANDLES} candles`);
  }

  const candles = rows.map((row) => normalizeRow(row, columns));
  for (let index = 1; index < candles.length; index += 1) {
    if (candles[index].date <= candles[index - 1].date) {
      throw new Error('Candles must have unique, strictly increasing timestamps');
    }
  }
  const pair = options.pair ?? metadata.pair;
  if (!pair || !/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/.test(pair)) {
    throw new Error('Provide a valid Spot pair for the research data');
  }
  const timeframe = options.timeframe ?? metadata.timeframe ?? '5m';
  const interval = timeframeMs(timeframe);
  const evaluation = options.now ? timestamp(options.now) : new Date();
  const usable = candles.filter((candle) => {
    const open = timestamp(candle.date);
    if (open.getTime() > evaluation.getTime() + 60_000) {
      if (options.historical) return false;
      throw new Error(`Research data contains a future candle at ${candle.date}`);
    }
    // A candle is research input only after its closing time. This prevents the
    // current incomplete Binance candle from leaking into a signal.
    return open.getTime() + interval <= evaluation.getTime();
  });
  if (usable.length < 2) throw new Error('Research data needs at least two closed candles');
  const maxCandles = options.maxCandles ?? DEFAULT_MAX_CANDLES;
  if (!Number.isInteger(maxCandles) || maxCandles < 2 || maxCandles > MAX_CANDLES) {
    throw new Error(`maxCandles must be an integer from 2 to ${MAX_CANDLES}`);
  }
  return {
    exchange: 'binance',
    pair,
    timeframe,
    source_id: 'binance_ohlcv',
    candles: usable.slice(-maxCandles),
  };
}

export function readBinanceData(filePath, options = {}) {
  const stat = statSync(filePath);
  if (stat.size > MAX_FILE_BYTES) throw new Error('Binance data file is too large');
  const extension = path.extname(filePath).toLowerCase();
  let buffer = readFileSync(filePath);
  if (extension === '.gz' || filePath.toLowerCase().endsWith('.json.gz')) {
    buffer = gunzipSync(buffer, { maxOutputLength: MAX_FILE_BYTES });
  }
  if (buffer.length > MAX_FILE_BYTES) throw new Error('Decompressed Binance data file is too large');
  const text = buffer.toString('utf8');
  if (extension === '.csv') return normalizePayload(parseCsv(text), options);
  try {
    return normalizePayload(JSON.parse(text), options);
  } catch (error) {
    if (extension === '.json' || extension === '.gz' || filePath.toLowerCase().endsWith('.json.gz')) {
      throw new Error(`Invalid Binance JSON data: ${error.message}`);
    }
    // Unknown extensions may contain CSV; never silently accept malformed JSON.
    try {
      return normalizePayload(parseCsv(text), options);
    } catch {
      throw new Error(`Invalid Binance data: ${error.message}`);
    }
  }
}
