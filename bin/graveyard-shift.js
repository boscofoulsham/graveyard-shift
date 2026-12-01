#!/usr/bin/env node
import { main } from '../src/cli.js';

// A closed pipe (e.g. `| head`, or a log viewer that went away) must not kill
// a shift that is minding an agent overnight. Keep going without output.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err.code !== 'EPIPE') throw err;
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
