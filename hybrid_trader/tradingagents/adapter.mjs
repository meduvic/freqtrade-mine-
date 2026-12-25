#!/usr/bin/env node
/**
 * TradingAgents -> Nabd signal bridge.
 *
 * This program never sends an order to an exchange. It accepts only an explicit
 * nabd_signal object, validates it, and writes a timestamped signal file that a
 * Freqtrade strategy can consume without look-ahead.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBinanceData } from './binance_data.mjs';

const SIGNAL_TYPE = 'nabd_signal';
const VALIDATION = 'nabd-v1';
const MAX_INPUT_CHARS = 4 * 1024 * 1024;
const PAIR_PATTERN = /^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;
// Only computation/control tools may appear in an accepted research session.
// In particular, TradingAgents' default price_history/quote providers can use
// Yahoo or Tauric rather than the Binance candles downloaded by Freqtrade.
const EXTERNAL_SOURCE_PATTERN = /yahoo|tauric|finnhub|tradingview/i;
const TRADINGAGENTS_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot',
  'TRADINGAGENTS_HOME', 'TRADINGAGENTS_BASE_URL', 'TRADINGAGENTS_MODEL',
  'TRADINGAGENTS_MODEL_API_KEY', 'TRADINGAGENTS_SYNC', 'TRADINGAGENTS_NO_UPDATE_CHECK',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY',
];
const SAFE_TOOL_NAMES = new Set([
  'calc', 'correlation', 'returns_risk', 'beta', 'portfolio_risk',
  'optimize_portfolio', 'indicators', 'dcf', 'evidence', 'run_agent',
  'use_skill', 'update_plan', 'save_note', 'record_decision',
  'recall_memory', 'ask_user',
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function matchingBrace(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function collectDirectValue(value, candidates) {
  if (Array.isArray(value)) {
    for (const item of value) collectDirectValue(item, candidates);
    return;
  }
  if (!isObject(value)) return;

  // Only an explicit signal at the root of an answer/JSON value is accepted.
  // Do not recurse into tool arguments, evidence, or sub-agent reports.
  if (value.type === SIGNAL_TYPE) {
    if (isObject(value.signal)) candidates.push({ ...value.signal, type: SIGNAL_TYPE });
    else candidates.push(value);
  }
  if (isObject(value.nabd_signal)) {
    candidates.push({ ...value.nabd_signal, type: SIGNAL_TYPE });
  }
}

function isEnvelope(value) {
  return isObject(value) && isObject(value.event) && typeof value.event.type === 'string'
    && (Object.hasOwn(value, 'seq') || Object.hasOwn(value, 'session') || Object.hasOwn(value, 'v'));
}

function collectEnvelope(value, candidates) {
  if (!isEnvelope(value)) return false;
  // TradingAgents emits the main turn.completed envelope without run/parent.
  // Sub-agent reports and tool events are not authorization to trade.
  if (value.event.type === 'turn.completed' && !value.run && !value.parent
      && typeof value.event.answer === 'string') {
    collectFromText(value.event.answer, candidates);
  }
  return true;
}

function assertSafeToolTranscript(input) {
  const roots = [];
  let sawEnvelope = false;
  let sawInvalidLine = false;
  try {
    roots.push(JSON.parse(input));
  } catch {
    for (const line of input.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        roots.push(parsed);
        if (isEnvelope(parsed)) sawEnvelope = true;
      } catch {
        sawInvalidLine = true;
      }
    }
  }
  if (sawEnvelope && sawInvalidLine) {
    throw new Error('Mixed JSONL and non-JSON input; refusing to ignore a possible tool event');
  }
  if (roots.length === 0) return;
  const toolNames = new Map();
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isObject(value)) return;
    if (isObject(value.event)) {
      const event = value.event;
      if (event.type === 'tool.called') {
        if (typeof event.name !== 'string' || !SAFE_TOOL_NAMES.has(event.name)
            || typeof event.call !== 'string' || !event.call) {
          throw new Error(`Unsafe or unverified TradingAgents tool: ${String(event.name)}`);
        }
        if (toolNames.has(event.call) && toolNames.get(event.call) !== event.name) {
          throw new Error(`Conflicting TradingAgents tool call: ${event.call}`);
        }
        toolNames.set(event.call, event.name);
      } else if (event.type === 'tool.completed' || event.type === 'tool.failed') {
        if (typeof event.source === 'string' && EXTERNAL_SOURCE_PATTERN.test(event.source)) {
          throw new Error(`External market-data source in TradingAgents result: ${event.source}`);
        }
        const name = toolNames.get(event.call);
        if (!name || !SAFE_TOOL_NAMES.has(name)) {
          throw new Error(`Unverified TradingAgents tool result: ${String(event.call)}`);
        }
      }
    }
    // Inspect nested event wrappers too, but never treat arbitrary strings as
    // structured tool events.
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === 'object') visit(child);
    }
  };
  for (const root of roots) visit(root);
}

function collectInputValue(value, candidates) {
  if (Array.isArray(value)) {
    for (const item of value) collectInputValue(item, candidates);
    return;
  }
  if (!collectEnvelope(value, candidates)) {
    if (typeof value === 'string') collectFromText(value, candidates);
    else collectDirectValue(value, candidates);
  }
}

function collectFromText(text, candidates) {
  if (typeof text !== 'string' || text.length > MAX_INPUT_CHARS) return;
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const block of blocks) {
    try {
      collectDirectValue(JSON.parse(block[1]), candidates);
    } catch {
      // A non-JSON code block is research text, not a signal.
    }
  }
  // Also accept a raw JSON object embedded in a final answer. Do not infer a
  // direction from prose such as "buy" or "sell".
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '{') continue;
    const end = matchingBrace(text, index);
    if (end < 0) continue;
    try {
      collectDirectValue(JSON.parse(text.slice(index, end + 1)), candidates);
    } catch {
      // Not every brace-delimited fragment is JSON.
    }
  }
}

function assertNoMalformedJsonLines(input) {
  try {
    JSON.parse(input);
    return;
  } catch {
    // Continue with line-level validation for JSONL and research text.
  }
  let inCodeFence = false;
  for (const line of input.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (!inCodeFence && /^(?:\{|\[$|\[\s*\{)/.test(trimmed)) {
      try {
        JSON.parse(trimmed);
      } catch {
        throw new Error('Malformed JSON/JSONL input; refusing to infer a signal from fragments');
      }
    }
  }
  if (inCodeFence) throw new Error('Unclosed JSON code fence; refusing to infer a signal');
}

export function extractCandidates(input) {
  if (typeof input !== 'string' || !input.trim()) return [];
  if (input.length > MAX_INPUT_CHARS) throw new Error('Input is too large');
  const candidates = [];
  const trimmed = input.trim();
  assertNoMalformedJsonLines(trimmed);
  assertSafeToolTranscript(trimmed);
  let structured = false;

  // First try structured JSON/JSONL, which is the normal TradingAgents --json path.
  // Keep JSON parsing separate from event processing: an unsafe-tool error must
  // never be swallowed as though the input were merely non-JSON text.
  let parsed;
  let parsedOk = false;
  try {
    parsed = JSON.parse(trimmed);
    parsedOk = true;
  } catch {
    // It may be JSONL or a final answer containing a JSON code block.
  }
  if (parsedOk) {
    structured = true;
    collectInputValue(parsed, candidates);
  }
  if (!structured) {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue;
      parsedOk = false;
      try {
        parsed = JSON.parse(line);
        parsedOk = true;
      } catch {
        // A non-JSON line is research text only when the whole input is text.
      }
      if (parsedOk) {
        structured = true;
        collectInputValue(parsed, candidates);
      }
    }
  }
  if (!structured) collectFromText(trimmed, candidates);

  const unique = new Map();
  for (const candidate of candidates) unique.set(stableStringify(candidate), candidate);
  return [...unique.values()];
}

function normalizeTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw new Error('as_of must be a full ISO timestamp with Z or a numeric timezone offset');
  }
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(':').map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth
      || hour > 23 || minute > 59 || second > 59) {
    throw new Error('as_of is not a valid calendar timestamp');
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('as_of is not a valid timestamp');
  return date;
}

function makeId(signal) {
  const digest = createHash('sha256')
    .update(stableStringify({
      pair: signal.pair,
      as_of: signal.as_of,
      side: signal.side,
      confidence: signal.confidence,
      rationale: signal.rationale,
    }))
    .digest('hex')
    .slice(0, 20);
  return `ta-${digest}`;
}

export function validateSignal(candidate, options = {}) {
  if (!isObject(candidate)) throw new Error('Signal must be a JSON object');
  if (candidate.type !== SIGNAL_TYPE) throw new Error('Signal type must be nabd_signal');
  const pair = candidate.pair;
  if (typeof pair !== 'string' || !PAIR_PATTERN.test(pair)) {
    throw new Error('pair must use Spot format such as BTC/USDT');
  }
  if (options.pair && pair !== options.pair) throw new Error(`Signal pair ${pair} does not match ${options.pair}`);

  const asOfDate = normalizeTimestamp(candidate.as_of);
  const asOf = asOfDate.toISOString();
  const side = candidate.side;
  if (!['buy', 'sell', 'hold'].includes(side)) throw new Error('side must be buy, sell, or hold');
  if (typeof candidate.confidence !== 'number' || !Number.isFinite(candidate.confidence)
      || candidate.confidence < 0 || candidate.confidence > 1) {
    throw new Error('confidence must be a number between 0 and 1');
  }
  if (candidate.source !== undefined && candidate.source !== 'tradingagents') {
    throw new Error('source must be tradingagents');
  }
  if (candidate.validation !== undefined && candidate.validation !== VALIDATION) {
    throw new Error(`validation must be ${VALIDATION}`);
  }
  const rationale = candidate.rationale === undefined ? '' : candidate.rationale;
  if (typeof rationale !== 'string' || rationale.length > 2_000) {
    throw new Error('rationale must be a string of at most 2000 characters');
  }
  const sources = candidate.sources;
  if (!Array.isArray(sources) || sources.length > 50
      || sources.some((source) => typeof source !== 'string' || source.length > 500)) {
    throw new Error('sources must be an array of at most 50 strings');
  }
  const signalId = candidate.signal_id === undefined
    ? makeId({ pair, as_of: asOf, side, confidence: candidate.confidence, rationale })
    : candidate.signal_id;
  if (typeof signalId !== 'string' || !ID_PATTERN.test(signalId)) throw new Error('signal_id is invalid');

  const now = options.now !== undefined ? normalizeTimestamp(options.now) : new Date();
  if (!options.skipFreshness) {
    const nowMs = now.getTime();
    const asOfMs = asOfDate.getTime();
    if (asOfMs > nowMs + 60_000) throw new Error('Signal timestamp is in the future');
    const maxAgeMinutes = options.maxAgeMinutes ?? 30;
    if (!Number.isFinite(maxAgeMinutes) || maxAgeMinutes <= 0) throw new Error('maxAgeMinutes must be positive');
    if (!options.historical && nowMs - asOfMs > maxAgeMinutes * 60_000) {
      throw new Error(`Signal is older than ${maxAgeMinutes} minutes`);
    }
  }

  return {
    signal_id: signalId,
    type: SIGNAL_TYPE,
    pair,
    as_of: asOf,
    side,
    confidence: candidate.confidence,
    source: 'tradingagents',
    validation: VALIDATION,
    rationale,
    sources: [...sources],
  };
}

const STORED_SIGNAL_FIELDS = new Set([
  'signal_id', 'type', 'pair', 'as_of', 'side', 'confidence',
  'source', 'validation', 'rationale', 'sources',
]);
const REQUIRED_STORED_SIGNAL_FIELDS = [
  'signal_id', 'type', 'pair', 'as_of', 'side', 'confidence',
  'source', 'validation', 'sources',
];

export function validateStoredSignal(candidate) {
  if (!isObject(candidate)) throw new Error('Stored signal must be a JSON object');
  const unknown = Object.keys(candidate).filter((key) => !STORED_SIGNAL_FIELDS.has(key));
  if (unknown.length) throw new Error(`Unknown stored signal fields: ${unknown.join(', ')}`);
  const missing = REQUIRED_STORED_SIGNAL_FIELDS.filter((key) => candidate[key] === undefined);
  if (missing.length) throw new Error(`Missing stored signal fields: ${missing.join(', ')}`);
  if (candidate.source !== 'tradingagents' || candidate.validation !== VALIDATION) {
    throw new Error('Stored signal source/validation does not match the contract');
  }
  return validateSignal(candidate, { skipFreshness: true });
}

export function extractAndValidate(input, options = {}) {
  const candidates = extractCandidates(input);
  if (candidates.length === 0) {
    throw new Error('No explicit nabd_signal object found; refusing to infer a trade from prose');
  }
  const signals = candidates.map((candidate) => validateSignal(candidate, options));
  const unique = new Map();
  for (const signal of signals) unique.set(stableStringify(signal), signal);
  if (unique.size !== 1) throw new Error('Multiple different signals found; refusing to choose one');
  return [...unique.values()][0];
}

function readExistingSignals(outputPath) {
  if (!existsSync(outputPath)) return [];
  let payload;
  try {
    if (statSync(outputPath).size > MAX_INPUT_CHARS) throw new Error('File is too large');
    const text = readFileSync(outputPath, 'utf8');
    if (text.length > MAX_INPUT_CHARS) throw new Error('File is too large');
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`Existing signal file is invalid: ${error.message}`);
  }
  if (!isObject(payload) || payload.schema !== 'nabd-signals/v1' || !Array.isArray(payload.signals)) {
    throw new Error('Existing signal file has an unsupported schema');
  }
  if (payload.signals.length > 10_000) {
    throw new Error('Existing signal file contains too many records');
  }
  return payload.signals.map((signal) => validateStoredSignal(signal));
}

export function mergeSignals(existing, incoming) {
  const signals = new Map();
  for (const raw of [...existing, incoming]) {
    const signal = validateSignal(raw, { skipFreshness: true });
    const previous = signals.get(signal.signal_id);
    if (previous && stableStringify(previous) !== stableStringify(signal)) {
      throw new Error(`Conflicting signal_id: ${signal.signal_id}`);
    }
    signals.set(signal.signal_id, signal);
  }
  const values = [...signals.values()];
  const timestamps = new Map();
  for (const signal of values) {
    const key = `${signal.pair}|${signal.as_of}`;
    const previous = timestamps.get(key);
    if (previous && stableStringify(previous) !== stableStringify(signal)) {
      throw new Error(`Conflicting signals at ${signal.pair} ${signal.as_of}`);
    }
    timestamps.set(key, signal);
  }
  return values.sort((a, b) => a.as_of.localeCompare(b.as_of) || a.signal_id.localeCompare(b.signal_id));
}

export function writeSignalFile(outputPath, signal) {
  const existing = readExistingSignals(outputPath);
  const signals = mergeSignals(existing, signal);
  const payload = { schema: 'nabd-signals/v1', signals };
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(temporary, outputPath);
  return signals;
}

export function buildPrompt(pair, now, binanceData = null, customInstruction = null) {
  const instruction = customInstruction?.trim()
    || `Analyze ${pair} using only the supplied Binance OHLCV data and information available at ${now}.`;
  const dataBlock = binanceData
    ? `\n\nLocal Binance OHLCV research input (source_id binance_ohlcv):\n${JSON.stringify(binanceData)}`
    : '';
  return `${instruction}\n\nYou are a finance research assistant, not a trade executor. Do not place orders. Do not call price_history, quote, news, or any external data tool; use only the supplied local data and safe computation tools.${dataBlock}\n\nReturn exactly one JSON object with type "nabd_signal" and these fields: pair (${pair}), as_of (ISO timestamp no later than ${now}), side (buy, sell, or hold), confidence (number from 0 to 1), rationale, and sources (array of source IDs; include binance_ohlcv when using the supplied candles). If evidence is insufficient, use side hold and confidence 0. Do not include markdown or extra text.`;
}

export function runTradingAgents({ command, args, timeoutMs = 120_000, env = process.env }) {
  return new Promise((resolve, reject) => {
    const allowed = new Set(TRADINGAGENTS_ENV_KEYS);
    const sanitizedEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => allowed.has(key)),
    );
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: sanitizedEnv });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`TradingAgents timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > MAX_INPUT_CHARS) {
        child.kill('SIGKILL');
        finish(new Error('TradingAgents output is too large'));
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_INPUT_CHARS) stderr += chunk.toString().slice(0, MAX_INPUT_CHARS - stderr.length);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code !== 0) finish(new Error(`TradingAgents exited with code ${code}`));
      else finish(null, { stdout, stderr });
    });
  });
}

function usage() {
  return `Usage:
  node hybrid_trader/tradingagents/adapter.mjs --input output.jsonl --output user_data/tradingagents_signals.json
  node hybrid_trader/tradingagents/adapter.mjs --run --pair BTC/USDT \\
    --binance-data user_data/data/binance/BTC_USDT-5m.json

Options:
  --input PATH          TradingAgents JSONL or final-answer text
  --run                 Invoke tradingagents -p PROMPT --json (requires --binance-data)
  --binance-data PATH   Local Binance OHLCV JSON, JSON.gz, or CSV for --run
  --timeframe TF        Research candle timeframe (default: 5m; m/h/d/w)
  --max-candles N       Closed candles sent to the model (default: 200, max: 5000)
  --output PATH         Signal file (default: user_data/tradingagents_signals.json)
  --pair SYMBOL         Expected Spot pair, e.g. BTC/USDT
  --prompt TEXT         Custom research instruction for --run
  --now ISO_TIMESTAMP   Evaluation time for deterministic/historical runs
  --max-age-minutes N   Live freshness limit (default: 30)
  --historical          Disable current-age limit for historical imports
  --timeout-ms N        TradingAgents process timeout (default: 120000)

TradingAgents executable: TRADINGAGENTS_BIN (default: tradingagents).
Additional CLI args: TRADINGAGENTS_ARGS as a JSON array, e.g. ["--model","openai/gpt-4o"].
`;
}

function parseArgs(argv) {
  const options = {
    output: 'user_data/tradingagents_signals.json',
    maxAgeMinutes: 30,
    timeoutMs: 120_000,
    maxCandles: 200,
    timeframe: '5m',
    historical: false,
    run: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${argument}`);
      return argv[index];
    };
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--run') options.run = true;
    else if (argument === '--historical') options.historical = true;
    else if (argument === '--input') options.input = next();
    else if (argument === '--output') options.output = next();
    else if (argument === '--pair') options.pair = next();
    else if (argument === '--prompt') options.prompt = next();
    else if (argument === '--binance-data') options.binanceData = next();
    else if (argument === '--timeframe') options.timeframe = next();
    else if (argument === '--max-candles') options.maxCandles = Number(next());
    else if (argument === '--now') options.now = next();
    else if (argument === '--max-age-minutes') options.maxAgeMinutes = Number(next());
    else if (argument === '--timeout-ms') options.timeoutMs = Number(next());
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (options.help) return options;
  if (options.run && options.input) throw new Error('Use either --run or --input, not both');
  if (!options.run && !options.input) throw new Error('Provide --input or --run');
  if (options.run && !options.pair) options.pair = 'BTC/USDT';
  if (options.run && !options.binanceData) {
    throw new Error('--run requires --binance-data so research uses local Binance OHLCV input');
  }
  if (!options.run && options.binanceData) throw new Error('--binance-data is only valid with --run');
  if (options.timeoutMs <= 0 || !Number.isFinite(options.timeoutMs)) throw new Error('timeout-ms must be positive');
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  let input;
  if (options.run) {
    const now = options.now ?? new Date().toISOString();
    options.now = now;
    const binanceData = readBinanceData(options.binanceData, {
      pair: options.pair,
      timeframe: options.timeframe,
      now,
      maxCandles: options.maxCandles,
      historical: options.historical,
    });
    const prompt = buildPrompt(options.pair, now, binanceData, options.prompt);
    const extraArgs = process.env.TRADINGAGENTS_ARGS
      ? JSON.parse(process.env.TRADINGAGENTS_ARGS)
      : [];
    if (!Array.isArray(extraArgs) || extraArgs.some((arg) => typeof arg !== 'string')) {
      throw new Error('TRADINGAGENTS_ARGS must be a JSON array of strings');
    }
    const result = await runTradingAgents({
      command: process.env.TRADINGAGENTS_BIN || 'tradingagents',
      args: ['-p', prompt, '--json', ...extraArgs],
      timeoutMs: options.timeoutMs,
      env: Object.fromEntries(
        TRADINGAGENTS_ENV_KEYS
          .filter((key) => process.env[key] !== undefined)
          .map((key) => [key, process.env[key]]),
      ),
    });
    input = result.stdout;
  } else {
    const inputStat = statSync(options.input);
    if (inputStat.size > MAX_INPUT_CHARS) throw new Error('Input file is too large');
    const inputBuffer = readFileSync(options.input);
    if (inputBuffer.length > MAX_INPUT_CHARS) throw new Error('Input file is too large');
    input = inputBuffer.toString('utf8');
    if (input.length > MAX_INPUT_CHARS) throw new Error('Input file is too large');
  }
  const signal = extractAndValidate(input, options);
  if (options.run) {
    // The adapter, not the model, attests that this local file was supplied.
    signal.sources = [...new Set([...signal.sources, 'binance_ohlcv'])];
  }
  const signals = writeSignalFile(options.output, signal);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    output: options.output,
    signal_id: signal.signal_id,
    signals: signals.length,
  }, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`ERROR: ${error.message}\n`);
    process.exitCode = 1;
  });
}
