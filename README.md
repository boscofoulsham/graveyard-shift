# graveyard-shift

Start a long task with Claude Code or Codex CLI before bed. When the agent stops on a usage limit, graveyard-shift waits for the reset and resumes the same session. It keeps doing that until the task is done or a stop condition is met.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes).

## The problem

You start a long job before bed. The agent hits its 5-hour limit at 1am and sits there until you get up. People have been asking for an auto-resume:

- [openai/codex#21073](https://github.com/openai/codex/issues/21073): auto-resume a CLI session when the usage limit resets
- [openai/codex#28931](https://github.com/openai/codex/issues/28931): auto-resume `/goal` after the 5h limit resets
- [anthropics/claude-code#3138](https://github.com/anthropics/claude-code/issues/3138): `--resume` after hitting usage limits

## Demo

<!-- demo.gif: record with vhs demo.tape -->

This is real output from `bash scripts/demo.sh`. The demo uses the bundled fake agent and a fake clock, so the 4-hour wait passes in under a second and no account is needed. With a real agent, its own output appears in place of the fake lines.

```text
$ bash scripts/demo.sh
[graveyard-shift] no resumes after Wed 2 Dec 07:00
[graveyard-shift] start — claude session 69bc338c-65b9-4367-ae76-84f8befc17e5 at 23:10
[claude] session 69bc338c-65b9-4367-ae76-84f8befc17e5 (claude-test-model)
Working on it (call 1).
· Bash npm test
[claude] result: error, 3 turns — You've hit your session limit · resets 3am (UTC)
[graveyard-shift] usage limit: You've hit your session limit · resets 3am (UTC) (resets Wed 2 Dec 03:00)
[graveyard-shift] checking: test -f .fake/done.marker
[graveyard-shift] check failed (exit 1)
[graveyard-shift] waiting 3h 52m until Wed 2 Dec 03:02. Ctrl+C to stop.
[graveyard-shift] resume #1 — claude session 69bc338c-65b9-4367-ae76-84f8befc17e5 at 03:02
[claude] session 69bc338c-65b9-4367-ae76-84f8befc17e5 (claude-test-model)
Working on it (call 2).
· Bash npm test
[claude] result: success, 3 turns
[graveyard-shift] checking: test -f .fake/done.marker
[graveyard-shift] check passed

graveyard-shift report: claude shift started Tue 1 Dec 23:10
  task      Fix the failing tests in src/
  ended     Wed 2 Dec 03:02  (3h 52m)
  outcome   done-when check passed  [exit 0]
  runs      2 (1 start + 1 resume)
  limits    1 hit
  waited    3h 52m over 1 wait
  check     test -f .fake/done.marker  →  passed
  session   69bc338c-65b9-4367-ae76-84f8befc17e5

  #1  23:10 → 23:10  limit  (reset 03:00)
  #2  03:02 → 03:02  success
```

## Quick start (about 5 minutes)

You need [Node.js](https://nodejs.org/) 22 or newer and [Git](https://git-scm.com/downloads). The demo needs nothing else: no account and no API key. For a real run you also need [Claude Code](https://code.claude.com/docs/en/quickstart) or [Codex CLI](https://learn.chatgpt.com/docs/non-interactive-mode), installed and signed in. graveyard-shift has no API key of its own. It uses your agent's login.

### 1. Check your Node version

```sh
node --version
```

It should print `v22` or higher. If not, install the current LTS from [nodejs.org](https://nodejs.org/).

### 2. Get the code

```sh
git clone https://github.com/boscofoulsham/graveyard-shift.git
cd graveyard-shift
npm install
```

There are no dependencies, so `npm install` finishes at once.

### 3. Try it (no account needed)

```sh
node bin/graveyard-shift.js demo
```

A fake agent hits a usage limit at 23:10, the fake clock jumps to the reset, and the shift resumes and finishes. It takes about a second and nothing real is run. This is a real excerpt (the dates show whatever day you run it):

```text
[graveyard-shift] usage limit: You've hit your session limit · resets 3am (resets Tue 8 Dec 03:00)
[graveyard-shift] waiting 3h 52m until Tue 8 Dec 03:02. Ctrl+C to stop.
...
  outcome   done-when check passed  [exit 0]
  runs      2 (1 start + 1 resume)
  limits    1 hit
  waited    3h 52m over 1 wait
```

### 4. Run it on your own project

Open a terminal in the project you want worked on, then run one of these. Replace the prompt and the `--done-when` command with your own.

```sh
# Claude Code
npx graveyard-shift run --agent claude --until 07:30 --done-when "npm test" \
  -- "YOUR-TASK, in quotes" --permission-mode acceptEdits --allowedTools "Bash(npm test *)"

# Codex CLI
npx graveyard-shift run --agent codex --until 07:30 --done-when "npm test" \
  -- "YOUR-TASK, in quotes" --sandbox workspace-write
```

`--until 07:30` means no new resume starts after 07:30 local time. `--done-when` is the command that tells it the job is finished. Try a small task first to check your agent's login and permissions.

### 5. Read the report

```sh
npx graveyard-shift report
```

This prints the summary of the last shift. Add `--all` for every shift, or `--json` for machine-readable output. The full log is in `.graveyard-shift/log.jsonl` in your project folder.

### If something goes wrong

| What you see | Why | Fix |
| --- | --- | --- |
| `graveyard-shift needs Node 22 or newer` | Your Node is too old. | Install Node 22+ from [nodejs.org](https://nodejs.org/), then try again. |
| `could not find "claude" on PATH` (or `"codex"`) | The agent isn't installed, or is somewhere else. | Install it, or pass `--bin /path/to/agent`. |
| `--agent is required (claude or codex)` | `run` needs to know which agent to use. | Add `--agent claude` or `--agent codex`. |
| `"the" follows the prompt but isn't a flag` | The prompt isn't quoted. | Put the whole prompt in quotes after `--`. |
| `agent stopped with an error that is not a usage limit` | The agent failed for another reason, such as not being signed in. This stops the shift on purpose. | Start the agent once by hand, sign in, check it works, then run again. Read the reason on the `#1` line of the report. |
| The agent runs but changes nothing | In headless mode, edits and commands that need approval are denied. | Pass permission flags after the prompt. See [Permissions are yours to set](#permissions-are-yours-to-set). |
| The shift stops at night, with exit code `3` | `--until`, `--max-resumes` or `--max-wait` was reached. | Raise the limit, or start a new shift. |

## Running it overnight

The first argument after `--` is the prompt, so quote it. A bare word after it (`-- Fix the tests` unquoted) is refused. Everything after the prompt goes to the agent unchanged. The prompt itself is sent on the agent's stdin, so a prompt that starts with `-` or runs to many pages is fine.

To watch a whole night play out again without a real agent, an account or any usage (fake agent, fake clock, temp folder):

```sh
npx graveyard-shift demo
```

For overnight runs, start it inside `tmux` or `screen`, so closing the terminal or dropping an SSH connection doesn't stop the shift. You can also run it as a service, with `systemd-run --user` on Linux or a launchd job on macOS. Plain `nohup` is not enough: Node resets SIGHUP at startup, so add `--ignore-hup` if you use `nohup` or `setsid`. Without that flag, a closed terminal ends the shift: the agent is stopped the same way as on Ctrl+C, and the log records how the shift ended.

### Permissions are yours to set

graveyard-shift never adds permission, approval or sandbox flags. Nobody is awake to approve anything, so pass what the agent may do yourself, after the prompt:

- **Claude Code**: in `claude -p`, any call that needs approval is denied unless something approves it. From v2.1.302, `-p` runs start in Manual mode when nothing sets a permission mode ([headless docs](https://code.claude.com/docs/en/headless#auto-approve-tools)). Common choices are `--permission-mode acceptEdits` plus a few `--allowedTools` rules, or permission rules in `.claude/settings.json`.
- **Codex CLI**: `codex exec` runs in a read-only sandbox by default. Use `--sandbox workspace-write` to let it edit files ([non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)).

If you pass `--dangerously-skip-permissions` or a full-access sandbox, that is your choice. graveyard-shift passes it on and does nothing else with it.

## Options

```text
graveyard-shift run --agent <claude|codex> [options] -- "<prompt>" [agent args...]

  --until <HH:MM>         don't start a resume after this local time
  --max-resumes <n>       stop after n resumes (default 10)
  --done-when "<cmd>"     shell command; exit 0 means done. Checked when the agent
                          finishes a run and before each wait (not after an agent
                          error, which ends the shift). If the agent finishes but
                          the check fails, it is resumed with the check's last
                          output lines.
  --check-timeout <dur>   a check running longer than this counts as failed (default 30m)
  --resume-prompt <text>  what to send on resume
  --buffer <dur>          extra wait after the stated reset (default 2m)
  --backoff <dur>         first wait when no reset time is given (default 30m),
                          doubling up to --max-backoff (default 2h)
  --max-wait <dur>        stop rather than wait longer than this (default 12h),
                          so a weekly limit doesn't keep a process asleep for days
  --prompt / --prompt-file  the task, as an alternative to putting it after --
  --bin <path>            agent executable (default: claude / codex on PATH)
  --notify                desktop notification at the end (osascript / notify-send)
  --ignore-hup            keep going when the terminal closes (for nohup / setsid)
  --raw                   print the agent's raw JSON lines
  --dir <path>            where .graveyard-shift/ lives (default: current dir)

graveyard-shift report [--all] [--json]
```

Exit codes: `0` done, `1` agent error, `2` bad usage, `3` stopped by `--until`, `--max-resumes` or `--max-wait`, `130` Ctrl+C (`143` SIGTERM, `129` SIGHUP).

Stopping: the first Ctrl+C asks the agent to stop (SIGINT), then sends SIGTERM after 3s and SIGKILL after 6s if it hasn't. A second Ctrl+C kills it straight away. Either way the agent's whole process group goes, so nothing is left running behind you.

## How it works

1. It runs the agent headless and reads its JSON event stream:
   - Claude Code: `claude -p --output-format stream-json --verbose --session-id <uuid>`, with the prompt on stdin
   - Codex: `codex exec --json -`, with the prompt on stdin. Codex reports the thread id in `thread.started`.
2. When the run ends, it decides between three outcomes: finished, usage limit, or some other error. Any other error stops the shift straight away. Only text the CLI itself produces counts as a usage limit: the result message, error events, stderr. What the model wrote doesn't count, so an agent editing rate-limit copy in your app won't be mistaken for one.
3. On a usage limit, it reads the reset time from the message, adds a 2 minute buffer and sleeps until then. It sleeps in short steps and re-checks the wall clock, so a laptop that sleeps through the reset carries on when it wakes. If the message has no time, it backs off from 30 minutes, doubling up to 2 hours. It never retries within a minute.
4. Then it resumes the same session with a short "carry on" prompt:
   - Claude Code: `claude -p --resume <session-id>`. `--continue` would not work, because it skips sessions created with `claude -p` ([CLI reference](https://code.claude.com/docs/en/cli-reference)).
   - Codex: `codex exec --json [your options] resume <thread-id> -` ([non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)). It never uses `resume --last`, which would pick up whatever Codex session is newest. If no thread id was seen, the shift stops.
5. Every event goes to `.graveyard-shift/log.jsonl`. Each run's raw stdout and stderr go to `.graveyard-shift/runs/`. `report` turns the log into the summary above. The folder gets its own `.gitignore`, so an agent running `git add -A` won't commit your prompts and transcripts. If another shift is already running in the same folder, you get a warning.

### Limit messages it understands

| Message | Source |
| --- | --- |
| `You've hit your session limit · resets 3:45pm` (also weekly, Opus, Sonnet) | [Claude Code error reference](https://code.claude.com/docs/en/errors#youve-hit-your-session-limit) |
| `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":…}}` | [Agent SDK types](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent) |
| `spend limit reached · resets Dec 1` (gateway, 00:00 UTC) | [Claude Code error reference](https://code.claude.com/docs/en/errors#spend-limit-reached) |
| `You've hit your session limit · resets 5am (Asia/Tokyo)` from a non-interactive run | [anthropics/claude-code#84690](https://github.com/anthropics/claude-code/issues/84690) |
| `You've hit your limit · resets 7pm (America/Los_Angeles)` | [#22662](https://github.com/anthropics/claude-code/issues/22662), [#9236](https://github.com/anthropics/claude-code/issues/9236) |
| `Claude usage limit reached. Your limit will reset at 3pm (America/Santiago).` | [#9236](https://github.com/anthropics/claude-code/issues/9236), [#6119](https://github.com/anthropics/claude-code/issues/6119) |
| `Claude usage limit reached. Your limit will reset at Oct 7, 1am.` | [#8620](https://github.com/anthropics/claude-code/issues/8620) |
| `Weekly limit reached ∙ resets 6pm` | [#9564](https://github.com/anthropics/claude-code/issues/9564) |
| `Claude AI usage limit reached\|1751911200` (epoch seconds, older versions) | [#3138](https://github.com/anthropics/claude-code/issues/3138), [#6119](https://github.com/anthropics/claude-code/issues/6119) |
| `You’ve hit your usage limit. … try again at 6:34 AM.` / `… Try again at Dec 3rd, 2026 6:34 AM.` / `… Try again later.` | Codex source, [`codex-rs/protocol/src/error.rs`](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/error.rs) |
| `try again in 4 days 20 hours` | reported in [openai/codex#21073](https://github.com/openai/codex/issues/21073) |

It does **not** wait on messages that a timer won't fix, such as `Credit balance is too low`, `Your workspace is out of credits`, or a monthly spend limit with no reset time. It also doesn't wait on `Context limit reached`, which is the context window and not your usage. All of these stop the shift.

## Do you need this?

- **Claude Code in an open terminal**: since v2.1.234, an interactive session on a claude.ai plan waits for the reset and continues on its own, up to three times in a row ([docs](https://code.claude.com/docs/en/interactive-mode#wait-for-a-usage-limit-to-reset)). If that covers you, you don't need this.
- **Claude Code headless**: with `CLAUDE_CODE_RETRY_WATCHDOG=1` set (v2.1.186+), Claude Code keeps retrying `429` and `529` errors, and a request can wait for a claude.ai plan's usage limit to reset. `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS` caps how long each request waits ([env vars](https://code.claude.com/docs/en/env-vars), [retry behaviour](https://code.claude.com/docs/en/errors#tune-retry-behavior)). If you only use Claude Code and that works for you, try it first. graveyard-shift adds stop conditions (`--until`, `--done-when`, `--max-resumes`), Codex support, and a log you can read in the morning.
- **Codex CLI**: as of December 2026, [#21073](https://github.com/openai/codex/issues/21073) is still open and Codex has no built-in auto-resume.

Related projects, Claude Code only: [henryaj/autoclaude](https://github.com/henryaj/autoclaude) types "continue" into tmux panes, [dujunyi416/claude-nightshift](https://github.com/dujunyi416/claude-nightshift) queues prompts overnight, and [inulute/cux](https://github.com/inulute/cux) switches between accounts.

## Limits

- **Not yet run against a live usage limit.** A real limit can't be triggered on demand. The tests use a fake agent that prints the documented and publicly reported formats above. If either CLI changes its wording, the run is treated as an error and the shift stops. That fails safe, but it fails. Please open an issue with the exact text.
- **What Claude Code puts on a usage-limit `result` in `-p` mode isn't documented** (for example `is_error` or `api_error_status`). graveyard-shift relies on the message text and the documented `rate_limit_event`. One API failure has been seen for real, an unauthenticated run of Claude Code 2.1.333 through graveyard-shift. It confirmed three things: the argv and the stdin prompt are accepted, `--session-id` is honoured, and the error text lands in `result` with `"is_error": true` and `"subtype": "success"`. That run hit an auth error, not a usage limit. It assumes `resetsAt` is in epoch seconds, as `resets_at` is in the [status line docs](https://code.claude.com/docs/en/statusline), and also accepts milliseconds.
- **Times with no zone are read in this machine's local zone.** Codex formats the time in local time (`with_timezone(&Local)` in its source). Claude Code's docs show local times, but this isn't stated outright. Zone abbreviations such as `(BST)` or `(EST)` are ambiguous, so they are read as local time too. `UTC+9`-style offsets are understood. Half-hour offsets such as `GMT+5:30` aren't, so the shift backs off instead of guessing.
- `--until` stops new resumes. It doesn't kill a run that is already going.
- The machine has to stay awake. On macOS, wrap the command in `caffeinate -i`; on Linux, use `systemd-inhibit`. Run it in `tmux`/`screen`, as a service (`systemd-run --user`, launchd), or with `nohup ... --ignore-hup`. A closed terminal without one of those ends the shift (exit 129). It still stops the agent's process group and writes the log.
- The process-group handling (stopping the agent and everything it started) is tested on Linux. macOS runs the same code in CI, but only CI has exercised it there.
- Each resume starts a new agent process and sends a short prompt, so a little usage goes on picking the task back up.
- Only Claude Code and Codex CLI are supported. Gemini CLI, opencode and Cursor are not yet.
- Tested on Linux and macOS. Windows is untested (spawning `claude.cmd` shims and quoting are likely to need work).
- Claude Code caps piped stdin at 10MB, so prompts larger than that are refused up front.
- A second shift in the same folder only gets a warning, not a refusal. Two agents editing one tree will trip over each other.
- `--resume-prompt` and the done-when follow-up prompt are fixed text. The agent decides what "carry on" means from its own session history.

## Development

```sh
npm test         # unit, end-to-end and adversarial review tests; no network, no real agent
bash scripts/demo.sh
```

The tests set `GRAVEYARD_SHIFT_FAKE_NOW` to run on a fake clock, and set `--bin test/fixtures/fake-agent.js` to stand in for `claude` and `codex`. `test/review/` holds tests from an independent review: they cover hostile agent output, signals, odd paths and time zones.

## Licence

MIT. See [LICENSE](LICENSE).
