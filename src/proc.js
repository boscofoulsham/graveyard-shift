// Child process helpers: run the agent and stream its output line by line,
// and run the --done-when check.

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

const STDERR_KEEP = 64 * 1024;

/**
 * Spawn the agent. stdin is closed (headless runs must not wait on a prompt).
 * Resolves { exitCode, signal, stderr } where stderr is the last 64 KB.
 */
export function runAgentProcess({ bin, args, cwd, env, onLine, onStderr, rawFile, signal }) {
  return new Promise((resolve, reject) => {
    let raw = null;
    if (rawFile) {
      mkdirSync(dirname(rawFile), { recursive: true });
      raw = createWriteStream(rawFile, { flags: 'a' });
    }
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      raw?.end();
      return reject(err);
    }
    let stderr = '';
    let settled = false;
    const onAbort = () => child.kill('SIGINT');
    signal?.addEventListener('abort', onAbort, { once: true });

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      raw?.write(`${line}\n`);
      onLine(line);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString();
      stderr = (stderr + s).slice(-STDERR_KEEP);
      onStderr?.(s);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      raw?.end();
      reject(err);
    });
    let exited = null;
    let closedOut = false;
    const finish = () => {
      if (settled || !exited || !closedOut) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      raw?.end();
      resolve({ exitCode: exited.code, signal: exited.signal, stderr });
    };
    rl.on('close', () => {
      closedOut = true;
      finish();
    });
    child.on('exit', (code, sig) => {
      exited = { code: code ?? (sig ? 128 : 1), signal: sig };
      finish();
    });
  });
}

/**
 * Run a shell command (the --done-when check). Exit 0 means done.
 * Resolves { exitCode, output } with the last ~4 KB of combined output.
 */
export function runCheck(command, { cwd, env, timeoutMs = 30 * 60_000, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const keep = (c) => {
      output = (output + c.toString()).slice(-4096);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      output += `\n[graveyard-shift] check timed out after ${Math.round(timeoutMs / 1000)}s`;
      child.kill('SIGTERM');
    }, timeoutMs);
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, output: String(err.message) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code ?? 1, output });
    });
  });
}
