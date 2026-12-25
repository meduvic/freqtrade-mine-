import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  extractAndValidate,
  extractCandidates,
  validateSignal,
  writeSignalFile,
} from '../tradingagents/adapter.mjs';

const NOW = '2026-12-25T10:05:00.000Z';
const signal = (overrides = {}) => ({
  type: 'nabd_signal',
  pair: 'BTC/USDT',
  as_of: '2026-12-25T10:00:00.000Z',
  side: 'buy',
  confidence: 0.8,
  rationale: 'Research example',
  sources: ['e1'],
  ...overrides,
});
const envelope = (answer, extra = {}) => ({
  v: 1,
  seq: 1,
  ts: NOW,
  session: 'session-test',
  event: { type: 'turn.completed', answer },
  ...extra,
});
const options = { now: NOW };

test('reads only the main turn.completed answer from TradingAgents JSONL', () => {
  const toolEvent = {
    v: 1, seq: 0, session: 'session-test',
    event: { type: 'tool.called', call: 'calc-1', name: 'calc', args: { expression: '1 + 1' } },
  };
  const toolResult = {
    v: 1, seq: 1, session: 'session-test',
    event: { type: 'tool.completed', call: 'calc-1', summary: '2' },
  };
  const finalEvent = envelope(`Research complete\n\`\`\`json\n${JSON.stringify(signal())}\n\`\`\``);
  const input = `${JSON.stringify(toolEvent)}\n${JSON.stringify(toolResult)}\n${JSON.stringify(finalEvent)}\n`;
  const candidates = extractCandidates(input);
  assert.equal(candidates.length, 1);
  const validated = extractAndValidate(input, options);
  assert.equal(validated.side, 'buy');
  assert.equal(validated.source, 'tradingagents');
  assert.equal(validated.validation, 'nabd-v1');
});

test('does not promote a signal found only in a tool event or sub-agent report', () => {
  const hidden = signal({ signal_id: 'hidden' });
  const toolEvent = {
    v: 1, seq: 0, session: 'session-test',
    event: { type: 'tool.called', args: hidden },
  };
  const subAgentEvent = {
    v: 1, seq: 1, session: 'session-test', run: 't1.sub', parent: 't1.main',
    event: { type: 'agent.completed', report: JSON.stringify(hidden) },
  };
  assert.throws(() => extractCandidates(JSON.stringify(toolEvent)), /Unsafe or unverified/);
  const subAgentOnly = JSON.stringify(subAgentEvent);
  assert.deepEqual(extractCandidates(subAgentOnly), []);
  assert.throws(() => extractAndValidate(subAgentOnly, options), /No explicit nabd_signal/);
});

test('rejects a valid final signal if an external market-data tool was used', () => {
  const external = {
    v: 1, seq: 0, session: 'session-test',
    event: { type: 'tool.called', call: 'history-1', name: 'price_history', args: { symbol: 'BTC-USD' } },
  };
  const input = `${JSON.stringify(external)}\n${JSON.stringify(envelope(JSON.stringify(signal())))}`;
  assert.throws(() => extractAndValidate(input, options), /Unsafe or unverified/);
});

test('rejects a tool result without a verified safe call', () => {
  const result = {
    v: 1, seq: 0, session: 'session-test',
    event: { type: 'tool.completed', call: 'missing-call', summary: 'external data' },
  };
  assert.throws(() => extractCandidates(JSON.stringify(result)), /Unverified TradingAgents tool result/);
});

test('accepts a direct explicit signal and normalizes its timestamp', () => {
  const result = extractAndValidate(JSON.stringify(signal({
    as_of: '2026-12-25T12:00:00+02:00',
  })), options);
  assert.equal(result.as_of, '2026-12-25T10:00:00.000Z');
  assert.match(result.signal_id, /^ta-[a-f0-9]{20}$/);
  const pretty = extractAndValidate(JSON.stringify(signal(), null, 2), options);
  assert.equal(pretty.pair, 'BTC/USDT');
});

test('rejects malformed structured fragments instead of reading nested tool arguments', () => {
  const hidden = signal({ signal_id: 'hidden-tool-argument' });
  const prettyToolEvent = `{
    "v": 1,
    "event": {"type":"tool.called","call":"x","name":"price_history","args":${JSON.stringify(hidden)}}
  }`;
  assert.throws(() => extractCandidates(prettyToolEvent), /Unsafe or unverified/);
  assert.throws(() => extractCandidates(`${prettyToolEvent}\n}`), /Malformed JSON\/JSONL/);
});

test('rejects mixed JSONL and unparsed lines instead of ignoring tool events', () => {
  const input = `not a JSON event\n${JSON.stringify(envelope(JSON.stringify(signal())))}`;
  assert.throws(() => extractCandidates(input), /Mixed JSONL/);
});

test('rejects prose and incomplete or inconsistent signal objects', () => {
  assert.throws(() => extractAndValidate('Buy BTC now because it looks cheap', options), /No explicit/);
  assert.throws(() => validateSignal(signal({ pair: 'btc/usdt' }), options), /pair/);
  assert.throws(() => validateSignal(signal({ confidence: 1.2 }), options), /confidence/);
  assert.throws(() => validateSignal(signal({ sources: 'e1' }), options), /sources/);
  assert.throws(() => validateSignal(signal({ signal_id: null }), options), /signal_id/);
  assert.throws(() => validateSignal(signal({ rationale: null }), options), /rationale/);
  assert.throws(() => validateSignal(signal({ as_of: '2026-12-25T10:00:00' }), options), /timezone/);
  const { pair, ...missingPair } = signal();
  assert.throws(() => validateSignal(missingPair, options), /pair/);
});

test('enforces freshness unless an explicit historical import is requested', () => {
  const old = signal({ as_of: '2026-12-25T09:00:00.000Z' });
  assert.throws(() => validateSignal(old, options), /older than/);
  assert.equal(validateSignal(old, { ...options, historical: true }).side, 'buy');
  assert.throws(
    () => validateSignal(signal({ as_of: '2026-12-25T10:10:00.000Z' }), options),
    /future/,
  );
});

test('rejects conflicting signals instead of choosing one', () => {
  const first = JSON.stringify(signal({ signal_id: 'one' }));
  const second = JSON.stringify(signal({ signal_id: 'two', side: 'sell' }));
  const input = `${JSON.stringify(envelope(first))}\n${JSON.stringify(envelope(second))}\n`;
  assert.throws(() => extractAndValidate(input, options), /Multiple different signals/);
  const duplicate = `${JSON.stringify(envelope(first))}\n${JSON.stringify(envelope(first))}\n`;
  assert.equal(extractAndValidate(duplicate, options).signal_id, 'one');
});

test('writes an atomic signal file and rejects conflicting existing records', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-adapter-'));
  const output = path.join(directory, 'signals.json');
  const first = validateSignal(signal({ signal_id: 'first' }), options);
  writeSignalFile(output, first);
  const payload = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(payload.schema, 'nabd-signals/v1');
  assert.equal(payload.signals.length, 1);

  const second = validateSignal(signal({
    signal_id: 'second', as_of: '2026-12-25T10:01:00.000Z', side: 'hold',
  }), options);
  writeSignalFile(output, second);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).signals.length, 2);

  const conflict = validateSignal(signal({
    signal_id: 'third', as_of: '2026-12-25T10:00:00.000Z', side: 'sell',
  }), options);
  assert.throws(() => writeSignalFile(output, conflict), /Conflicting signals/);
});

test('CLI writes validated output and returns a failure for prose', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-cli-'));
  const input = path.join(directory, 'output.jsonl');
  const output = path.join(directory, 'signals.json');
  const finalAnswer = JSON.stringify(signal({ signal_id: 'cli' }));
  writeFileSync(input, `${JSON.stringify(envelope(finalAnswer))}\n`);
  const adapter = fileURLToPath(new URL('../tradingagents/adapter.mjs', import.meta.url));
  const good = spawnSync(process.execPath, [
    adapter, '--input', input, '--output', output, '--now', NOW,
  ], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).signals[0].signal_id, 'cli');

  const badInput = path.join(directory, 'prose.txt');
  const badOutput = path.join(directory, 'should-not-exist.json');
  writeFileSync(badInput, 'sell BTC because the model says so');
  const bad = spawnSync(process.execPath, [
    adapter, '--input', badInput, '--output', badOutput, '--now', NOW,
  ], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /No explicit nabd_signal/);
});

test('CLI rejects an oversized input before writing a signal file', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-large-input-'));
  const input = path.join(directory, 'large.jsonl');
  const output = path.join(directory, 'signals.json');
  writeFileSync(input, 'x'.repeat(4 * 1024 * 1024 + 1));
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('../tradingagents/adapter.mjs', import.meta.url)),
    '--input', input, '--output', output, '--now', NOW,
  ], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /too large/);
  assert.equal(existsSync(output), false);
});

test('run mode requires local Binance data and records its source using a fake CLI', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-run-'));
  const data = path.join(directory, 'binance.json');
  writeFileSync(data, JSON.stringify([
    [Date.parse('2026-12-25T09:55:00Z'), 100, 102, 99, 101, 10],
    [Date.parse('2026-12-25T10:00:00Z'), 101, 103, 100, 102, 11],
  ]));
  const fake = path.join(directory, 'fake-tradingagents.mjs');
  const promptOutput = path.join(directory, 'prompt.txt');
  const envOutput = path.join(directory, 'child-env.json');
  writeFileSync(fake, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const prompt = process.argv[3];
writeFileSync(${JSON.stringify(promptOutput)}, prompt);
writeFileSync(${JSON.stringify(envOutput)}, JSON.stringify(process.env));
const answer = { type: 'nabd_signal', pair: 'BTC/USDT', as_of: '2026-12-25T10:00:00.000Z', side: 'hold', confidence: 0, rationale: 'fake test', sources: ['binance_ohlcv'] };
process.stdout.write(JSON.stringify({ v: 1, seq: 1, session: 'fake', event: { type: 'turn.completed', answer: JSON.stringify(answer) } }) + '\\n');
`);
  chmodSync(fake, 0o755);
  const output = path.join(directory, 'signals.json');
  const env = {
    ...process.env,
    TRADINGAGENTS_BIN: fake,
    TRADINGAGENTS_ARGS: '[]',
    BINANCE_API_KEY: 'must-not-reach-model',
    FREQTRADE_PASSWORD: 'must-not-reach-model',
    NABD_SIGNAL_FILE: 'must-not-reach-model',
    TAURIC_API_KEY: 'must-not-reach-model',
  };
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('../tradingagents/adapter.mjs', import.meta.url)),
    '--run', '--pair', 'BTC/USDT', '--binance-data', data,
    '--now', NOW, '--output', output,
  ], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const prompt = readFileSync(promptOutput, 'utf8');
  assert.match(prompt, /binance_ohlcv/);
  assert.match(prompt, /"exchange":"binance"/);
  const childEnv = JSON.parse(readFileSync(envOutput, 'utf8'));
  assert.equal(childEnv.BINANCE_API_KEY, undefined);
  assert.equal(childEnv.FREQTRADE_PASSWORD, undefined);
  assert.equal(childEnv.NABD_SIGNAL_FILE, undefined);
  assert.equal(childEnv.TAURIC_API_KEY, undefined);
  const payload = JSON.parse(readFileSync(output, 'utf8'));
  assert.ok(payload.signals[0].sources.includes('binance_ohlcv'));

  const missing = spawnSync(process.execPath, [
    fileURLToPath(new URL('../tradingagents/adapter.mjs', import.meta.url)),
    '--run', '--pair', 'BTC/USDT', '--now', NOW,
  ], { encoding: 'utf8', env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /requires --binance-data/);
});
