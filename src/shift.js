// The shift: run the agent, and while it keeps stopping on a usage limit,
// wait for the reset and resume the same session. Stop when the task is done
// or a stop condition is met.

import { join } from 'node:path';
import { classifyLimitText, normaliseEpoch } from './limits.js';
import { formatClock, formatDuration, localTimeZone } from './time.js';
import { runAgentProcess, runCheck as defaultRunCheck } from './proc.js';
import { createLogger } from './log.js';

export const DEFAULTS = {
  maxResumes: 10,
  bufferMs: 2 * 60_000, // wait a little past the stated reset
  backoffMs: 30 * 60_000, // first wait when the message has no reset time
  maxBackoffMs: 2 * 60 * 60_000,
  maxWaitMs: 12 * 60 * 60_000, // a weekly limit days away is not worth sleeping through
  minWaitMs: 60_000, // never retry sooner than this, whatever the message says
  resumePrompt: 'Your usage limit has reset. Continue the task from where you stopped.',
};

export const EXIT = {
  done: 0,
  agentError: 1,
  usage: 2,
  stopped: 3,
  interrupted: 130,
};

const REASON_TEXT = {
  agent_finished: 'agent finished',
  done_when_passed: 'done-when check passed',
  until_reached: '--until time reached',
  max_resumes: '--max-resumes reached',
  wait_too_long: 'next reset is further away than --max-wait',
  agent_error: 'agent stopped with an error that is not a usage limit',
  no_session: 'no session id to resume',
  interrupted: 'interrupted',
};

export function reasonText(reason) {
  return REASON_TEXT[reason] || reason;
}

function exitFor(reason) {
  if (reason === 'agent_finished' || reason === 'done_when_passed') return EXIT.done;
  if (reason === 'agent_error' || reason === 'no_session') return EXIT.agentError;
  if (reason === 'interrupted') return EXIT.interrupted;
  return EXIT.stopped;
}

/**
 * Work out how long to wait after a limit.
 * Returns { wakeAt, source } where source is 'reset' or 'backoff'.
 */
export function planWait({ resetAt, now, consecutiveUnknown, opts }) {
  if (resetAt != null && resetAt > now) {
    const wakeAt = Math.max(resetAt + opts.bufferMs, now + opts.minWaitMs);
    return { wakeAt, source: 'reset' };
  }
  if (resetAt != null) {
    // The stated reset is already behind us but the agent is still limited
    // (server lag, clock skew). Back off from 5 minutes, doubling, rather than
    // retrying every minute.
    const stale = Math.min(5 * 60_000 * 2 ** consecutiveUnknown, opts.maxBackoffMs);
    return { wakeAt: now + Math.max(stale, opts.minWaitMs), source: 'stale-reset' };
  }
  const backoff = Math.min(opts.backoffMs * 2 ** consecutiveUnknown, opts.maxBackoffMs);
  return { wakeAt: now + Math.max(backoff, opts.minWaitMs), source: 'backoff' };
}

/**
 * Turn one finished agent process into an outcome:
 *   { kind: 'success' | 'limit' | 'error', resetAt, limitText, message }
 */
export function classifyAttempt(summary, { exitCode, stderr }, now, tz) {
  if (summary.rateLimit) {
    const resetAt = normaliseEpoch(Number(summary.rateLimit.resetsAt));
    const fromText = classifyLimitText([...summary.texts, stderr], now, tz);
    return {
      kind: 'limit',
      resetAt: resetAt ?? fromText.resetAt,
      limitText: fromText.text || 'rate_limit_event: rejected',
      message: summary.message,
    };
  }
  const texts = [...summary.texts, stderr];
  const found = classifyLimitText(texts, now, tz);
  // A limit message wins even if the agent exited 0 (older Claude Code
  // versions printed "Claude AI usage limit reached|<epoch>" as the result).
  if (found.limit && (summary.failed || isShortLimitResult(summary.message))) {
    return { kind: 'limit', resetAt: found.resetAt, limitText: found.text, message: summary.message };
  }
  if (!summary.failed && exitCode === 0) return { kind: 'success', resetAt: null, limitText: null, message: summary.message };
  return {
    kind: 'error',
    resetAt: null,
    limitText: null,
    message: summary.message || lastLine(stderr) || `exit code ${exitCode}`,
  };
}

function isShortLimitResult(message) {
  return typeof message === 'string' && message.length < 400 && classifyLimitText(message, Date.now()).limit;
}

function lastLine(s) {
  const lines = String(s || '').trim().split(/\r?\n/).filter(Boolean);
  return lines[lines.length - 1] || null;
}

function shiftId(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-').replace('Z', 'Z');
}

/**
 * Run a shift. All side effects go through `io` so tests can drive it.
 *
 * opts: { agent (adapter), bin, prompt, userArgs, cwd, baseDir, resumePrompt,
 *         doneWhen, untilAt, maxResumes, bufferMs, backoffMs, maxBackoffMs,
 *         maxWaitMs, minWaitMs, raw, tz, env, signal }
 * io:   { clock, print(line), printErr(chunk), runAgent?, runCheck? }
 */
export async function runShift(options, io) {
  const opts = { ...DEFAULTS, ...options };
  const { agent, clock } = { agent: opts.agent, clock: io.clock };
  const tz = opts.tz || localTimeZone();
  const print = io.print || (() => {});
  const runAgent = io.runAgent || runAgentProcess;
  const runCheck = io.runCheck || defaultRunCheck;
  const log = createLogger(opts.baseDir || opts.cwd, clock);
  const id = shiftId(clock.now());
  const clockStr = (ms) => formatClock(ms, clock.now(), tz);

  let sessionId = agent.newSessionId();
  let attempt = 0;
  let resumes = 0;
  let waits = 0;
  let waitedMs = 0;
  let consecutiveUnknown = 0;
  let nextPrompt = opts.prompt;

  log.write('shift_start', {
    shift: id,
    agent: agent.name,
    cwd: opts.cwd,
    prompt: opts.prompt.length > 300 ? `${opts.prompt.slice(0, 299)}…` : opts.prompt,
    agentArgs: opts.userArgs || [],
    until: opts.untilAt ? new Date(opts.untilAt).toISOString() : null,
    maxResumes: opts.maxResumes,
    doneWhen: opts.doneWhen || null,
  });

  const end = (reason, extra = {}) => {
    const exitCode = exitFor(reason);
    log.write('shift_end', { shift: id, reason, exitCode, attempts: attempt, resumes, waits, waitedMs, sessionId, ...extra });
    return { shift: id, reason, exitCode, attempts: attempt, resumes, waits, waitedMs, sessionId, logFile: log.paths.log, ...extra };
  };

  const check = async () => {
    print(`[graveyard-shift] checking: ${opts.doneWhen}`);
    const r = await runCheck(opts.doneWhen, { cwd: opts.cwd, env: opts.env, signal: opts.signal });
    const passed = r.exitCode === 0;
    log.write('check', { shift: id, command: opts.doneWhen, exitCode: r.exitCode, passed });
    print(`[graveyard-shift] check ${passed ? 'passed' : `failed (exit ${r.exitCode})`}`);
    return { ...r, passed };
  };

  // Stop conditions that apply before any resume.
  const gate = (wakeAt) => {
    if (resumes >= opts.maxResumes) return 'max_resumes';
    if (opts.untilAt && (clock.now() >= opts.untilAt || (wakeAt && wakeAt > opts.untilAt))) return 'until_reached';
    return null;
  };

  try {
    for (;;) {
      attempt += 1;
      const resume = attempt > 1;
      const args = agent.buildArgs({ prompt: nextPrompt, sessionId, resume, userArgs: opts.userArgs || [] });
      const started = clock.now();
      log.write('attempt_start', { shift: id, attempt, resume, sessionId });
      print(`[graveyard-shift] ${resume ? `resume #${resumes}` : 'start'} — ${agent.name}${sessionId ? ` session ${sessionId}` : ''} at ${clockStr(started)}`);

      const parser = agent.createParser();
      let proc;
      try {
        proc = await runAgent({
          bin: opts.bin || agent.defaultBin,
          args,
          cwd: opts.cwd,
          env: opts.env,
          signal: opts.signal,
          rawFile: join(log.paths.runs, id, `attempt-${attempt}.jsonl`),
          onLine: (line) => {
            const shown = parser.onLine(line);
            if (opts.raw) print(line);
            else if (shown) print(shown);
          },
          onStderr: io.printErr,
        });
      } catch (err) {
        const msg = err.code === 'ENOENT' ? `could not find "${opts.bin || agent.defaultBin}" on PATH; install it or pass --bin` : err.message;
        log.write('attempt_end', { shift: id, attempt, outcome: 'error', exitCode: null, durationMs: clock.now() - started, message: msg });
        print(`[graveyard-shift] ${msg}`);
        return end('agent_error', { message: msg });
      }
      if (opts.signal?.aborted) {
        log.write('attempt_end', { shift: id, attempt, outcome: 'interrupted', exitCode: proc.exitCode, durationMs: clock.now() - started });
        return end('interrupted');
      }

      const summary = parser.summary({ exitCode: proc.exitCode });
      if (summary.sessionId) sessionId = summary.sessionId;
      const outcome = classifyAttempt(summary, proc, clock.now(), tz);
      log.write('attempt_end', {
        shift: id,
        attempt,
        outcome: outcome.kind,
        exitCode: proc.exitCode,
        durationMs: clock.now() - started,
        sessionId,
        message: outcome.message ? String(outcome.message).slice(0, 500) : null,
      });

      if (outcome.kind === 'error') {
        print(`[graveyard-shift] agent stopped with an error (exit ${proc.exitCode}): ${outcome.message}`);
        return end('agent_error', { message: outcome.message });
      }

      if (outcome.kind === 'success') {
        consecutiveUnknown = 0;
        if (!opts.doneWhen) return end('agent_finished');
        const r = await check();
        if (r.passed) return end('done_when_passed');
        const stop = gate(null);
        if (stop) return end(stop);
        resumes += 1;
        const tail = r.output.trim().split('\n').slice(-20).join('\n');
        nextPrompt =
          `The check \`${opts.doneWhen}\` still fails (exit ${r.exitCode}). ` +
          'Keep working on the original task until it passes.' +
          (tail ? `\n\nLast lines of its output:\n${tail}` : '');
        continue;
      }

      // Usage limit.
      log.write('limit', {
        shift: id,
        attempt,
        text: outcome.limitText,
        resetAt: outcome.resetAt ? new Date(outcome.resetAt).toISOString() : null,
      });
      print(
        `[graveyard-shift] usage limit: ${outcome.limitText}` +
          (outcome.resetAt ? ` (resets ${clockStr(outcome.resetAt)})` : ' (no reset time given)'),
      );
      if (!sessionId) {
        print('[graveyard-shift] no session id was reported, so there is nothing safe to resume.');
        return end('no_session');
      }
      if (opts.doneWhen) {
        const r = await check();
        if (r.passed) return end('done_when_passed');
      }
      const now = clock.now();
      const plan = planWait({ resetAt: outcome.resetAt, now, consecutiveUnknown, opts });
      if (plan.source === 'reset') consecutiveUnknown = 0;
      else consecutiveUnknown += 1;
      const stop = gate(plan.wakeAt);
      if (stop) {
        if (stop === 'until_reached') print(`[graveyard-shift] next try at ${clockStr(plan.wakeAt)} is past --until; stopping.`);
        return end(stop, { nextTryAt: new Date(plan.wakeAt).toISOString() });
      }
      if (plan.wakeAt - now > opts.maxWaitMs) {
        print(`[graveyard-shift] next try would be at ${clockStr(plan.wakeAt)}, more than --max-wait ${formatDuration(opts.maxWaitMs)} away.`);
        return end('wait_too_long', { nextTryAt: new Date(plan.wakeAt).toISOString() });
      }

      const ms = plan.wakeAt - now;
      waits += 1;
      log.write('wait', { shift: id, ms, wakeAt: new Date(plan.wakeAt).toISOString(), source: plan.source });
      print(`[graveyard-shift] waiting ${formatDuration(ms)} until ${clockStr(plan.wakeAt)}${plan.source === 'reset' ? '' : ` (${plan.source === 'backoff' ? 'no reset time, backing off' : 'stated reset already passed, backing off'})`}. Ctrl+C to stop.`);
      try {
        await clock.sleepUntil(plan.wakeAt, opts.signal);
      } finally {
        waitedMs += clock.now() - now; // what was actually waited, even if cut short
      }
      resumes += 1;
      nextPrompt = opts.resumePrompt;
    }
  } catch (err) {
    if (err?.name === 'AbortError') return end('interrupted');
    throw err;
  }
}
