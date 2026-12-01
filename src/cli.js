import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.js';
import { clockFromEnv } from './clock.js';
import { runShift, DEFAULTS, EXIT, reasonText } from './shift.js';
import { report, shiftsFromEvents, formatShift } from './report.js';
import { readLog } from './log.js';
import { parseDuration, resolveUntil, formatClock, localTimeZone } from './time.js';
import { notify } from './notify.js';

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));

export const HELP = `graveyard-shift ${pkg.version}
Keep a coding agent working through usage limits: when it stops on a limit,
wait for the reset and resume the same session.

Usage
  graveyard-shift run --agent <claude|codex> [options] -- "<prompt>" [agent args...]
  graveyard-shift report [--all] [--json]

Everything after the prompt goes to the agent as-is. graveyard-shift adds no
permission or sandbox flags; your agent's own settings decide what it may do.

run options
  --agent <name>          claude or codex (required)
  --prompt <text>         the task (instead of putting it after --)
  --prompt-file <path>    read the task from a file
  --until <HH:MM>         don't start a resume after this local time
  --max-resumes <n>       stop after n resumes (default ${DEFAULTS.maxResumes})
  --done-when "<cmd>"     shell command; exit 0 means the task is done.
                          Checked after each run and before each wait. If the
                          agent finishes but the check fails, it is resumed.
  --resume-prompt <text>  what to send on resume
                          (default: "${DEFAULTS.resumePrompt}")
  --buffer <dur>          extra wait after the stated reset (default 2m)
  --backoff <dur>         first wait when no reset time is given (default 30m);
                          doubles each time, up to --max-backoff (default 2h)
  --max-wait <dur>        stop instead of waiting longer than this (default 12h)
  --bin <path>            agent executable (default: claude / codex on PATH)
  --notify                desktop notification when the shift ends
  --raw                   print the agent's raw JSON lines
  --dir <path>            where .graveyard-shift/ lives (default: current dir)

report options
  --all                   every shift in the log, not just the last
  --json                  machine-readable

Durations: 90s, 15m, 2h, 1h30m.
Exit codes: 0 done, 1 agent error, 2 bad usage, 3 stopped by a stop condition, 130 Ctrl+C.
`;

class UsageError extends Error {}

const VALUE_FLAGS = new Set([
  '--agent', '--prompt', '--prompt-file', '--until', '--max-resumes', '--done-when', '--resume-prompt',
  '--buffer', '--backoff', '--max-backoff', '--max-wait', '--bin', '--dir', '--min-wait',
]);
const BOOL_FLAGS = new Set(['--notify', '--raw', '--all', '--json', '--help', '-h', '--version', '-v']);

export function parseArgs(argv) {
  const out = { _: [], flags: {}, passthrough: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out.passthrough = argv.slice(i + 1);
      break;
    }
    if (a.startsWith('--') && a.includes('=')) {
      const [k, ...v] = a.split('=');
      if (!VALUE_FLAGS.has(k)) throw new UsageError(`Unknown option ${k}`);
      out.flags[k] = v.join('=');
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      out.flags[a] = argv[++i];
      continue;
    }
    if (BOOL_FLAGS.has(a)) {
      out.flags[a] = true;
      continue;
    }
    if (a.startsWith('-')) throw new UsageError(`Unknown option ${a}. Agent flags go after the prompt, following --.`);
    out._.push(a);
  }
  return out;
}

export function buildRunOptions(parsed, { cwd, now, tz = localTimeZone() }) {
  const f = parsed.flags;
  const agentName = f['--agent'];
  if (!agentName) throw new UsageError('--agent is required (claude or codex)');
  const agent = AGENTS[agentName];
  if (!agent) throw new UsageError(`Unknown agent "${agentName}". Use claude or codex.`);

  let prompt = f['--prompt'] ?? null;
  if (f['--prompt-file']) prompt = readFileSync(resolve(cwd, f['--prompt-file']), 'utf8').trim();
  let userArgs = parsed.passthrough ? [...parsed.passthrough] : [];
  if (prompt == null) {
    if (!userArgs.length) throw new UsageError('No prompt. Put it after --, e.g. graveyard-shift run --agent claude -- "fix the tests"');
    prompt = userArgs.shift();
  }
  if (!String(prompt).trim()) throw new UsageError('The prompt is empty.');
  if (parsed._.length) throw new UsageError(`Unexpected argument "${parsed._[0]}". Put the prompt after --.`);
  const clash = agent.checkUserArgs(userArgs);
  if (clash) throw new UsageError(clash);

  const num = (k, d) => {
    if (f[k] == null) return d;
    const n = Number(f[k]);
    if (!Number.isInteger(n) || n < 0) throw new UsageError(`${k} must be a whole number`);
    return n;
  };
  const dur = (k, d) => {
    if (f[k] == null) return d;
    try {
      return parseDuration(f[k]);
    } catch (e) {
      throw new UsageError(`${k}: ${e.message}`);
    }
  };
  let untilAt = null;
  if (f['--until']) {
    try {
      untilAt = resolveUntil(f['--until'], now, tz);
    } catch (e) {
      throw new UsageError(e.message);
    }
  }

  return {
    agent,
    prompt,
    userArgs,
    cwd,
    baseDir: f['--dir'] ? resolve(cwd, f['--dir']) : cwd,
    bin: f['--bin'] || null,
    untilAt,
    maxResumes: num('--max-resumes', DEFAULTS.maxResumes),
    doneWhen: f['--done-when'] || null,
    resumePrompt: f['--resume-prompt'] || DEFAULTS.resumePrompt,
    bufferMs: dur('--buffer', DEFAULTS.bufferMs),
    backoffMs: dur('--backoff', DEFAULTS.backoffMs),
    maxBackoffMs: dur('--max-backoff', DEFAULTS.maxBackoffMs),
    maxWaitMs: dur('--max-wait', DEFAULTS.maxWaitMs),
    minWaitMs: Math.max(dur('--min-wait', DEFAULTS.minWaitMs), 60_000), // floor: never retry within a minute
    raw: !!f['--raw'],
    notify: !!f['--notify'],
    tz,
  };
}

export async function main(argv, { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const say = (s) => stdout.write(`${s}\n`);
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    stderr.write(`graveyard-shift: ${e.message}\nRun graveyard-shift --help for usage.\n`);
    return EXIT.usage;
  }
  const cmd = parsed._.shift();
  if (parsed.flags['--version'] || parsed.flags['-v']) {
    say(pkg.version);
    return 0;
  }
  if (!cmd || parsed.flags['--help'] || parsed.flags['-h'] || cmd === 'help') {
    say(HELP);
    return cmd || parsed.flags['--help'] || parsed.flags['-h'] ? 0 : EXIT.usage;
  }

  if (cmd === 'report') {
    const baseDir = parsed.flags['--dir'] ? resolve(cwd, parsed.flags['--dir']) : cwd;
    say(report(baseDir, { all: !!parsed.flags['--all'], json: !!parsed.flags['--json'] }).text);
    return 0;
  }

  if (cmd !== 'run') {
    stderr.write(`graveyard-shift: unknown command "${cmd}". Use run or report.\n`);
    return EXIT.usage;
  }

  let clock;
  let opts;
  try {
    clock = clockFromEnv(env);
    opts = buildRunOptions(parsed, { cwd, now: clock.now() });
  } catch (e) {
    stderr.write(`graveyard-shift: ${e.message}\n`);
    return EXIT.usage;
  }

  const controller = new AbortController();
  let interrupts = 0;
  const onSigint = () => {
    interrupts += 1;
    if (interrupts > 1) process.exit(EXIT.interrupted);
    stderr.write('\n[graveyard-shift] stopping (Ctrl+C again to force)\n');
    controller.abort();
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigint);

  if (opts.untilAt) say(`[graveyard-shift] no resumes after ${formatClock(opts.untilAt, clock.now(), opts.tz)}`);

  let result;
  try {
    result = await runShift({ ...opts, env, signal: controller.signal }, {
      clock,
      print: say,
      printErr: (s) => stderr.write(s),
    });
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigint);
  }

  const shifts = shiftsFromEvents(readLog(opts.baseDir)).filter((s) => s.id === result.shift);
  say('');
  if (shifts[0]) say(formatShift(shifts[0], opts.tz));
  say(`\nlog: ${result.logFile}`);
  if (opts.notify) {
    notify('graveyard-shift', `${opts.agent.name}: ${reasonText(result.reason)} after ${result.attempts} run${result.attempts === 1 ? '' : 's'}`);
  }
  return result.exitCode;
}
