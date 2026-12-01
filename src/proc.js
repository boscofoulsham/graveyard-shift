// Child process helpers: run the agent and stream its output line by line,
// and run the --done-when check.
//
// Both run in their own process group (detached) so that stopping them also
// stops whatever they started (test runners, dev servers, tool calls).

import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

const STDERR_KEEP = 64 * 1024;
const IS_WIN = process.platform === 'win32';

// Escalation after a stop request: SIGINT, then SIGTERM, then SIGKILL.
export const ESCALATE = { termAfterMs: 3000, killAfterMs: 6000 };
// After the agent exits, how long to wait for its stdout to close. A
// background process the agent started can hold the pipe open forever.
const EXIT_GRACE_MS = 1500;

const active = new Set();

function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * Signal a child and everything in its process group. Callers signal a group
 * whose leader has exited only in the same tick as its 'exit' event (or while
 * it is known to have members), so the id can't have been reused by then.
 */
function killTree(child, signal) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    // Leader gone; its group may still have members.
    if (child.pid && !IS_WIN) {
      try {
        process.kill(-child.pid, signal);
      } catch {}
    }
    return;
  }
  try {
    if (IS_WIN) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

/**
 * Force-stop every child we started, and wait (up to `waitMs`) until they are
 * gone. Used on a second Ctrl+C before exiting. Waiting matters: a child we
 * never reap stays a zombie if nothing else adopts and reaps it.
 */
export function killAllChildren(signal = 'SIGKILL', waitMs = 1000) {
  const pending = [...active].map(
    (child) =>
      new Promise((res) => {
        if (child.exitCode !== null || child.signalCode !== null) return res();
        child.once('exit', res);
      }),
  );
  for (const child of active) killTree(child, signal);
  return Promise.race([Promise.all(pending), new Promise((res) => setTimeout(res, waitMs))]);
}

/** Stop a child politely, then firmly. Returns a function that cancels the timers. */
function stopWithEscalation(child, first = 'SIGINT') {
  killTree(child, first);
  const t1 = setTimeout(() => killTree(child, 'SIGTERM'), ESCALATE.termAfterMs);
  const t2 = setTimeout(() => killTree(child, 'SIGKILL'), ESCALATE.killAfterMs);
  t1.unref?.();
  t2.unref?.();
  return () => {
    clearTimeout(t1);
    clearTimeout(t2);
  };
}

export function exitCodeFor(code, signal) {
  if (code !== null && code !== undefined) return code;
  if (signal) return 128 + (osConstants.signals[signal] || 0);
  return 1;
}

/**
 * Spawn the agent and write `input` (the prompt) to its stdin.
 * Resolves { exitCode, signal, stderr } where stderr is the last 64 KB.
 */
export function runAgentProcess({ bin, args, input, cwd, env, onLine, onStderr, rawFile, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let raw = null;
    let rawErr = null;
    if (rawFile) {
      mkdirSync(dirname(rawFile), { recursive: true });
      raw = createWriteStream(rawFile, { flags: 'a' });
      rawErr = createWriteStream(rawFile.replace(/\.jsonl$/, '.stderr'), { flags: 'a' });
    }
    const closeFiles = () => {
      raw?.end();
      rawErr?.end();
    };
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: !IS_WIN });
    } catch (err) {
      closeFiles();
      return reject(err);
    }
    active.add(child);
    let stderr = '';
    let settled = false;
    let cancelEscalation = () => {};
    const onAbort = () => {
      cancelEscalation = stopWithEscalation(child, 'SIGINT');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    // The agent may exit without reading stdin; ignore EPIPE.
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      raw?.write(`${line}\n`);
      onLine(line);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString();
      rawErr?.write(chunk);
      stderr = (stderr + s).slice(-STDERR_KEEP);
      onStderr?.(s);
    });

    const cleanup = () => {
      settled = true;
      active.delete(child);
      cancelEscalation();
      signal?.removeEventListener('abort', onAbort);
      closeFiles();
    };
    child.on('error', (err) => {
      if (settled) return;
      cleanup();
      reject(err);
    });
    let exited = null;
    let closedOut = false;
    let grace = null;
    const finish = () => {
      if (settled || !exited || !closedOut) return;
      clearTimeout(grace);
      cleanup();
      resolve({ exitCode: exitCodeFor(exited.code, exited.signal), signal: exited.signal || null, stderr });
    };
    rl.on('close', () => {
      closedOut = true;
      finish();
    });
    child.on('exit', (code, sig) => {
      exited = { code, signal: sig };
      // After a stop request, anything left in the agent's group is
      // unsupervised: kill it now, in the same tick the leader exits, so the
      // group id can't have been reused yet.
      if (signal?.aborted) killTree(child, 'SIGKILL');
      if (!closedOut) {
        grace = setTimeout(() => {
          // A background process still holds the pipes: stop reading them.
          closedOut = true;
          rl.close();
          child.stdout.destroy();
          child.stderr.destroy();
          finish();
        }, EXIT_GRACE_MS);
      }
      finish();
    });
  });
}

/**
 * Run a shell command (the --done-when check). Exit 0 means done.
 * Resolves { exitCode, output, aborted, timedOut } with the last ~4 KB of output.
 */
export function runCheck(command, { cwd, env, timeoutMs = 30 * 60_000, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ exitCode: null, output: '', aborted: true, timedOut: false });
    const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: !IS_WIN });
    active.add(child);
    let output = '';
    let timedOut = false;
    let cancel = () => {};
    const keep = (c) => {
      output = (output + c.toString()).slice(-4096);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      output += `\n[graveyard-shift] check timed out after ${Math.round(timeoutMs / 1000)}s`;
      cancel = stopWithEscalation(child, 'SIGTERM');
    }, timeoutMs);
    const onAbort = () => {
      cancel = stopWithEscalation(child, 'SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let done = false;
    const end = (exitCode) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cancel();
      active.delete(child);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output, aborted: !!signal?.aborted, timedOut });
    };
    child.on('error', (err) => {
      output = String(err.message);
      end(127);
    });
    child.on('exit', (code, sig) => {
      // Stop leftovers (e.g. a watch-mode test runner) right now, while the
      // group id is certainly still ours, then don't wait for them on the pipes.
      killTree(child, 'SIGKILL');
      setTimeout(() => end(exitCodeFor(code, sig)), 200);
    });
    child.on('close', (code, sig) => end(exitCodeFor(code, sig)));
  });
}
