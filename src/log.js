// Append-only JSONL log at <dir>/.graveyard-shift/log.jsonl. One line per event.

import { mkdirSync, appendFileSync, readFileSync, existsSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_DIR = '.graveyard-shift';

export function logPaths(baseDir) {
  const dir = join(baseDir, STATE_DIR);
  return { dir, log: join(dir, 'log.jsonl'), runs: join(dir, 'runs'), running: join(dir, 'running') };
}

/**
 * Create .graveyard-shift/ with a .gitignore of "*", so prompts and raw
 * transcripts never end up in the user's commits (an agent running
 * `git add -A` would otherwise pick them up). Throws on a bad --dir.
 */
export function ensureStateDir(baseDir) {
  const paths = logPaths(baseDir);
  mkdirSync(paths.dir, { recursive: true });
  const gi = join(paths.dir, '.gitignore');
  if (!existsSync(gi)) writeFileSync(gi, '# Written by graveyard-shift: keep logs and transcripts out of git.\n*\n');
  return paths;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * Mark this process as running a shift in baseDir. Returns the pids of other
 * live shifts here (for a warning) and a release() function.
 */
export function claimRunning(baseDir) {
  const { running } = ensureStateDir(baseDir);
  mkdirSync(running, { recursive: true });
  const others = [];
  for (const name of readdirSync(running)) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    if (pidAlive(pid)) others.push(pid);
    else {
      try {
        unlinkSync(join(running, name)); // our own stale marker from a crashed run
      } catch {}
    }
  }
  const mine = join(running, String(process.pid));
  writeFileSync(mine, new Date().toISOString());
  let released = false;
  return {
    others,
    release() {
      if (released) return;
      released = true;
      try {
        unlinkSync(mine);
      } catch {}
    },
  };
}

export function createLogger(baseDir, clock) {
  const paths = ensureStateDir(baseDir);
  return {
    paths,
    write(type, fields = {}) {
      const line = { ts: new Date(clock.now()).toISOString(), type, ...fields };
      appendFileSync(paths.log, `${JSON.stringify(line)}\n`);
      return line;
    },
  };
}

export function readLog(baseDir) {
  const { log } = logPaths(baseDir);
  if (!existsSync(log)) return [];
  const out = [];
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A half-written last line after a crash; skip it.
    }
  }
  return out;
}
