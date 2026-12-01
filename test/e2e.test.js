// End to end: run the real CLI as a child process against the fake agent
// (test/fixtures/fake-agent.js), with a fake clock so an overnight wait takes
// no time. Checks exit codes, the exact argv each agent got, log.jsonl and the
// report command.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(root, 'bin', 'graveyard-shift.js');
const FAKE = join(root, 'test', 'fixtures', 'fake-agent.js');

function run(args, { env = {}, cwd } = {}) {
  const dir = cwd || mkdtempSync(join(tmpdir(), 'gs-e2e-'));
  const state = join(dir, 'fake-state');
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      TZ: 'UTC',
      GRAVEYARD_SHIFT_FAKE_NOW: '2026-12-01T23:10:00Z',
      FAKE_AGENT_STATE: state,
      ...env,
    },
    timeout: 30_000,
  });
  const callsFile = join(state, 'calls.jsonl');
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const promptsFile = join(state, 'prompts.jsonl');
  const prompts = existsSync(promptsFile)
    ? readFileSync(promptsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const logFile = join(dir, '.graveyard-shift', 'log.jsonl');
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { ...r, dir, state, calls, prompts, log };
}

test('claude: limit with reset time, then success, resumes the same session', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'fix the failing tests', '--permission-mode', 'acceptEdits'], {
    env: { FAKE_AGENT_SCENARIO: 'limit,success', FAKE_RESET: '3am (UTC)' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.calls.length, 2);

  const [first, second] = r.calls;
  assert.deepEqual(first.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
  // The prompt goes on stdin, never argv, so "-x" prompts and huge prompts are safe.
  assert.equal(r.prompts[0], 'fix the failing tests');
  assert.ok(!first.includes('fix the failing tests'));
  assert.match(r.prompts[1], /usage limit has reset/);
  const sid = first[first.indexOf('--session-id') + 1];
  assert.match(sid, /^[0-9a-f-]{36}$/);
  assert.equal(second[second.indexOf('--resume') + 1], sid);
  // User flags are passed through untouched, and nothing else is added.
  assert.deepEqual(first.slice(-2), ['--permission-mode', 'acceptEdits']);
  assert.deepEqual(second.slice(-2), ['--permission-mode', 'acceptEdits']);
  for (const call of r.calls) {
    assert.ok(!call.includes('--dangerously-skip-permissions'));
    assert.ok(!call.some((a) => a.startsWith('--allowedTools')));
  }

  const wait = r.log.find((e) => e.type === 'wait');
  assert.equal(wait.wakeAt, '2026-12-02T03:02:00.000Z'); // 3am reset + 2m buffer
  const end = r.log.find((e) => e.type === 'shift_end');
  assert.equal(end.reason, 'agent_finished');
  assert.equal(end.resumes, 1);
  assert.match(r.stdout, /waiting 3h 52m until/);
  assert.match(r.stdout, /outcome {3}agent finished/);
});

test('claude: epoch-style message (older Claude Code)', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'task'], {
    env: { FAKE_AGENT_SCENARIO: 'limit-epoch,success', FAKE_RESET_EPOCH: String(Date.parse('2026-12-02T01:00:00Z') / 1000) },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.log.find((e) => e.type === 'limit').resetAt, '2026-12-02T01:00:00.000Z');
});

test('claude: rate_limit_event resetsAt is used when the text has no time', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'task'], {
    env: { FAKE_AGENT_SCENARIO: 'limit-event,success', FAKE_RESET_EPOCH: String(Date.parse('2026-12-02T02:30:00Z') / 1000) },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.log.find((e) => e.type === 'wait').wakeAt, '2026-12-02T02:32:00.000Z');
});

test('codex: limit then success resumes the thread with `exec --json resume <id>`', () => {
  const r = run(['run', '--agent', 'codex', '--bin', FAKE, '--', 'fix the failing tests', '--sandbox', 'workspace-write'], {
    env: { FAKE_AGENT_SCENARIO: 'limit,success', FAKE_RESET: '6:34 AM' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.calls[0], ['exec', '--json', '--sandbox', 'workspace-write', '-']);
  assert.deepEqual(r.calls[1], ['exec', '--json', '--sandbox', 'workspace-write', 'resume', '0199a213-81c0-7800-8aa1-bbab2a035a53', '-']);
  assert.equal(r.prompts[0], 'fix the failing tests');
  assert.equal(r.log.find((e) => e.type === 'limit').resetAt, '2026-12-02T06:34:00.000Z');
});

test('non-limit error stops with exit 1 and no wait', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'task'], { env: { FAKE_AGENT_SCENARIO: 'error' } });
  assert.equal(r.status, 1);
  assert.equal(r.calls.length, 1);
  assert.equal(r.log.filter((e) => e.type === 'wait').length, 0);
  assert.equal(r.log.at(-1).reason, 'agent_error');
});

test('--done-when keeps the agent going until the check passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-e2e-'));
  const marker = join(dir, 'fake-state', 'done.marker');
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--done-when', `test -f "${marker}"`, '--', 'task'], {
    cwd: dir,
    env: { FAKE_AGENT_SCENARIO: 'success,limit,success+mark', FAKE_RESET: '2am (UTC)' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.calls.length, 3);
  assert.match(r.prompts[1], /still fails/);
  assert.equal(r.log.at(-1).reason, 'done_when_passed');
});

test('--until stops a shift whose next reset is too late', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--until', '02:00', '--', 'task'], {
    env: { FAKE_AGENT_SCENARIO: 'limit,success', FAKE_RESET: '3am (UTC)' },
  });
  assert.equal(r.status, 3);
  assert.equal(r.calls.length, 1);
  assert.equal(r.log.at(-1).reason, 'until_reached');
});

test('--max-resumes caps the number of resumes', () => {
  const r = run(['run', '--agent', 'codex', '--bin', FAKE, '--max-resumes', '2', '--', 'task'], {
    env: { FAKE_AGENT_SCENARIO: 'limit-later' },
  });
  assert.equal(r.status, 3);
  assert.equal(r.calls.length, 3);
  assert.equal(r.log.at(-1).reason, 'max_resumes');
});

test('report reads the log and prints the morning summary', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'nightly refactor'], {
    env: { FAKE_AGENT_SCENARIO: 'limit,limit-later,success', FAKE_RESET: '3am (UTC)' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const rep = spawnSync(process.execPath, [CLI, 'report'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  assert.equal(rep.status, 0);
  assert.match(rep.stdout, /task {6}nightly refactor/);
  assert.match(rep.stdout, /runs {6}3 \(1 start \+ 2 resumes\)/);
  assert.match(rep.stdout, /limits {4}2 hit/);
  assert.match(rep.stdout, /waited {4}4h 22m over 2 waits/);
  assert.match(rep.stdout, /outcome {3}agent finished/);
  const json = spawnSync(process.execPath, [CLI, 'report', '--json'], { cwd: r.dir, encoding: 'utf8' });
  const data = JSON.parse(json.stdout);
  assert.equal(data.runs, 3);
  assert.equal(data.reason, 'agent_finished');
});

test('agent missing from PATH is a clear error, not a crash', () => {
  const r = run(['run', '--agent', 'claude', '--bin', '/nonexistent/claude', '--', 'task']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /could not find/);
});

test('usage errors exit 2', () => {
  assert.equal(run(['run', '--agent', 'gemini', '--', 'x']).status, 2);
  assert.equal(run(['run', '--agent', 'claude']).status, 2);
  assert.equal(run(['run', '--agent', 'claude', '--', 'x', '--output-format', 'json']).status, 2);
  assert.equal(run(['run', '--agent', 'claude', '--until', 'later', '--', 'x']).status, 2);
});

test('an unquoted multi-word prompt is refused, not split between stdin and argv', () => {
  const r = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'Fix', 'the', 'tests']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Quote the whole prompt/);
  assert.equal(r.calls.length, 0);
  // Flags after a quoted prompt are still fine, including variadic values.
  const ok = run(['run', '--agent', 'claude', '--bin', FAKE, '--', 'Fix the tests', '--allowedTools', 'Read', 'Edit']);
  assert.equal(ok.status, 0, ok.stderr);
});

test('demo runs end to end and removes its temp folder', () => {
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('graveyard-shift-demo-')));
  const r = spawnSync(process.execPath, [CLI, 'demo'], { encoding: 'utf8', env: { ...process.env }, timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /done-when check passed/);
  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('graveyard-shift-demo-') && !before.has(n));
  assert.deepEqual(after, []);
});
