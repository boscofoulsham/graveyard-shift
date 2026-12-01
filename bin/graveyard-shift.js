#!/usr/bin/env node
import { main } from '../src/cli.js';

// Losing our output must not kill a shift that is minding an agent: a closed
// pipe (`| head`) gives EPIPE, a closed terminal or dropped SSH session gives
// EIO/ENXIO. Keep going without output so the agent is still stopped
// properly and shift_end is written.
const LOST_OUTPUT = new Set(['EPIPE', 'EIO', 'ENXIO', 'ECONNRESET']);
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (!LOST_OUTPUT.has(err.code)) throw err;
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`graveyard-shift: ${err?.stack || err}\n`);
    process.exitCode = 1;
  },
);
