// Review: Ctrl+C / SIGTERM while waiting, while the agent runs, while the
// --done-when check runs, and with an agent that ignores SIGINT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOSTILE, startCli, readJsonl, sleep, alive } from './helpers.js';

const claudeArgs = (...rest) => ['run', '--agent', 'claude', '--bin', HOSTILE, ...rest];
const realClock = { GRAVEYARD_SHIFT_FAKE_NOW: '' };

async function pidOf(dir, n = 1, ms = 10_000) {
  const f = join(dir, 'hostile-state', `pid-${n}`);
  const t0 = Date.now();
  while (!existsSync(f)) {
    if (Date.now() - t0 > ms) throw new Error('agent never started');
    await sleep(25);
  }
  return Number(readFileSync(f, 'utf8'));
}

function cleanup(...pids) {
  for (const p of pids) if (p && alive(p)) process.kill(p, 'SIGKILL');
}

test('SIGINT during a wait: exits 130 at once and logs the shift as interrupted', async () => {
  const s = startCli(claudeArgs('--backoff', '10m', '--', 'task'), { env: { ...realClock, HOSTILE_SCENARIO: 'limit-later' } });
  await s.waitFor(/waiting 10m/);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(3000);
  cleanup(s.child.pid);
  assert.ok(e, 'did not exit within 3s');
  assert.equal(e.code, 130);
  const end = readJsonl(join(s.dir, '.graveyard-shift', 'log.jsonl')).find((x) => x.type === 'shift_end');
  assert.equal(end.reason, 'interrupted');
  assert.ok(end.waitedMs < 60_000, `waitedMs ${end.waitedMs}`);
});

test('SIGINT while the agent runs: agent is stopped, exit 130', async () => {
  const s = startCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'sleep' } });
  const pid = await pidOf(s.dir);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(5000);
  await sleep(200);
  const agentAlive = alive(pid);
  cleanup(pid, s.child.pid);
  assert.ok(e, 'did not exit within 5s');
  assert.equal(e.code, 130);
  assert.equal(agentAlive, false, 'agent still running');
});

test('SIGTERM while the agent runs: shift_end is written', async () => {
  const s = startCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'sleep' } });
  const pid = await pidOf(s.dir);
  s.child.kill('SIGTERM');
  const e = await s.exitWithin(5000);
  cleanup(pid, s.child.pid);
  assert.ok(e, 'did not exit within 5s');
  assert.ok([130, 143].includes(e.code), `exit ${e.code}`);
  assert.ok(readJsonl(join(s.dir, '.graveyard-shift', 'log.jsonl')).some((x) => x.type === 'shift_end'));
});

test('agent that ignores SIGINT is still stopped after one Ctrl+C (escalates)', async () => {
  const s = startCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'ignore-sigint' } });
  const pid = await pidOf(s.dir);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(8000);
  const agentAlive = alive(pid);
  cleanup(pid, s.child.pid);
  assert.ok(e, 'graveyard-shift still running 8s after Ctrl+C (agent ignores SIGINT, no escalation)');
  assert.equal(agentAlive, false);
});

test('second Ctrl+C force-quits without leaving the agent running', async () => {
  const s = startCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'ignore-sigint' } });
  const pid = await pidOf(s.dir);
  s.child.kill('SIGINT');
  await sleep(300);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(3000);
  await sleep(300);
  const agentAlive = alive(pid);
  cleanup(pid, s.child.pid);
  assert.ok(e, 'did not exit after the second Ctrl+C');
  assert.equal(e.code, 130);
  assert.equal(agentAlive, false, 'agent left running as an orphan after force-quit');
});

test('Ctrl+C during the --done-when check does not start another agent run', async () => {
  const s = startCli(claudeArgs('--done-when', 'sleep 3; exit 1', '--', 'task'), { env: { HOSTILE_SCENARIO: 'success' } });
  await s.waitFor(/checking: sleep 3/);
  await sleep(200);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(8000);
  cleanup(s.child.pid);
  const calls = readJsonl(join(s.dir, 'hostile-state', 'calls.jsonl'));
  assert.ok(e, 'did not exit');
  assert.equal(e.code, 130);
  assert.equal(calls.length, 1, `agent was started ${calls.length} times; the 2nd start came after Ctrl+C`);
});
