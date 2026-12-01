// How to start, resume and read each agent CLI in headless mode.
//
// Claude Code (https://code.claude.com/docs/en/headless, https://code.claude.com/docs/en/cli-reference):
//   claude -p --output-format stream-json --verbose   (prompt on stdin)
//     stream-json needs --verbose with -p ("Error: When using --print,
//     --output-format=stream-json requires --verbose", checked on 2.1.333).
//     The prompt goes on stdin so a prompt starting with "-" can't be read as
//     a flag and long prompts don't hit the argv size limit. Claude Code takes
//     stdin as the prompt when none is given ("Error: Input must be provided
//     either through stdin or as a prompt argument when using --print",
//     checked on 2.1.333). Piped stdin is capped at 10MB (headless docs).
//   --session-id <uuid> picks the session id up front; --resume <id> continues it.
//   --continue is no good here: the CLI reference says it "Skips sessions created
//   with `claude -p`".
//   Events: system/init carries session_id; the final {"type":"result"} carries
//   is_error, result text and api_error_status; rate_limit_event carries
//   rate_limit_info.status and resetsAt
//   (https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage,
//    https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent).
//
// Codex CLI (https://learn.chatgpt.com/docs/non-interactive-mode, formerly
// https://developers.openai.com/codex/noninteractive):
//   codex exec --json -                    (prompt on stdin: "cat prompt.txt | codex exec -")
//   codex exec --json resume <SESSION_ID> -  ("If `-` is used, read from stdin",
//                                            codex-rs/exec/src/cli.rs ResumeArgs)
//   --json is a global flag (codex-rs/exec/src/cli.rs) so it is valid before `resume`.
//   The docs say to pass options such as -C or --sandbox before `resume`.
//   Events (codex-rs/exec/src/exec_events.rs): thread.started {thread_id},
//   turn.started, turn.completed, turn.failed {error:{message}}, item.*, error {message}.
//   codex exec exits 1 when an error was seen (codex-rs/exec/src/lib.rs).
//
// We never add permission or sandbox flags. Whatever the user puts after the
// prompt is passed through untouched; everything else comes from the agent's
// own settings files.
//
// Limit detection only looks at text the CLI itself produced (the result
// message, error events, stderr, non-JSON lines), never at what the model
// wrote: an agent working on rate-limit copy must not be mistaken for a limit.

import { randomUUID } from 'node:crypto';
import { LEGACY_LIMIT_RESULT } from './limits.js';

const CLAUDE_OWNED = new Set([
  '-p', '--print', '--output-format', '--resume', '-r', '--continue', '-c', '--session-id',
  '--no-session-persistence', '--input-format',
]);
const CODEX_OWNED = new Set(['--json', '--experimental-json']);

/** Cut to n characters (code points, so emoji aren't split), on one line. */
export function cut(s, n) {
  const chars = Array.from(String(s ?? ''));
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : chars.join('');
}

function short(s, n = 160) {
  return cut(String(s ?? '').replace(/\s+/g, ' ').trim(), n);
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : null);

function toolSummary(block) {
  const input = isObj(block.input) ? block.input : {};
  const detail = [input.command, input.file_path, input.path, input.pattern, input.url, input.description].find((v) => typeof v === 'string') || '';
  return `· ${str(block.name) || 'tool'}${detail ? ` ${short(detail, 100)}` : ''}`;
}

function parseJson(line) {
  try {
    return JSON.parse(line.replace(/^﻿/, ''));
  } catch {
    return undefined;
  }
}

export const claude = {
  name: 'claude',
  defaultBin: 'claude',
  promptOnStdin: true,
  maxPromptBytes: 10 * 1024 * 1024,

  checkUserArgs(userArgs) {
    for (const a of userArgs) {
      const flag = a.split('=')[0];
      if (CLAUDE_OWNED.has(flag)) {
        return `graveyard-shift sets ${flag} itself (or it would stop resume working); remove it from the arguments after the prompt.`;
      }
    }
    return null;
  },

  newSessionId() {
    return randomUUID();
  },

  /** Returns argv. The prompt itself goes on stdin. */
  buildArgs({ sessionId, resume, userArgs = [] }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (resume) args.push('--resume', sessionId);
    else if (sessionId) args.push('--session-id', sessionId);
    return [...args, ...userArgs];
  },

  createParser() {
    const state = {
      sessionId: null,
      result: null,
      rateLimitRejected: null,
      cliTexts: [], // non-JSON lines from the CLI; never model output
    };
    return {
      state,
      onLine(line) {
        const ev = parseJson(line);
        if (ev === undefined) {
          if (line.trim()) state.cliTexts.push(line);
          return line;
        }
        if (!isObj(ev)) return null;
        if (str(ev.session_id)) state.sessionId = ev.session_id;
        switch (ev.type) {
          case 'system':
            if (ev.subtype === 'init') return `[claude] session ${ev.session_id}${str(ev.model) ? ` (${ev.model})` : ''}`;
            if (ev.subtype === 'api_retry') {
              return `[claude] API retry ${ev.attempt}/${ev.max_retries} (${ev.error}${ev.error_status ? ` ${ev.error_status}` : ''})`;
            }
            return null;
          case 'assistant': {
            if (ev.parent_tool_use_id) return null;
            const content = isObj(ev.message) && Array.isArray(ev.message.content) ? ev.message.content : [];
            const out = [];
            for (const block of content) {
              if (!isObj(block)) continue;
              if (block.type === 'text' && str(block.text)?.trim()) out.push(block.text.trim());
              else if (block.type === 'tool_use') out.push(toolSummary(block));
            }
            return out.length ? out.join('\n') : null;
          }
          case 'rate_limit_event': {
            const info = isObj(ev.rate_limit_info) ? ev.rate_limit_info : {};
            if (info.status === 'rejected') state.rateLimitRejected = info;
            return null;
          }
          case 'result': {
            state.result = ev;
            const text = str(ev.result);
            return `[claude] result: ${ev.is_error ? 'error' : ev.subtype}${typeof ev.num_turns === 'number' ? `, ${ev.num_turns} turns` : ''}${
              ev.is_error && text ? ` — ${short(text)}` : ''
            }`;
          }
          default:
            return null;
        }
      },
      // Facts the shift loop needs once the process has exited.
      summary({ exitCode }) {
        const r = state.result;
        const failed = exitCode !== 0 || !r || r.is_error === true || (r.subtype && r.subtype !== 'success');
        const resultText = str(r?.result);
        const errors = Array.isArray(r?.errors) ? r.errors.filter((e) => typeof e === 'string') : [];
        // A non-error success result is the model's own summary, whatever the
        // exit code. Only an error result is CLI text (plus the legacy form).
        const resultIsCliText =
          resultText && (r.is_error === true || (r.subtype && r.subtype !== 'success') || LEGACY_LIMIT_RESULT.test(resultText));
        return {
          sessionId: state.sessionId,
          failed,
          // Where a real limit message can appear, most trusted first.
          limitTexts: [...(resultIsCliText ? [resultText] : []), ...errors, ...state.cliTexts],
          // What a successful run said; only the bare legacy limit form counts here.
          successText: !failed ? resultText : null,
          rateLimit: state.rateLimitRejected ? { resetsAt: state.rateLimitRejected.resetsAt ?? null } : null,
          apiErrorStatus: typeof r?.api_error_status === 'number' ? r.api_error_status : null,
          message: resultText || (errors.length ? errors.join('; ') : null),
        };
      },
    };
  },
};

export const codex = {
  name: 'codex',
  defaultBin: 'codex',
  promptOnStdin: true,
  maxPromptBytes: null,

  checkUserArgs(userArgs) {
    for (let i = 0; i < userArgs.length; i++) {
      const a = userArgs[i];
      if (CODEX_OWNED.has(a.split('=')[0])) {
        return `graveyard-shift sets ${a} itself; remove it from the arguments after the prompt.`;
      }
      // A bare "resume" would turn our command into a different subcommand.
      // As the value of an option (e.g. -m resume) it is fine.
      const prev = userArgs[i - 1];
      if (a === 'resume' && (i === 0 || !prev.startsWith('-') || prev.includes('='))) {
        return 'graveyard-shift runs `codex exec resume` itself; remove "resume" from the arguments after the prompt.';
      }
    }
    return null;
  },

  newSessionId() {
    return null; // Codex assigns the thread id; we read it from thread.started.
  },

  /** Returns argv; "-" tells codex to read the prompt from stdin. */
  buildArgs({ sessionId, resume, userArgs = [] }) {
    if (resume) {
      // Never `--last`: that resumes whatever Codex session is newest, which
      // may be a different task. The shift stops instead (no_session).
      if (!sessionId) throw new Error('codex resume needs a thread id');
      return ['exec', '--json', ...userArgs, 'resume', sessionId, '-'];
    }
    return ['exec', '--json', ...userArgs, '-'];
  },

  createParser() {
    const state = { sessionId: null, failed: false, completed: false, errors: [], cliTexts: [] };
    return {
      state,
      onLine(line) {
        const ev = parseJson(line);
        if (ev === undefined) {
          if (line.trim()) state.cliTexts.push(line);
          return line;
        }
        if (!isObj(ev)) return null;
        switch (ev.type) {
          case 'thread.started':
            if (str(ev.thread_id)) state.sessionId = ev.thread_id;
            return `[codex] thread ${ev.thread_id}`;
          case 'turn.completed':
            state.completed = true;
            return '[codex] turn completed';
          case 'turn.failed': {
            state.failed = true;
            const msg = (isObj(ev.error) && str(ev.error.message)) || 'turn failed';
            state.errors.push(msg);
            return `[codex] turn failed — ${short(msg)}`;
          }
          case 'error': {
            const msg = str(ev.message) || 'error';
            state.errors.push(msg);
            return `[codex] error — ${short(msg)}`;
          }
          case 'item.completed': {
            const item = isObj(ev.item) ? ev.item : {};
            if (item.type === 'agent_message' && str(item.text)) return item.text.trim();
            if (item.type === 'command_execution') {
              return `· $ ${short(item.command, 120)}${typeof item.exit_code === 'number' ? ` (exit ${item.exit_code})` : ''}`;
            }
            if (item.type === 'file_change') {
              const changes = Array.isArray(item.changes) ? item.changes : [];
              const files = changes.map((c) => (isObj(c) && str(c.path)) || '?').join(', ');
              return `· edited ${short(files, 120)}`;
            }
            if (item.type === 'error' && str(item.message)) {
              state.errors.push(item.message);
              return `[codex] ${short(item.message)}`;
            }
            return null;
          }
          default:
            return null;
        }
      },
      summary({ exitCode }) {
        const failed = exitCode !== 0 || state.failed || !state.completed;
        // Most recent error first: turn.failed carries the final word.
        const errors = [...state.errors].reverse();
        return {
          sessionId: state.sessionId,
          failed,
          limitTexts: [...errors, ...state.cliTexts],
          successText: null,
          rateLimit: null,
          apiErrorStatus: null,
          message: errors[0] || null,
        };
      },
    };
  },
};

export const AGENTS = { claude, codex };
