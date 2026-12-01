// Review: run the real CLI against the hostile agent with weird paths and
// prompts, malformed output, huge output, a dying agent, a missing binary and
// concurrent runs in one folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, HOSTILE, FAKE, tmp, runCli, startCli, readJsonl, alive } from './helpers.js';

const claudeArgs = (...rest) => ['run', '--agent', 'claude', '--bin', HOSTILE, ...rest];
const codexArgs = (...rest) => ['run', '--agent', 'codex', '--bin', HOSTILE, ...rest];
const endOf = (r) => r.log.find((e) => e.type === 'shift_end');

// ---- weird paths

test('paths: spaces, unicode, quotes and $() in the working folder and --dir', () => {
  const parent = tmp();
  const weird = join(parent, `my "proj" $(echo pwned) ünï 🌙 'x'`);
  mkdirSync(weird);
  const state = join(weird, 'st ate');
  const r = runCli(
    ['run', '--agent', 'claude', '--bin', FAKE, '--dir', 'logs dir/ü', '--done-when', 'test -f "$FAKE_AGENT_STATE/done.marker"', '--', 'task'],
    { cwd: weird, env: { FAKE_AGENT_STATE: state, FAKE_AGENT_SCENARIO: 'limit,success+mark' } },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!existsSync(join(parent, 'pwned')));
  const log = readJsonl(join(weird, 'logs dir', 'ü', '.graveyard-shift', 'log.jsonl'));
  assert.equal(log.at(-1).reason, 'done_when_passed');
  const rep = spawnSync(process.execPath, [CLI, 'report', '--dir', join(weird, 'logs dir', 'ü')], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  assert.match(rep.stdout, /done-when check passed/);
});

test('paths: relative --bin is resolved against the working folder', () => {
  const dir = tmp();
  // .mjs: outside this package there is no "type": "module", and Node 18
  // doesn't detect ESM syntax on its own (Node 22 does).
  copyFileSync(HOSTILE, join(dir, 'agent.mjs'));
  chmodSync(join(dir, 'agent.mjs'), 0o755);
  const r = runCli(['run', '--agent', 'claude', '--bin', './agent.mjs', '--', 'task'], { cwd: dir });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// ---- weird prompts

test('prompt starting with "-" cannot be read as a flag by claude', () => {
  const r = runCli(claudeArgs('--', '-fix the tests', '--model', 'x'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const a = r.calls[0].args;
  const i = a.indexOf('-fix the tests');
  // Safe if the prompt is not in argv (stdin) or follows a "--" end-of-options marker.
  assert.ok(i === -1 || a.slice(0, i).includes('--'), `argv: ${JSON.stringify(a)}`);
});

test('prompt starting with "-" cannot be read as a flag by codex', () => {
  const r = runCli(codexArgs('--', '-fix the tests'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const a = r.calls[0].args;
  const i = a.indexOf('-fix the tests');
  assert.ok(i === -1 || a.slice(0, i).includes('--'), `argv: ${JSON.stringify(a)}`);
});

test('--prompt=-x and --prompt-file are accepted by graveyard-shift itself', () => {
  const r = runCli(claudeArgs('--prompt=-x'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const dir = tmp();
  writeFileSync(join(dir, 'p.md'), '--dangerous looking\n');
  const r2 = runCli(claudeArgs('--prompt-file', 'p.md'), { cwd: dir });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
});

test('unicode prompt reaches the agent byte for byte', () => {
  const p = 'Réparer les tests 🌙 修复测试 اختبار é ‍👩‍💻 "quotes" $HOME `ls` \\n';
  const r = runCli(claudeArgs('--', p));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // Builder change for M4: the prompt now goes on stdin, not argv.
  assert.equal(r.calls[0].stdin, p);
  assert.ok(!r.calls[0].args.includes(p));
});

test('report does not cut an emoji in half when shortening the task', () => {
  const p = `${'a'.repeat(88)}🌙 and more`;
  const r = runCli(claudeArgs('--', p));
  assert.equal(r.status, 0);
  const rep = spawnSync(process.execPath, [CLI, 'report'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  assert.ok(!rep.stdout.includes('�'), rep.stdout.split('\n')[1]);
});

test('very long prompt (200 KB) either works or fails with a clear message', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'big.md'), 'x'.repeat(200 * 1024));
  const r = runCli(claudeArgs('--prompt-file', 'big.md'), { cwd: dir });
  assert.ok(r.status === 0 || /too long|too large/i.test(r.stdout + r.stderr), `exit ${r.status}: ${(r.stdout + r.stderr).slice(-300)}`);
});

test('a done-when check that prints a NUL byte still lets the shift resume', () => {
  const r = runCli(claudeArgs('--done-when', "printf 'FAIL\\000binary'; test -f .ok || { touch .ok; exit 1; }", '--', 'task'), {
    env: { HOSTILE_SCENARIO: 'success' },
  });
  assert.equal(r.calls.length, 2, r.stdout);
  assert.equal(r.status, 0, r.stdout);
});

// ---- malformed stream-json

for (const step of ['null-block', 'content-number']) {
  test(`malformed but valid JSON (${step}) does not crash the shift`, () => {
    const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: step } });
    assert.ok(!/TypeError/.test(r.stderr), r.stderr.split('\n').slice(0, 3).join('\n'));
    assert.ok(endOf(r), 'shift_end should be logged');
  });
}

test('malformed codex file_change item does not crash the shift', () => {
  const r = runCli(codexArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'codex-changes-null' } });
  assert.ok(!/TypeError/.test(r.stderr), r.stderr.split('\n').slice(0, 3).join('\n'));
  assert.ok(endOf(r), 'shift_end should be logged');
});

test('junk lines (BOM, CRLF, truncated JSON, scalars, wrong types) are tolerated', () => {
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'garbage' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(endOf(r).reason, 'agent_finished');
});

test('huge output: one 5 MB line plus 20k lines', () => {
  const t0 = Date.now();
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'huge-output' }, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr.slice(-500));
  assert.ok(Date.now() - t0 < 30_000, `took ${Date.now() - t0}ms`);
  const raw = readFileSync(join(r.dir, '.graveyard-shift', 'runs', endOf(r).shift, 'attempt-1.jsonl'), 'utf8');
  assert.ok(raw.length > 5 * 1024 * 1024);
});

// ---- dying agent

test('agent killed mid-run (SIGKILL) stops with an agent error, no wait', () => {
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'killed-mid-run' } });
  assert.equal(r.status, 1, r.stdout);
  assert.equal(endOf(r).reason, 'agent_error');
  assert.equal(r.log.filter((e) => e.type === 'wait').length, 0);
});

test('agent killed mid-run: the log says which signal killed it', () => {
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'killed-mid-run' } });
  const end = r.log.find((e) => e.type === 'attempt_end');
  assert.ok(end.signal === 'SIGKILL' || end.exitCode === 137, JSON.stringify(end));
});

test('agent that talked about a limit and then crashed is an error, not a limit', () => {
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'killed-after-limit-talk' } });
  assert.equal(endOf(r).reason, 'agent_error', r.stdout);
  assert.equal(r.status, 1);
});

test('successful run whose summary quotes a limit message is not resumed', () => {
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'success-mentions-limit' } });
  assert.equal(r.calls.length, 1, `agent was run ${r.calls.length} times`);
  assert.equal(r.status, 0);
});

test('agent exits but a background grandchild keeps stdout open: shift does not hang', () => {
  const t0 = Date.now();
  const r = runCli(claudeArgs('--', 'task'), { env: { HOSTILE_SCENARIO: 'orphan-stdout' }, timeout: 40_000 });
  const took = Date.now() - t0;
  const gc = Number(readFileSync(join(r.dir, 'hostile-state', 'grandchild-pid'), 'utf8'));
  if (alive(gc)) process.kill(gc);
  assert.equal(r.status, 0);
  assert.ok(took < 8_000, `took ${took}ms (grandchild sleeps 15s)`);
});

// ---- missing / broken agent binary

test('missing default binary: clear message naming it', () => {
  const r = runCli(['run', '--agent', 'claude', '--', 'task'], { env: { PATH: '/nonexistent' } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /could not find "claude"/);
  assert.equal(endOf(r).reason, 'agent_error');
});

test('--bin pointing at a directory or a non-executable file: exit 1, no stack trace', () => {
  for (const bin of [tmp(), (() => {
    const f = join(tmp(), 'noexec.js');
    writeFileSync(f, '#!/bin/sh\necho hi\n');
    return f;
  })()]) {
    const r = runCli(['run', '--agent', 'claude', '--bin', bin, '--', 'task']);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(!/\n\s+at /.test(r.stderr), r.stderr);
  }
});

test('--dir pointing at a file: usage error, no stack trace', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'afile'), 'x');
  const r = runCli(claudeArgs('--dir', 'afile', '--', 'task'), { cwd: dir });
  assert.ok(!/\n\s+at /.test(r.stderr), r.stderr);
  assert.equal(r.status, 2, r.stderr);
});

test('--max-resumes with an empty value is rejected, not read as 0', () => {
  const r = runCli(claudeArgs('--max-resumes=', '--', 'task'));
  assert.equal(r.status, 2, r.stdout);
});

// ---- sessions

test('codex: no thread id + failing check must not fall back to `resume --last`', () => {
  const r = runCli(codexArgs('--done-when', 'false', '--', 'task'), { env: { HOSTILE_SCENARIO: 'codex-no-thread' } });
  for (const c of r.calls.slice(1)) assert.ok(!c.args.includes('--last'), `resumed with ${JSON.stringify(c.args)}`);
});

test('.graveyard-shift/ does not show up as untracked in the user\'s git repo', () => {
  const dir = tmp();
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const r = runCli(claudeArgs('--', 'task'), { cwd: dir, env: { HOSTILE_STATE: join(tmp(), 'st') } });
  assert.equal(r.status, 0);
  const st = spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout;
  assert.ok(!st.includes('.graveyard-shift'), st);
});

// ---- concurrent runs in the same folder

test('concurrent runs in one folder: both logged cleanly as separate shifts', async () => {
  const dir = tmp();
  const env = (n) => ({ GRAVEYARD_SHIFT_FAKE_NOW: '', HOSTILE_SCENARIO: 'slow', HOSTILE_STATE: join(dir, `st${n}`) });
  const a = startCli(claudeArgs('--', 'task A'), { cwd: dir, env: env(1) });
  const b = startCli(claudeArgs('--', 'task B'), { cwd: dir, env: env(2) });
  const [ea, eb] = await Promise.all([a.exited, b.exited]);
  assert.equal(ea.code, 0, a.stderr);
  assert.equal(eb.code, 0, b.stderr);
  const log = readJsonl(join(dir, '.graveyard-shift', 'log.jsonl'));
  const ids = new Set(log.map((e) => e.shift));
  assert.equal(ids.size, 2);
  for (const id of ids) {
    assert.equal(log.filter((e) => e.shift === id && e.type === 'shift_end').length, 1);
  }
  const rep = spawnSync(process.execPath, [CLI, 'report', '--all', '--json'], { cwd: dir, encoding: 'utf8' });
  assert.equal(JSON.parse(rep.stdout).length, 2);
});

test('concurrent runs in one folder: the second one warns or refuses', async () => {
  const dir = tmp();
  const env = (n) => ({ GRAVEYARD_SHIFT_FAKE_NOW: '', HOSTILE_SCENARIO: 'slow', HOSTILE_STATE: join(dir, `st${n}`) });
  const a = startCli(claudeArgs('--', 'task A'), { cwd: dir, env: env(1) });
  await a.waitFor(/session/);
  const b = startCli(claudeArgs('--', 'task B'), { cwd: dir, env: env(2) });
  await Promise.all([a.exited, b.exited]);
  assert.match(b.stdout + b.stderr, /already running|another shift|lock/i);
});
