// Shared helpers for the independent review tests (not part of `npm test`;
// run with `node --test test/review/`).

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = join(ROOT, 'bin', 'graveyard-shift.js');
export const HOSTILE = join(ROOT, 'test', 'review', 'fixtures', 'hostile-agent.js');
export const FAKE = join(ROOT, 'test', 'fixtures', 'fake-agent.js');
chmodSync(HOSTILE, 0o755);

export function tmp(prefix = 'gs-review-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

export function baseEnv(dir, extra = {}) {
  return {
    ...process.env,
    TZ: 'UTC',
    GRAVEYARD_SHIFT_FAKE_NOW: '2026-12-01T23:10:00Z',
    HOSTILE_STATE: join(dir, 'hostile-state'),
    FAKE_AGENT_STATE: join(dir, 'fake-state'),
    ...extra,
  };
}

/** Run the CLI to completion. */
export function runCli(args, { cwd, env = {}, timeout = 30_000 } = {}) {
  const dir = cwd || tmp();
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: baseEnv(dir, env),
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ...r,
    dir,
    calls: readJsonl(join(dir, 'hostile-state', 'calls.jsonl')),
    log: readJsonl(join(dir, '.graveyard-shift', 'log.jsonl')),
  };
}

/** Start the CLI in the background; resolves helpers to wait for output and exit. */
export function startCli(args, { cwd, env = {} } = {}) {
  const dir = cwd || tmp();
  const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: baseEnv(dir, env), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.stderr.on('data', (c) => (stderr += c));
  const exited = new Promise((res) => child.on('exit', (code, signal) => res({ code, signal })));
  return {
    child,
    dir,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    exited,
    async waitFor(re, ms = 10_000) {
      const t0 = Date.now();
      while (!re.test(stdout + stderr)) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`);
        await sleep(25);
      }
    },
    async exitWithin(ms) {
      return Promise.race([exited, sleep(ms).then(() => null)]);
    },
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
