import { readFileSync, mkdtempSync, chmodSync, statSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.js';
import { clockFromEnv } from './clock.js';
import { runShift, DEFAULTS, EXIT, reasonText } from './shift.js';
import { report, shiftsFromEvents, formatShift } from './report.js';
import { readLog, ensureStateDir } from './log.js';
import { killAllChildren } from './proc.js';
import { parseDuration, resolveUntil, formatClock, localTimeZone } from './time.js';
import { notify } from './notify.js';

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));

export const HELP = `graveyard-shift ${pkg.version}
Keep a coding agent working through usage limits: when it stops on a limit,
wait for the reset and resume the same session.

Usage
  graveyard-shift run --agent <claude|codex> [options] -- "<prompt>" [agent args...]
  graveyard-shift report [--all] [--json]
  graveyard-shift demo      watch a night play out with a fake agent (no account, no usage)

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
  --check-timeout <dur>   a --done-when check running longer counts as failed
                          (default 30m)
  --bin <path>            agent executable (default: claude / codex on PATH)
  --notify                desktop notification when the shift ends
  --ignore-hup            keep going when the terminal closes (SIGHUP); for
                          nohup/setsid use. Output is dropped once the terminal
                          is gone; read the log or run report later
  --raw                   print the agent's raw JSON lines
  --dir <path>            where .graveyard-shift/ lives (default: current dir)

report options
  --all                   every shift in the log, not just the last
  --json                  machine-readable

Durations: 90s, 15m, 2h, 1h30m.
Exit codes: 0 done, 1 agent error, 2 bad usage, 3 stopped by a stop condition,
130 Ctrl+C (143 SIGTERM, 129 SIGHUP).
`;

class UsageError extends Error {}

// Conventional 128 + signal number.
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

const VALUE_FLAGS = new Set([
  '--agent', '--prompt', '--prompt-file', '--until', '--max-resumes', '--done-when', '--resume-prompt',
  '--buffer', '--backoff', '--max-backoff', '--max-wait', '--bin', '--dir', '--min-wait', '--check-timeout',
]);
const BOOL_FLAGS = new Set(['--notify', '--ignore-hup', '--raw', '--all', '--json', '--help', '-h', '--version', '-v']);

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
      if (!v.join('=')) throw new UsageError(`${k} needs a value`);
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
    // `-- Fix the tests` (unquoted) would send "Fix" as the prompt and hand
    // "the tests" to the agent as stray arguments. Nothing valid starts the
    // agent arguments with a bare word, so refuse.
    if (userArgs.length && !userArgs[0].startsWith('-')) {
      throw new UsageError(
        `"${userArgs[0]}" follows the prompt but isn't a flag. Quote the whole prompt: -- "${[prompt, ...userArgs.slice(0, 3)].join(' ')}${userArgs.length > 3 ? ' …' : ''}"`,
      );
    }
  }
  if (!String(prompt).trim()) throw new UsageError('The prompt is empty.');
  if (agent.maxPromptBytes && Buffer.byteLength(prompt) > agent.maxPromptBytes) {
    throw new UsageError(`The prompt is too large for ${agent.name} (${Buffer.byteLength(prompt)} bytes; its stdin limit is ${agent.maxPromptBytes}).`);
  }
  if (parsed._.length) throw new UsageError(`Unexpected argument "${parsed._[0]}". Put the prompt after --.`);
  const clash = agent.checkUserArgs(userArgs);
  if (clash) throw new UsageError(clash);

  const num = (k, d) => {
    if (f[k] == null) return d;
    if (!String(f[k]).trim()) throw new UsageError(`${k} needs a value`);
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

  const baseDir = f['--dir'] ? resolve(cwd, f['--dir']) : cwd;
  try {
    ensureStateDir(baseDir);
  } catch (e) {
    throw new UsageError(`can't use ${baseDir} for the log (${e.code || e.message}). Check --dir.`);
  }

  return {
    agent,
    prompt,
    userArgs,
    cwd,
    baseDir,
    bin: f['--bin'] || null,
    untilAt,
    maxResumes: num('--max-resumes', DEFAULTS.maxResumes),
    doneWhen: f['--done-when'] || null,
    resumePrompt: f['--resume-prompt'] || DEFAULTS.resumePrompt,
    bufferMs: dur('--buffer', DEFAULTS.bufferMs),
    backoffMs: dur('--backoff', DEFAULTS.backoffMs),
    maxBackoffMs: dur('--max-backoff', DEFAULTS.maxBackoffMs),
    maxWaitMs: dur('--max-wait', DEFAULTS.maxWaitMs),
    checkTimeoutMs: dur('--check-timeout', DEFAULTS.checkTimeoutMs),
    minWaitMs: Math.max(dur('--min-wait', DEFAULTS.minWaitMs), 60_000), // floor: never retry within a minute
    raw: !!f['--raw'],
    notify: !!f['--notify'],
    ignoreHup: !!f['--ignore-hup'],
    tz,
  };
}

export async function main(argv, { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr, isDemo = false } = {}) {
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

  if (cmd === 'demo') return demo({ env, stdout, stderr });

  if (cmd !== 'run') {
    stderr.write(`graveyard-shift: unknown command "${cmd}". Use run, report or demo.\n`);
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

  // First signal: stop the shift. The agent gets SIGINT, then SIGTERM and
  // SIGKILL if it doesn't exit (see proc.js). A second signal force-quits,
  // killing the agent's whole process group first so nothing is orphaned.
  const controller = new AbortController();
  let interrupts = 0;
  let stopSignal = null;
  const onSignal = (sig) => {
    interrupts += 1;
    stopSignal = stopSignal || sig;
    if (interrupts > 1) {
      killAllChildren('SIGKILL').then(() => process.exit(SIGNAL_EXIT[stopSignal] || EXIT.interrupted));
      return;
    }
    stderr.write(`\n[graveyard-shift] stopping (${sig === 'SIGINT' ? 'Ctrl+C' : sig} again to force)\n`);
    controller.abort();
  };
  const handled = opts.ignoreHup ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = Object.fromEntries(handled.map((sig) => [sig, () => onSignal(sig)]));
  // Node resets SIGHUP to "terminate" at startup, so `nohup` alone doesn't
  // protect us. --ignore-hup installs a handler that does nothing.
  if (opts.ignoreHup) handlers.SIGHUP = () => {};
  for (const [sig, h] of Object.entries(handlers)) process.on(sig, h);

  if (opts.untilAt) say(`[graveyard-shift] no resumes after ${formatClock(opts.untilAt, clock.now(), opts.tz)}`);

  let result;
  try {
    result = await runShift({ ...opts, env, signal: controller.signal }, {
      clock,
      print: say,
      printErr: (s) => stderr.write(s),
    });
  } finally {
    for (const [sig, h] of Object.entries(handlers)) process.off(sig, h);
  }
  if (result.reason === 'interrupted' && stopSignal) result.exitCode = SIGNAL_EXIT[stopSignal] || result.exitCode;

  const shifts = shiftsFromEvents(readLog(opts.baseDir)).filter((s) => s.id === result.shift);
  say('');
  if (shifts[0]) say(formatShift(shifts[0], opts.tz));
  if (!isDemo) say(`\nlog: ${result.logFile}`);
  if (opts.notify) {
    notify('graveyard-shift', `${opts.agent.name}: ${reasonText(result.reason)} after ${result.attempts} run${result.attempts === 1 ? '' : 's'}`);
  }
  return result.exitCode;
}

// `graveyard-shift demo`: a full shift against the bundled fake agent, on a
// fake clock starting at 23:10 tonight, in a throwaway temp folder.
async function demo({ env, stdout, stderr }) {
  const work = mkdtempSync(join(tmpdir(), 'graveyard-shift-demo-'));
  const fake = fileURLToPath(new URL('../test/fixtures/fake-agent.js', import.meta.url));
  // npm may unpack the fixture without its executable bit.
  try {
    if (!(statSync(fake).mode & 0o100)) chmodSync(fake, 0o755);
  } catch {
    stderr.write(`graveyard-shift: can't make ${fake} executable; run: chmod +x "${fake}"\n`);
    return EXIT.usage;
  }
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const tonight = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T23:10:00`; // local time
  stdout.write(`Demo: a fake agent hits a usage limit at 23:10 and resets at 3am. The clock is fake, so the wait takes no time.\nNothing real is run and no usage is spent. It runs in a temp folder that is removed afterwards.\n\n`);
  try {
    return await main(
    [
      'run', '--agent', 'claude', '--bin', fake, '--until', '07:00', '--done-when', 'test -f .fake/done.marker',
      '--', 'Fix the failing tests in src/', '--permission-mode', 'acceptEdits',
    ],
    {
      cwd: work,
      isDemo: true,
      stdout,
      stderr,
      env: {
        ...env,
        GRAVEYARD_SHIFT_FAKE_NOW: new Date(tonight).toISOString(),
        FAKE_AGENT_STATE: join(work, '.fake'),
        FAKE_AGENT_SCENARIO: 'limit,success+mark',
        FAKE_RESET: '3am',
      },
    },
    );
  } finally {
    // Only ever the temp folder this function just created.
    rmSync(work, { recursive: true, force: true });
  }
}
