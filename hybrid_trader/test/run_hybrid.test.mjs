import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('../scripts/run_hybrid.sh', import.meta.url));

function mockRuntime() {
  const directory = mkdtempSync(path.join(tmpdir(), 'nabd-run-hybrid-'));
  const executable = path.join(directory, 'freqtrade');
  const args = path.join(directory, 'args.txt');
  writeFileSync(executable, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${args}"\n`);
  chmodSync(executable, 0o755);
  return { directory, executable, args };
}

test('download passes the selected config without making a real exchange call', () => {
  const { directory, executable, args } = mockRuntime();
  const config = path.join(directory, 'config.json');
  writeFileSync(config, JSON.stringify({ dry_run: true }));
  const result = spawnSync(script, ['download'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FREQTRADE_RUNTIME: 'native',
      FREQTRADE_BIN: executable,
      FREQTRADE_CONFIG: config,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const invocation = readFileSync(args, 'utf8');
  assert.match(invocation, /download-data\n--config\n/);
  assert.ok(invocation.includes(config));
});

test('backtest refuses dry_run false before invoking Freqtrade', () => {
  const { directory, executable, args } = mockRuntime();
  const config = path.join(directory, 'unsafe.json');
  writeFileSync(config, JSON.stringify({ dry_run: false }));
  const result = spawnSync(script, ['backtest'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FREQTRADE_RUNTIME: 'native',
      FREQTRADE_BIN: executable,
      FREQTRADE_CONFIG: config,
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dry_run/);
  assert.equal(existsSync(args), false);
});
