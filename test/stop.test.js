// Stop conditions and wait planning, driven in-process with a fake clock and
// a scripted agent (no child processes).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runShift, planWait, DEFAULTS } from '../src/shift.js';
import { claude, codex } from '../src/agents.js';
import { fakeClock } from '../src/clock.js';
import { readLog } from '../src/log.js';

const SID = '11111111-2222-4333-8444-555555555555';

// One scripted Claude Code run, in stream-json shape.
function claudeRun(kind, resetPhrase = '3am (UTC)') {
  const init = { type: 'system', subtype: 'init', session_id: SID, model: 'm' };
  const res = (isError, text) => ({ type: 'result', subtype: 'success', is_error: isError, result: text, num_turns: 1, session_id: SID });
  if (kind === 'success') return { lines: [init, res(false, 'done')], exitCode: 0 };
  if (kind === 'limit') return { lines: [init, res(true, `You've hit your session limit · resets ${resetPhrase}`)], exitCode: 1 };
  if (kind === 'limit-later') return { lines: [init, res(true, "You've hit your session limit")], exitCode: 1 };
  return { lines: [init, res(true, 'Invalid API key · Please run /login')], exitCode: 1 };
}

function setup({ steps, checks = [], start = '2026-12-01T23:00:00Z', ...opts }) {
  const dir = mkdtempSync(join(tmpdir(), 'gs-stop-'));
  const clock = fakeClock(Date.parse(start));
  const calls = [];
  const checkCalls = [];
  const prompts = [];
  const runAgent = async ({ args, input, onLine }) => {
    calls.push(args);
    prompts.push(input);
    const run = steps[Math.min(calls.length - 1, steps.length - 1)];
    for (const l of run.lines) onLine(JSON.stringify(l));
    return { exitCode: run.exitCode, signal: null, stderr: '' };
  };
  const runCheck = async (cmd) => {
    checkCalls.push(cmd);
    const code = checks[Math.min(checkCalls.length - 1, checks.length - 1)] ?? 1;
    return { exitCode: code, output: code ? 'FAIL: 1 test failing' : 'ok' };
  };
  const go = () =>
    runShift(
      { agent: claude, prompt: 'fix it', cwd: dir, baseDir: dir, tz: 'UTC', ...opts },
      { clock, runAgent, runCheck, print: () => {} },
    );
  return { dir, clock, calls, prompts, checkCalls, go };
}

test('finishes when the agent finishes', async () => {
  const s = setup({ steps: [claudeRun('success')] });
  const r = await s.go();
  assert.equal(r.reason, 'agent_finished');
  assert.equal(r.exitCode, 0);
  assert.equal(s.calls.length, 1);
});

test('waits for the stated reset plus buffer, then resumes the same session', async () => {
  const s = setup({ steps: [claudeRun('limit'), claudeRun('success')] });
  const r = await s.go();
  assert.equal(r.reason, 'agent_finished');
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.calls[1].slice(s.calls[1].indexOf('--resume'), s.calls[1].indexOf('--resume') + 2), ['--resume', SID]);
  // 23:00 -> 03:00 reset + 2m buffer. Allow a second of real time drift.
  const slept = s.clock.sleeps[0];
  assert.ok(Math.abs(slept - (4 * 3_600_000 + DEFAULTS.bufferMs)) < 1000, `slept ${slept}`);
});

test('--max-resumes stops before an extra resume', async () => {
  const s = setup({ steps: [claudeRun('limit')], maxResumes: 2 });
  const r = await s.go();
  assert.equal(r.reason, 'max_resumes');
  assert.equal(r.exitCode, 3);
  assert.equal(s.calls.length, 3); // start + 2 resumes
});

test('--max-resumes 0 never resumes', async () => {
  const s = setup({ steps: [claudeRun('limit')], maxResumes: 0 });
  const r = await s.go();
  assert.equal(r.reason, 'max_resumes');
  assert.equal(s.calls.length, 1);
  assert.equal(s.clock.sleeps.length, 0);
});

test('--until stops when the next reset is past it', async () => {
  const s = setup({ steps: [claudeRun('limit', '9am (UTC)')], untilAt: Date.parse('2026-12-02T07:00:00Z') });
  const r = await s.go();
  assert.equal(r.reason, 'until_reached');
  assert.equal(s.calls.length, 1);
  assert.equal(s.clock.sleeps.length, 0, 'should not sleep when the wake-up is past --until');
});

test('--until allows a resume that fits before it', async () => {
  const s = setup({ steps: [claudeRun('limit', '3am (UTC)'), claudeRun('success')], untilAt: Date.parse('2026-12-02T07:00:00Z') });
  const r = await s.go();
  assert.equal(r.reason, 'agent_finished');
  assert.equal(s.calls.length, 2);
});

test('--done-when passing after a limit ends the shift without waiting', async () => {
  const s = setup({ steps: [claudeRun('limit')], doneWhen: 'npm test', checks: [0] });
  const r = await s.go();
  assert.equal(r.reason, 'done_when_passed');
  assert.equal(r.exitCode, 0);
  assert.equal(s.clock.sleeps.length, 0);
});

test('--done-when failing after the agent finishes resumes with the failure', async () => {
  const s = setup({ steps: [claudeRun('success')], doneWhen: 'npm test', checks: [1, 0] });
  const r = await s.go();
  assert.equal(r.reason, 'done_when_passed');
  assert.equal(s.calls.length, 2);
  const resumePrompt = s.prompts[1];
  assert.match(resumePrompt, /npm test/);
  assert.match(resumePrompt, /1 test failing/);
  assert.equal(s.clock.sleeps.length, 0, 'no wait needed when the agent was not limited');
});

test('a non-limit error stops at once', async () => {
  const s = setup({ steps: [claudeRun('error')] });
  const r = await s.go();
  assert.equal(r.reason, 'agent_error');
  assert.equal(r.exitCode, 1);
  assert.equal(s.calls.length, 1);
  assert.equal(s.clock.sleeps.length, 0);
});

test('no reset time: exponential backoff, capped', async () => {
  const s = setup({ steps: [claudeRun('limit-later')], maxResumes: 4, backoffMs: 30 * 60_000, maxBackoffMs: 2 * 3_600_000 });
  const r = await s.go();
  assert.equal(r.reason, 'max_resumes');
  const mins = s.clock.sleeps.map((ms) => Math.round(ms / 60_000));
  assert.deepEqual(mins, [30, 60, 120, 120]);
});

test('--max-wait refuses to sleep through a weekly limit', async () => {
  const s = setup({ steps: [claudeRun('limit', 'Mon 12:00am')], start: '2026-12-01T23:00:00Z' });
  const r = await s.go();
  assert.equal(r.reason, 'wait_too_long');
  assert.equal(s.clock.sleeps.length, 0);
});

test('never retries sooner than the minimum wait', () => {
  const now = Date.parse('2026-12-01T03:00:00Z');
  const opts = { ...DEFAULTS };
  const soon = planWait({ resetAt: now + 5_000, now, consecutiveUnknown: 0, opts });
  assert.ok(soon.wakeAt - now >= opts.minWaitMs);
  const stale = planWait({ resetAt: now - 60_000, now, consecutiveUnknown: 0, opts });
  assert.equal(stale.source, 'stale-reset');
  assert.ok(stale.wakeAt - now >= 5 * 60_000);
});

test('codex: resumes by thread id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-codex-'));
  const clock = fakeClock(Date.parse('2026-12-01T01:00:00Z'));
  const calls = [];
  const runAgent = async ({ args, onLine }) => {
    calls.push(args);
    onLine(JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }));
    if (calls.length === 1) {
      onLine(JSON.stringify({ type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Try again at 6:34 AM.' } }));
      return { exitCode: 1, stderr: '' };
    }
    onLine(JSON.stringify({ type: 'turn.completed', usage: {} }));
    return { exitCode: 0, stderr: '' };
  };
  const r = await runShift({ agent: codex, prompt: 'p', cwd: dir, baseDir: dir, tz: 'UTC' }, { clock, runAgent, print: () => {} });
  assert.equal(r.reason, 'agent_finished');
  assert.deepEqual(calls[1].slice(0, 2), ['exec', '--json']);
  assert.deepEqual(calls[1].slice(-3), ['resume', 'th_1', '-']);
});

test('every shift writes start, attempts and end to log.jsonl', async () => {
  const s = setup({ steps: [claudeRun('limit'), claudeRun('success')] });
  await s.go();
  const types = readLog(s.dir).map((e) => e.type);
  assert.deepEqual(types, ['shift_start', 'attempt_start', 'attempt_end', 'limit', 'wait', 'attempt_start', 'attempt_end', 'shift_end']);
});

test('aborting during a wait ends the shift as interrupted', async () => {
  const controller = new AbortController();
  controller.abort();
  const s = setup({ steps: [claudeRun('limit')], signal: controller.signal });
  const r = await s.go();
  assert.equal(r.reason, 'interrupted');
  assert.equal(r.exitCode, 130);
});

// --- what counts as a limit: only text the CLI produced

test('assistant text quoting a limit is ignored; the run is judged on its result', async () => {
  const said = (t) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] }, parent_tool_use_id: null, session_id: SID });
  const init = { type: 'system', subtype: 'init', session_id: SID };
  const ok = { lines: [init, said('Banner now reads "You\'ve hit your session limit · resets 11pm"'), { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: SID }], exitCode: 0 };
  const s = setup({ steps: [ok] });
  const r = await s.go();
  assert.equal(r.reason, 'agent_finished');
  assert.equal(s.calls.length, 1);
});

test('a successful run whose result quotes a limit message is still a success', async () => {
  const init = { type: 'system', subtype: 'init', session_id: SID };
  const res = { type: 'result', subtype: 'success', is_error: false, result: 'Added the "You’ve hit your usage limit. Try again later." toast.', session_id: SID };
  const s = setup({ steps: [{ lines: [init, res], exitCode: 0 }] });
  assert.equal((await s.go()).reason, 'agent_finished');
});

test('the old exit-0 "Claude AI usage limit reached|<epoch>" result is still a limit', async () => {
  const init = { type: 'system', subtype: 'init', session_id: SID };
  const epoch = Date.parse('2026-12-02T03:00:00Z') / 1000;
  const res = { type: 'result', subtype: 'success', is_error: false, result: `Claude AI usage limit reached|${epoch}`, session_id: SID };
  const s = setup({ steps: [{ lines: [init, res], exitCode: 0 }, claudeRun('success')] });
  const r = await s.go();
  assert.equal(r.reason, 'agent_finished');
  assert.equal(s.calls.length, 2);
});

test('rejected rate_limit_event plus an auth failure is an error, not a limit', async () => {
  const init = { type: 'system', subtype: 'init', session_id: SID };
  const ev = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Date.parse('2026-12-02T03:00:00Z') / 1000 } };
  const res = { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: SID };
  const s = setup({ steps: [{ lines: [init, ev, res], exitCode: 1 }] });
  assert.equal((await s.go()).reason, 'agent_error');
});

test('a stop signal during the --done-when check never starts another run', async () => {
  const controller = new AbortController();
  const s = setup({ steps: [claudeRun('success')] });
  // Abort while the check is "running": the check reports aborted.
  const r = await runShift(
    { agent: claude, prompt: 'p', cwd: s.dir, baseDir: s.dir, tz: 'UTC', doneWhen: 'npm test', signal: controller.signal },
    {
      clock: s.clock,
      print: () => {},
      runAgent: async ({ args, onLine }) => {
        s.calls.push(args);
        for (const l of claudeRun('success').lines) onLine(JSON.stringify(l));
        return { exitCode: 0, stderr: '' };
      },
      runCheck: async () => {
        controller.abort();
        return { exitCode: 143, output: '', aborted: true };
      },
    },
  );
  assert.equal(r.reason, 'interrupted');
  assert.equal(s.calls.length, 1);
});

test('codex with no thread id never resumes (no `--last` fallback)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-codex-'));
  const calls = [];
  const runAgent = async ({ args, onLine }) => {
    calls.push(args);
    onLine(JSON.stringify({ type: 'turn.completed', usage: {} }));
    return { exitCode: 0, stderr: '' };
  };
  const r = await runShift(
    { agent: codex, prompt: 'p', cwd: dir, baseDir: dir, tz: 'UTC', doneWhen: 'false' },
    { clock: fakeClock(Date.now()), runAgent, runCheck: async () => ({ exitCode: 1, output: '' }), print: () => {} },
  );
  assert.equal(r.reason, 'no_session');
  assert.equal(calls.length, 1);
  assert.ok(!calls.flat().includes('--last'));
});

test('a malformed event line is logged and skipped, not fatal', async () => {
  const lines = [{ type: 'system', subtype: 'init', session_id: SID }, { type: 'assistant', message: { content: [null, 5] } }, { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: SID }];
  const s = setup({ steps: [{ lines, exitCode: 0 }] });
  assert.equal((await s.go()).reason, 'agent_finished');
});

test('a non-error result quoting a limit, with a non-zero exit, is an error (model text)', async () => {
  const init = { type: 'system', subtype: 'init', session_id: SID };
  const res = { type: 'result', subtype: 'success', is_error: false, result: 'Added the banner "You\'ve hit your session limit · resets 3am".', session_id: SID };
  const s = setup({ steps: [{ lines: [init, res], exitCode: 1 }] });
  assert.equal((await s.go()).reason, 'agent_error');
  assert.equal(s.calls.length, 1);
});

test('an absurd resetsAt is treated as far away (stop), not a crash', async () => {
  const init = { type: 'system', subtype: 'init', session_id: SID };
  const ev = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1e20 } };
  const res = { type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 3am (UTC)", api_error_status: 429, session_id: SID };
  const s = setup({ steps: [{ lines: [init, ev, res], exitCode: 1 }] });
  const r = await s.go();
  assert.equal(r.reason, 'wait_too_long');
  assert.equal(r.exitCode, 3);
});
