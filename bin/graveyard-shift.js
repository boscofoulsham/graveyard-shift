#!/usr/bin/env node
// Node 18 and 20 abort at exit (SIGABRT in ResetStdio) when the terminal has
// been closed, which would skip writing the end of the shift. Both are past
// end of life, so require 22+ up front with a clear message.
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  process.stderr.write(`graveyard-shift needs Node 22 or newer (this is ${process.version}).\n`);
  process.exit(1);
}

const { main } = await import('../src/cli.js');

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
