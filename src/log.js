// Append-only JSONL log at <dir>/.graveyard-shift/log.jsonl. One line per event.

import { mkdirSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_DIR = '.graveyard-shift';

export function logPaths(baseDir) {
  const dir = join(baseDir, STATE_DIR);
  return { dir, log: join(dir, 'log.jsonl'), runs: join(dir, 'runs') };
}

export function createLogger(baseDir, clock) {
  const paths = logPaths(baseDir);
  mkdirSync(paths.dir, { recursive: true });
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
