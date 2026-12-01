// Real and fake clocks. The real clock sleeps in short steps and re-reads the
// wall clock, so a laptop that sleeps through the reset wakes up and carries on
// instead of finishing a stale timer hours late.

const STEP = 30_000;

function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

export function realClock() {
  return {
    fake: false,
    now: () => Date.now(),
    sleepUntil(target, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        let timer;
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const tick = () => {
          const left = target - Date.now();
          if (left <= 0) {
            signal?.removeEventListener('abort', onAbort);
            return resolve();
          }
          timer = setTimeout(tick, Math.min(left, STEP));
        };
        tick();
      });
    },
  };
}

/**
 * Fake clock: starts at `startMs`, runs at real speed, and sleeping jumps
 * forward instantly. Used by the tests (GRAVEYARD_SHIFT_FAKE_NOW) so an
 * overnight run finishes in a second.
 */
export function fakeClock(startMs) {
  const realStart = Date.now();
  let skipped = 0;
  const now = () => startMs + (Date.now() - realStart) + skipped;
  return {
    fake: true,
    now,
    sleeps: [],
    async sleepUntil(target, signal) {
      if (signal?.aborted) throw abortError();
      const ms = Math.max(0, target - now());
      this.sleeps.push(ms);
      skipped += ms;
    },
  };
}

export function clockFromEnv(env = process.env) {
  const fake = env.GRAVEYARD_SHIFT_FAKE_NOW;
  if (fake) {
    const ms = Date.parse(fake);
    if (Number.isNaN(ms)) throw new Error(`GRAVEYARD_SHIFT_FAKE_NOW is not a date: ${fake}`);
    return fakeClock(ms);
  }
  return realClock();
}
