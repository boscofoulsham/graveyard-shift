// Review round 2: new variants of the round-1 high/medium findings that the
// existing tests don't cover, plus regression probes for the fixes
// (process groups, the 1.5s stdout drain, the stdin prompt path).
//
// Uses a small scripted stub agent written to a temp folder: each invocation
// runs one step of STUB_PLAN (JSON array; the last step repeats).
//
// Tests marked { todo } document a round-2 finding: they run, but a failure
// doesn't fail `npm test`. Drop the todo once the finding is fixed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, tmp, runCli, startCli, readJsonl, sleep, alive, baseEnv } from './helpers.js';

const STUB_DIR = tmp('gs-r2-stub-');
const STUB = join(STUB_DIR, 'stub-agent.cjs');
writeFileSync(
  STUB,
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const args = process.argv.slice(2);
const st = process.env.STUB_STATE;
fs.mkdirSync(st, { recursive: true });
const cf = path.join(st, 'count');
const n = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
fs.writeFileSync(cf, String(n + 1));
let stdin = Buffer.alloc(0);
try { stdin = fs.readFileSync(0); } catch {}
fs.writeFileSync(path.join(st, 'stdin-' + (n + 1) + '.bin'), stdin);
fs.appendFileSync(path.join(st, 'calls.jsonl'), JSON.stringify({ args, pid: process.pid, stdinLen: stdin.length,
  sha: crypto.createHash('sha256').update(stdin).digest('hex') }) + '\\n');
const plan = JSON.parse(process.env.STUB_PLAN);
const step = plan[Math.min(n, plan.length - 1)];
const i = (f) => args.indexOf(f);
const sid = (i('--resume') >= 0 && args[i('--resume') + 1]) || (i('--session-id') >= 0 && args[i('--session-id') + 1]) || 'no-sid';
for (const s of step.trap || []) process.on(s, () => fs.appendFileSync(path.join(st, 'signals.log'), process.pid + ' ' + s + '\\n'));
if (step.child) {
  const c = cp.spawn('sh', ['-c', step.child], { stdio: ['ignore', step.childHoldsStdout ? 'inherit' : 'ignore', 'ignore'] });
  fs.writeFileSync(path.join(st, 'child-' + (n + 1)), String(c.pid));
  c.unref();
}
fs.writeFileSync(path.join(st, 'pid-' + (n + 1)), String(process.pid));
const line = (o) => (typeof o === 'string' ? o : JSON.stringify(o)).replace(/\\$SID/g, sid) + '\\n';
if (step.bigLines) {
  const t = 'y'.repeat(step.bigLines.size);
  for (let k = 0; k < step.bigLines.count; k++)
    process.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'text', text: k + ' ' + t }] }, parent_tool_use_id: null, session_id: '$SID' }));
}
for (const o of step.out || []) process.stdout.write(line(o));
if (step.err) process.stderr.write(step.err);
const finish = () => process.stdout.write('', () => process.exit(step.exit ?? 0));
if (step.hang) setInterval(() => {}, 1000);
else if (step.sleepMs) setTimeout(finish, step.sleepMs);
else finish();
`,
);
chmodSync(STUB, 0o755);

// Claude stream-json pieces ($SID is replaced by the stub with the session id from argv).
const init = { type: 'system', subtype: 'init', model: 'stub', session_id: '$SID' };
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '$SID' });
const result = (isError, text, extra = {}) => ({ type: 'result', subtype: 'success', is_error: isError, num_turns: 1, result: text, session_id: '$SID', ...extra });
const ok = { out: [init, result(false, 'Done.')], exit: 0 };
const LIMIT = "You've hit your session limit · resets 3am (UTC)";

// Codex exec --json pieces.
const thread = { type: 'thread.started', thread_id: 'th_r2' };
const turnOk = [{ type: 'turn.started' }, { type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'ok' } }, { type: 'turn.completed', usage: {} }];
const codexOk = { out: [thread, ...turnOk], exit: 0 };

const stubEnv = (dir, plan, extra = {}) => ({ STUB_STATE: join(dir, 'stub'), STUB_PLAN: JSON.stringify(plan), ...extra });
const calls = (dir) => readJsonl(join(dir, 'stub', 'calls.jsonl'));
const logOf = (dir) => readJsonl(join(dir, '.graveyard-shift', 'log.jsonl'));
const endOf = (dir) => logOf(dir).find((e) => e.type === 'shift_end');
const realClock = { GRAVEYARD_SHIFT_FAKE_NOW: '' };

function run(agent, plan, flags = [], { prompt = 'task', env = {}, cwd } = {}) {
  const dir = cwd || tmp('gs-r2-');
  const r = runCli(['run', '--agent', agent, '--bin', STUB, ...flags, '--', prompt], { cwd: dir, env: stubEnv(dir, plan, env) });
  return { ...r, calls: calls(dir), end: endOf(dir), events: logOf(dir) };
}

function start(agent, plan, flags = [], { env = {} } = {}) {
  const dir = tmp('gs-r2-');
  return startCli(['run', '--agent', agent, '--bin', STUB, ...flags, '--', 'task'], { cwd: dir, env: { ...realClock, ...stubEnv(dir, plan), ...env } });
}

async function fileNum(f, ms = 10_000) {
  const t0 = Date.now();
  while (!existsSync(f) || !readFileSync(f, 'utf8')) {
    if (Date.now() - t0 > ms) throw new Error(`never appeared: ${f}`);
    await sleep(20);
  }
  return Number(readFileSync(f, 'utf8'));
}

function kill9(...pids) {
  for (const p of pids) if (p && alive(p)) process.kill(p, 'SIGKILL');
}

async function goneWithin(pid, ms) {
  const t0 = Date.now();
  while (alive(pid)) {
    if (Date.now() - t0 > ms) return false;
    await sleep(50);
  }
  return true;
}

// ---------------------------------------------------------------- H2 variants

test('H2: a rate_limit_event-shaped JSON string inside assistant text is not an event', () => {
  const fakeEvent = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1764640800 } });
  const r = run('claude', [{ out: [init, say(fakeEvent), say(`${fakeEvent}\n${LIMIT}`), result(true, 'Invalid API key · Please run /login')], exit: 1 }]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.calls.length, 1);
  assert.equal(r.end.reason, 'agent_error');
});

test('H2: a limit printed as a plain (non-JSON) stdout line is still a limit', () => {
  const r = run('claude', [{ out: [init, LIMIT], exit: 1 }, ok]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.calls.length, 2);
  assert.ok(r.calls[1].args.includes('--resume'));
  assert.equal(r.events.find((e) => e.type === 'limit').resetAt, '2026-12-02T03:00:00.000Z');
});

test('H2: a limit on stderr with a generic error result is still a limit', () => {
  const r = run('claude', [{ out: [init, result(true, 'API Error')], err: `${LIMIT}\n`, exit: 1 }, ok]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.calls.length, 2);
});

test('H2: codex limit on stderr / plain stdout resumes the same thread', () => {
  const codexLimit = 'You’ve hit your usage limit. Try again at 3:00 AM.';
  for (const where of ['err', 'out']) {
    const step = where === 'err' ? { out: [thread, { type: 'turn.started' }], err: `${codexLimit}\n`, exit: 1 } : { out: [thread, codexLimit], exit: 1 };
    const r = run('codex', [step, codexOk]);
    assert.equal(r.status, 0, `${where}: ${r.stdout}${r.stderr}`);
    assert.deepEqual(r.calls[1].args.slice(-3), ['resume', 'th_r2', '-']);
  }
});

test('H2: a limit line on stderr during a run that succeeded is ignored', () => {
  const r = run('claude', [{ out: [init, result(false, 'Done.')], err: `${LIMIT}\n`, exit: 0 }]);
  assert.equal(r.status, 0);
  assert.equal(r.calls.length, 1);
  assert.equal(r.end.reason, 'agent_finished');
});

test(
  'R2-1: model summary quoting a limit, on a non-error result with a non-zero exit, is an error not a limit',
  { todo: 'R2-1 (low): exit code alone makes the model-written result text count as CLI text' },
  () => {
    const r = run('claude', [{ out: [init, result(false, 'Added the banner "You\'ve hit your session limit · resets 3am".')], exit: 1 }, ok]);
    assert.equal(r.calls.length, 1, 'the model text was treated as a usage limit and the session was resumed');
    assert.equal(r.end.reason, 'agent_error');
  },
);

test('H2: a non-numeric resetsAt on a rejected rate_limit_event falls back to the time in the text', () => {
  const ev = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 'soon' }, session_id: '$SID' };
  const r = run('claude', [{ out: [init, ev, result(true, LIMIT, { api_error_status: 429 })], exit: 1 }, ok]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.events.find((e) => e.type === 'limit').resetAt, '2026-12-02T03:00:00.000Z');
});

test(
  'R2-4: an absurd resetsAt (beyond the Date range) stops as wait_too_long, not internal_error',
  { todo: 'R2-4 (low): new Date(1e20).toISOString() throws RangeError in the limit log line' },
  () => {
    const ev = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1e20 }, session_id: '$SID' };
    const r = run('claude', [{ out: [init, ev, result(true, LIMIT, { api_error_status: 429 })], exit: 1 }, ok]);
    assert.equal(r.calls.length, 1, 'resumed anyway');
    assert.equal(r.end.reason, 'wait_too_long', r.stdout);
    assert.equal(r.status, 3);
  },
);

// ---------------------------------------------------------------- M3 variants (codex thread id)

test('M3: codex limit with no thread id stops (no_session), never resume --last', () => {
  const r = run('codex', [{ out: [{ type: 'turn.started' }, { type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Try again at 3:00 AM.' } }], exit: 1 }, codexOk]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.calls.length, 1);
  assert.equal(r.end.reason, 'no_session');
});

test('M3: codex resume that reports no thread id keeps resuming the original thread', () => {
  const r = run(
    'codex',
    [
      { out: [thread, { type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Try again at 3:00 AM.' } }], exit: 1 },
      { out: turnOk, exit: 0 }, // resumed run: no thread.started
      { out: turnOk, exit: 0 },
    ],
    ['--done-when', 'test -f nope', '--max-resumes', '2'],
  );
  assert.equal(r.calls.length, 3, r.stdout + r.stderr);
  for (const c of r.calls.slice(1)) {
    assert.ok(!c.args.includes('--last'), JSON.stringify(c.args));
    assert.deepEqual(c.args.slice(-3), ['resume', 'th_r2', '-']);
  }
});

// ---------------------------------------------------------------- M4 / L4: prompt on stdin

test('M4: a prompt file with NUL bytes reaches the agent byte for byte on stdin', () => {
  const dir = tmp('gs-r2-');
  const body = Buffer.from('fix\u0000the\u0000tests ü 🌙\n-- --help\n$(touch pwned)');
  writeFileSync(join(dir, 'p.txt'), body);
  const r = runCli(['run', '--agent', 'claude', '--bin', STUB, '--prompt-file', 'p.txt'], { cwd: dir, env: stubEnv(dir, [ok]) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(readFileSync(join(dir, 'stub', 'stdin-1.bin')).equals(body));
  assert.ok(!existsSync(join(dir, 'pwned')));
});

test('M4: a 10 MiB prompt goes through intact; one byte more is refused for claude', () => {
  const dir = tmp('gs-r2-');
  const big = 'a'.repeat(10 * 1024 * 1024 - 1) + 'z';
  writeFileSync(join(dir, 'big.txt'), big);
  let r = runCli(['run', '--agent', 'claude', '--bin', STUB, '--prompt-file', 'big.txt'], { cwd: dir, env: stubEnv(dir, [ok]), timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls(dir)[0].sha, createHash('sha256').update(big).digest('hex'));
  writeFileSync(join(dir, 'big.txt'), `${big}z`);
  r = runCli(['run', '--agent', 'claude', '--bin', STUB, '--prompt-file', 'big.txt'], { cwd: dir, env: stubEnv(dir, [ok]) });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /too large/);
  assert.equal(calls(dir).length, 1);
});

test('M4: a 12 MB prompt goes to codex intact, and the shift log stays small', () => {
  const dir = tmp('gs-r2-');
  const big = '-'.repeat(12 * 1024 * 1024);
  writeFileSync(join(dir, 'big.txt'), big);
  const r = runCli(['run', '--agent', 'codex', '--bin', STUB, '--prompt-file', 'big.txt'], { cwd: dir, env: stubEnv(dir, [codexOk]), timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls(dir)[0].stdinLen, big.length);
  assert.ok(readFileSync(join(dir, '.graveyard-shift', 'log.jsonl')).length < 10_000);
});

// ---------------------------------------------------------------- H1 / M2: stop at every phase

test('H1: Ctrl+C during the check that runs before a wait: no wait, no second run, exit 130', async () => {
  const s = start('claude', [{ out: [init, result(true, LIMIT, { api_error_status: 429 })], exit: 1 }, ok], ['--done-when', 'sleep 5; exit 1']);
  await s.waitFor(/checking: sleep 5/);
  await sleep(200);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(8000);
  kill9(s.child.pid);
  assert.ok(e, 'did not exit');
  assert.equal(e.code, 130);
  assert.equal(calls(s.dir).length, 1);
  const log = logOf(s.dir);
  assert.ok(!log.some((x) => x.type === 'wait'), 'a wait was started after Ctrl+C');
  assert.equal(log.at(-1).reason, 'interrupted');
});

test('H1: SIGTERM from a parent during the check: exit 143, no second run', async () => {
  const s = start('claude', [ok], ['--done-when', 'sleep 5; exit 1']);
  await s.waitFor(/checking: sleep 5/);
  await sleep(200);
  s.child.kill('SIGTERM');
  const e = await s.exitWithin(8000);
  kill9(s.child.pid);
  assert.ok(e, 'did not exit');
  assert.equal(e.code, 143);
  assert.equal(calls(s.dir).length, 1);
});

test('M2: Ctrl+C during a check whose children ignore SIGTERM still stops them all', async () => {
  const s = start('claude', [ok], ['--done-when', `sh -c 'trap "" INT TERM; echo $$ > kid.pid; sleep 60' & trap "" TERM; sleep 60`]);
  const kid = await fileNum(join(s.dir, 'kid.pid'));
  s.child.kill('SIGINT');
  const e = await s.exitWithin(10_000);
  const gone = await goneWithin(kid, 2000);
  kill9(kid, s.child.pid);
  assert.ok(e, 'did not exit within 10s');
  assert.equal(e.code, 130);
  assert.ok(gone, 'a child of the check survived Ctrl+C');
  assert.equal(calls(s.dir).length, 1);
});

test('L14: a passing check that leaves a background child holding the pipes does not hang, and the child is stopped', async () => {
  const dir = tmp('gs-r2-');
  const t0 = Date.now();
  const r = runCli(['run', '--agent', 'claude', '--bin', STUB, '--done-when', 'sleep 60 & echo $! > bg.pid; exit 0', '--', 'task'], {
    cwd: dir,
    env: stubEnv(dir, [ok]),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(Date.now() - t0 < 10_000);
  const bg = Number(readFileSync(join(dir, 'bg.pid'), 'utf8'));
  const gone = await goneWithin(bg, 2000);
  kill9(bg);
  assert.ok(gone, 'background child of the check left running');
});

test('M2: an agent that ignores SIGINT and SIGTERM is SIGKILLed after one Ctrl+C', async () => {
  const s = start('claude', [{ out: [init], trap: ['SIGINT', 'SIGTERM'], hang: true }]);
  const pid = await fileNum(join(s.dir, 'stub', 'pid-1'));
  s.child.kill('SIGINT');
  const e = await s.exitWithin(10_000);
  const gone = await goneWithin(pid, 1000);
  kill9(pid, s.child.pid);
  assert.ok(e, 'did not exit within 10s');
  assert.equal(e.code, 130);
  assert.ok(gone, 'agent still alive');
  const sigs = readFileSync(join(s.dir, 'stub', 'signals.log'), 'utf8');
  assert.match(sigs, /SIGINT/);
  assert.match(sigs, /SIGTERM/);
});

test('M2: a tool process the agent started (same group, ignores INT/TERM) is gone after Ctrl+C', async () => {
  const s = start('claude', [{ out: [init], child: `trap '' INT TERM; sleep 60`, hang: true }]);
  const kid = await fileNum(join(s.dir, 'stub', 'child-1'));
  s.child.kill('SIGINT');
  const e = await s.exitWithin(10_000);
  const gone = await goneWithin(kid, 2000);
  kill9(kid, s.child.pid);
  assert.ok(e);
  assert.equal(e.code, 130);
  assert.ok(gone, 'tool process left running after the shift exited');
});

test('SIGHUP (closed terminal) while the agent runs: exit 129, agent stopped, shift_end written', async () => {
  const s = start('claude', [{ out: [init], hang: true }]);
  const pid = await fileNum(join(s.dir, 'stub', 'pid-1'));
  s.child.kill('SIGHUP');
  const e = await s.exitWithin(8000);
  const gone = await goneWithin(pid, 1000);
  kill9(pid, s.child.pid);
  assert.ok(e);
  assert.equal(e.code, 129);
  assert.ok(gone);
  assert.equal(endOf(s.dir).reason, 'interrupted');
});

test('L6: Ctrl+C during the 1.5s stdout drain stops the stdout-holding child and starts nothing new', async () => {
  const s = start('claude', [{ out: [init, result(false, 'Done.')], child: 'sleep 60', childHoldsStdout: true }], ['--done-when', 'exit 1']);
  const kid = await fileNum(join(s.dir, 'stub', 'child-1'));
  await s.waitFor(/\[claude\] result/);
  s.child.kill('SIGINT');
  const e = await s.exitWithin(8000);
  const gone = await goneWithin(kid, 2000);
  kill9(kid, s.child.pid);
  assert.ok(e);
  assert.equal(e.code, 130);
  assert.ok(gone, 'child holding stdout left running');
  assert.equal(calls(s.dir).length, 1);
  assert.ok(!logOf(s.dir).some((x) => x.type === 'check'), 'check ran after Ctrl+C');
});

test('L6: without a signal, a stdout-holding child does not delay the shift past the grace period', () => {
  const dir = tmp('gs-r2-');
  const t0 = Date.now();
  const r = runCli(['run', '--agent', 'claude', '--bin', STUB, '--', 'task'], {
    cwd: dir,
    env: stubEnv(dir, [{ out: [init, result(false, 'Done.')], child: 'sleep 30', childHoldsStdout: true }]),
  });
  const kid = Number(readFileSync(join(dir, 'stub', 'child-1'), 'utf8'));
  kill9(kid);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0}ms`);
});

// ---------------------------------------------------------------- regression probe: the 1.5s drain

test('L6 regression: a slow reader on graveyard-shift stdout does not make the drain drop the final result line', async () => {
  const dir = tmp('gs-r2-');
  const env = baseEnv(dir, stubEnv(dir, [{ bigLines: { count: 300, size: 1000 }, out: [init, result(false, 'Done.')], exit: 0 }]));
  // graveyard-shift's stdout goes to a pipe read 4 KB every 100 ms (~40 KB/s), so its writes block.
  const child = spawn(process.execPath, [CLI, 'run', '--agent', 'claude', '--bin', STUB, '--', 'task'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pause();
  const pump = setInterval(() => child.stdout.read(Math.min(4096, child.stdout.readableLength || 4096)), 100);
  const code = await new Promise((res) => child.on('exit', (c) => res(c)));
  clearInterval(pump);
  child.stdout.resume();
  assert.equal(endOf(dir)?.reason, 'agent_finished', `exit ${code}; the result line was cut off by the drain timer`);
});

// ---------------------------------------------------------------- terminal hang-up (no tmux)

// Run graveyard-shift on a real pseudo-terminal (python3 pty), with an agent
// that traps SIGINT (as a CLI finishing its current step might), then close
// the terminal. Returns what happened, or null when python3 isn't available.
function hangUpTerminal() {
  const dir = tmp('gs-r2-');
  const py = `
import os, pty, time, json, sys
d, cli, stub = sys.argv[1], sys.argv[2], sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(d)
    os.execvp(sys.argv[4], [sys.argv[4], cli, "run", "--agent", "claude", "--bin", stub, "--", "task"])
t0 = time.time()
while not os.path.exists(d + "/stub/pid-1") and time.time() - t0 < 10:
    try:
        import select
        if select.select([fd], [], [], 0.1)[0]: os.read(fd, 4096)
    except OSError: break
time.sleep(0.5)
agent = int(open(d + "/stub/pid-1").read())
os.close(fd)
t0 = time.time(); code = None
while time.time() - t0 < 10:
    p, st = os.waitpid(pid, os.WNOHANG)
    if p: code = os.waitstatus_to_exitcode(st); break
    time.sleep(0.1)
time.sleep(8)
try:
    os.kill(agent, 0); alive = True; os.kill(agent, 9)
except ProcessLookupError: alive = False
print(json.dumps({"code": code, "agentAlive": alive}))
`;
  const env = { ...baseEnv(dir, stubEnv(dir, [{ out: [init], trap: ['SIGINT'], hang: true }])), GRAVEYARD_SHIFT_FAKE_NOW: '' };
  const r = spawnSync('python3', ['-c', py, dir, CLI, STUB, process.execPath], { env, encoding: 'utf8', timeout: 40_000 });
  if (r.error || r.status !== 0) return null;
  return { ...JSON.parse(r.stdout), end: endOf(dir) };
}

test(
  'R2-2: closing the terminal (SIGHUP + EIO on the tty) ends the shift cleanly and leaves no agent behind',
  { todo: 'R2-2 (medium): stderr EIO after hang-up is rethrown by bin/graveyard-shift.js; the process dies before escalating' },
  (t) => {
    const r = hangUpTerminal();
    if (!r) return t.skip('python3 pty not available');
    assert.equal(r.agentAlive, false, 'agent (ignores SIGINT) left running in its own session after the terminal closed');
    assert.equal(r.end?.reason, 'interrupted', 'no shift_end in the log');
    assert.equal(r.code, 129);
  },
);

test(
  'R2-3: README says nohup keeps the shift alive when the terminal closes',
  { todo: 'R2-3 (medium): Node resets SIGHUP to default and graveyard-shift handles it, so nohup does not help; fix the README or the code' },
  async () => {
    const dir = tmp('gs-r2-');
    const env = { ...baseEnv(dir, stubEnv(dir, [{ out: [init], hang: true }])), GRAVEYARD_SHIFT_FAKE_NOW: '' };
    const child = spawn('nohup', [process.execPath, CLI, 'run', '--agent', 'claude', '--bin', STUB, '--', 'task'], { cwd: dir, env, stdio: 'ignore' });
    const agent = await fileNum(join(dir, 'stub', 'pid-1'));
    child.kill('SIGHUP'); // what the shell forwards to its jobs when the terminal goes away
    await sleep(1500);
    const survived = alive(child.pid);
    kill9(child.pid, agent);
    assert.ok(survived, 'the shift ended on SIGHUP despite nohup');
  },
);
