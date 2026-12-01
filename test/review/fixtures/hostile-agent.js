#!/usr/bin/env node
// Adversarial stand-in for `claude` / `codex`, used only by test/review/.
// Unlike test/fixtures/fake-agent.js it misbehaves on purpose: malformed
// stream-json, huge output, ignoring SIGINT, dying mid-run, leaking stdout to
// a grandchild, and limit-like text in places it should not be trusted.
//
// Env:
//   HOSTILE_STATE     directory for count, calls.jsonl, pid files (required)
//   HOSTILE_SCENARIO  comma list, one step per invocation (last step repeats)

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const state = process.env.HOSTILE_STATE;
if (!state) {
  process.stderr.write('HOSTILE_STATE not set\n');
  process.exit(2);
}
mkdirSync(state, { recursive: true });
const counter = join(state, 'count');
const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(n + 1));
// The prompt arrives on stdin (builder change for M4); record it too.
let stdin = '';
try {
  stdin = readFileSync(0, 'utf8');
} catch {}
appendFileSync(join(state, 'calls.jsonl'), `${JSON.stringify({ args, stdin, cwd: process.cwd(), pid: process.pid })}\n`);

const steps = (process.env.HOSTILE_SCENARIO || 'success').split(',');
const step = steps[Math.min(n, steps.length - 1)];
const isCodex = args[0] === 'exec';
const out = (o) => process.stdout.write(`${typeof o === 'string' ? o : JSON.stringify(o)}\n`);

const idx = (f) => args.indexOf(f);
const sid = (idx('--resume') >= 0 && args[idx('--resume') + 1]) || (idx('--session-id') >= 0 && args[idx('--session-id') + 1]) || 'no-sid';
const base = { session_id: sid };
const init = () => out({ type: 'system', subtype: 'init', model: 'hostile', ...base });
const text = (t) => out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] }, parent_tool_use_id: null, ...base });
const result = (isError, t, extra = {}) =>
  out({ type: 'result', subtype: 'success', is_error: isError, num_turns: 1, result: t, ...extra, ...base });
const done = (code) => process.stdout.write('', () => process.exit(code));

function codexOk(withThread = true) {
  if (withThread) out({ type: 'thread.started', thread_id: 'th_hostile' });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } });
  out({ type: 'turn.completed', usage: {} });
  done(0);
}

switch (step) {
  case 'success':
    if (isCodex) codexOk();
    else {
      init();
      result(false, 'Done.');
      done(0);
    }
    break;

  case 'slow':
    init();
    setTimeout(() => {
      result(false, 'Done.');
      done(0);
    }, 1500);
    break;

  case 'codex-no-thread':
    codexOk(false);
    break;

  case 'limit-3am':
    init();
    result(true, "You've hit your session limit · resets 3am (UTC)", { api_error_status: 429 });
    done(1);
    break;

  case 'limit-later':
    init();
    result(true, "You've hit your session limit", { api_error_status: 429 });
    done(1);
    break;

  // valid JSON, unexpected shapes
  case 'null-block':
    init();
    out({ type: 'assistant', message: { content: [null] }, parent_tool_use_id: null, ...base });
    result(false, 'Done.');
    done(0);
    break;
  case 'content-number':
    init();
    out({ type: 'assistant', message: { content: 5 }, parent_tool_use_id: null, ...base });
    result(false, 'Done.');
    done(0);
    break;
  case 'codex-changes-null':
    out({ type: 'thread.started', thread_id: 'th_hostile' });
    out({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [null] } });
    out({ type: 'turn.completed', usage: {} });
    done(0);
    break;

  // junk that a parser should shrug off
  case 'garbage':
    process.stdout.write('﻿{"type":"system","subtype":"init","session_id":"' + sid + '"}\r\n');
    out('not json at all');
    out('{"type":"assistant","message":{"content":[{"type":"text","text":"trunc');
    out('null');
    out('42');
    out('[]');
    out('"a string"');
    out({ type: 'assistant', message: { content: 'a string, not an array' }, ...base });
    out({ type: 'result', subtype: 'success', is_error: false, result: { nested: true }, ...base });
    done(0);
    break;

  case 'huge-output': {
    init();
    text('x'.repeat(5 * 1024 * 1024)); // one 5 MB line
    for (let i = 0; i < 20000; i++) text(`line ${i} ✓ ünïcödé 🌙`);
    result(false, 'Done.');
    done(0);
    break;
  }

  case 'killed-mid-run':
    init();
    text('halfway through');
    process.kill(process.pid, 'SIGKILL');
    break;

  case 'killed-after-limit-talk':
    // Assistant mentions a limit string (e.g. it is editing a rate-limit UI),
    // then the process dies for an unrelated reason.
    init();
    text('I added the banner text "Usage limit reached · resets 11pm" to src/banner.ts.');
    process.kill(process.pid, 'SIGKILL');
    break;

  case 'assistant-limit-then-auth-error':
    init();
    text('Updated the copy to: "You\'ve hit your session limit · resets 11pm".');
    result(true, 'Invalid API key · Please run /login');
    done(1);
    break;

  case 'assistant-time-then-real-limit':
    init();
    text('Changed the banner to "Usage limit reached · resets 11pm".');
    result(true, "You've hit your session limit · resets 3am (UTC)", { api_error_status: 429 });
    done(1);
    break;

  case 'success-mentions-limit':
    init();
    result(false, 'Fixed. The app now shows "You\'ve hit your usage limit. Try again later." when the quota runs out.');
    done(0);
    break;

  case 'sleep':
    init();
    writeFileSync(join(state, `pid-${n + 1}`), String(process.pid));
    setTimeout(() => {
      result(false, 'Done.');
      done(0);
    }, 60_000);
    break;

  case 'ignore-sigint':
    process.on('SIGINT', () => {
      appendFileSync(join(state, 'sigint.log'), 'got SIGINT, ignoring\n');
    });
    init();
    writeFileSync(join(state, `pid-${n + 1}`), String(process.pid));
    setTimeout(() => {
      result(false, 'Done.');
      done(0);
    }, 60_000);
    break;

  case 'orphan-stdout': {
    // A background grandchild keeps the stdout pipe open after we exit.
    const child = spawn('sleep', ['15'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
    writeFileSync(join(state, 'grandchild-pid'), String(child.pid));
    child.unref();
    init();
    result(false, 'Done.');
    done(0);
    break;
  }

  default:
    process.stderr.write(`unknown step ${step}\n`);
    process.exit(2);
}
