// How to start, resume and read each agent CLI in headless mode.
//
// Claude Code (https://code.claude.com/docs/en/headless, https://code.claude.com/docs/en/cli-reference):
//   claude -p "<prompt>" --output-format stream-json --verbose
//     stream-json needs --verbose with -p ("Error: When using --print,
//     --output-format=stream-json requires --verbose", checked on 2.1.333).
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
//   codex exec --json "<prompt>"
//   codex exec --json resume <SESSION_ID> "<prompt>"
//   --json is a global flag (codex-rs/exec/src/cli.rs) so it is valid before `resume`.
//   The docs say to pass options such as -C or --sandbox before `resume`.
//   Events (codex-rs/exec/src/exec_events.rs): thread.started {thread_id},
//   turn.started, turn.completed, turn.failed {error:{message}}, item.*, error {message}.
//   codex exec exits 1 when an error was seen (codex-rs/exec/src/lib.rs).
//
// We never add permission or sandbox flags. Whatever the user puts after the
// prompt is passed through untouched; everything else comes from the agent's
// own settings files.

import { randomUUID } from 'node:crypto';

const CLAUDE_OWNED = new Set(['-p', '--print', '--output-format', '--resume', '-r', '--continue', '-c', '--session-id']);
const CODEX_OWNED = new Set(['--json', '--experimental-json', 'resume']);

function short(s, n = 160) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function toolSummary(block) {
  const input = block.input || {};
  const detail = input.command || input.file_path || input.path || input.pattern || input.url || input.description || '';
  return `· ${block.name}${detail ? ` ${short(detail, 100)}` : ''}`;
}

export const claude = {
  name: 'claude',
  defaultBin: 'claude',

  checkUserArgs(userArgs) {
    for (const a of userArgs) {
      const flag = a.split('=')[0];
      if (CLAUDE_OWNED.has(flag)) {
        return `graveyard-shift sets ${flag} itself; remove it from the arguments after the prompt.`;
      }
    }
    return null;
  },

  newSessionId() {
    return randomUUID();
  },

  buildArgs({ prompt, sessionId, resume, userArgs = [] }) {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (resume) args.push('--resume', sessionId);
    else if (sessionId) args.push('--session-id', sessionId);
    return [...args, ...userArgs];
  },

  createParser() {
    const state = {
      sessionId: null,
      result: null,
      rateLimitRejected: null,
      texts: [],
    };
    return {
      state,
      onLine(line) {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          state.texts.push(line);
          return line;
        }
        if (ev && typeof ev.session_id === 'string' && ev.session_id) state.sessionId = ev.session_id;
        switch (ev?.type) {
          case 'system':
            if (ev.subtype === 'init') return `[claude] session ${ev.session_id}${ev.model ? ` (${ev.model})` : ''}`;
            if (ev.subtype === 'api_retry') {
              return `[claude] API retry ${ev.attempt}/${ev.max_retries} (${ev.error}${ev.error_status ? ` ${ev.error_status}` : ''})`;
            }
            return null;
          case 'assistant': {
            const out = [];
            if (ev.parent_tool_use_id) return null;
            for (const block of ev.message?.content || []) {
              if (block.type === 'text' && block.text?.trim()) {
                out.push(block.text.trim());
                state.texts.push(block.text);
              } else if (block.type === 'tool_use') {
                out.push(toolSummary(block));
              }
            }
            return out.length ? out.join('\n') : null;
          }
          case 'rate_limit_event': {
            const info = ev.rate_limit_info || {};
            if (info.status === 'rejected') state.rateLimitRejected = info;
            return null;
          }
          case 'result':
            state.result = ev;
            if (typeof ev.result === 'string') state.texts.push(ev.result);
            if (Array.isArray(ev.errors)) state.texts.push(...ev.errors.map(String));
            return `[claude] result: ${ev.is_error ? 'error' : ev.subtype}${ev.num_turns != null ? `, ${ev.num_turns} turns` : ''}${
              ev.is_error && ev.result ? ` — ${short(ev.result)}` : ''
            }`;
          default:
            return null;
        }
      },
      // Facts the shift loop needs once the process has exited.
      summary({ exitCode }) {
        const r = state.result;
        const failed = exitCode !== 0 || !r || r.is_error === true || (r.subtype && r.subtype !== 'success');
        return {
          sessionId: state.sessionId,
          failed,
          texts: state.texts,
          // Only trust a rejected rate_limit_event when the run actually failed:
          // a run can see a rejection, fall back, and still finish.
          rateLimit: failed && state.rateLimitRejected ? { resetsAt: state.rateLimitRejected.resetsAt ?? null } : null,
          apiErrorStatus: r?.api_error_status ?? null,
          message: r?.result || (Array.isArray(r?.errors) ? r.errors.join('; ') : null),
        };
      },
    };
  },
};

export const codex = {
  name: 'codex',
  defaultBin: 'codex',

  checkUserArgs(userArgs) {
    for (const a of userArgs) {
      if (CODEX_OWNED.has(a.split('=')[0])) {
        return `graveyard-shift sets ${a} itself; remove it from the arguments after the prompt.`;
      }
    }
    return null;
  },

  newSessionId() {
    return null; // Codex assigns the thread id; we read it from thread.started.
  },

  buildArgs({ prompt, sessionId, resume, userArgs = [] }) {
    if (resume) {
      const target = sessionId ? [sessionId] : ['--last'];
      return ['exec', '--json', ...userArgs, 'resume', ...target, prompt];
    }
    return ['exec', '--json', ...userArgs, prompt];
  },

  createParser() {
    const state = { sessionId: null, failed: false, completed: false, errors: [], texts: [] };
    return {
      state,
      onLine(line) {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          state.texts.push(line);
          return line;
        }
        switch (ev?.type) {
          case 'thread.started':
            state.sessionId = ev.thread_id || state.sessionId;
            return `[codex] thread ${ev.thread_id}`;
          case 'turn.completed':
            state.completed = true;
            return '[codex] turn completed';
          case 'turn.failed': {
            state.failed = true;
            const msg = ev.error?.message || 'turn failed';
            state.errors.push(msg);
            return `[codex] turn failed — ${short(msg)}`;
          }
          case 'error': {
            const msg = ev.message || 'error';
            state.errors.push(msg);
            return `[codex] error — ${short(msg)}`;
          }
          case 'item.completed': {
            const item = ev.item || {};
            if (item.type === 'agent_message' && item.text) {
              state.texts.push(item.text);
              return item.text.trim();
            }
            if (item.type === 'command_execution') {
              return `· $ ${short(item.command, 120)}${item.exit_code != null ? ` (exit ${item.exit_code})` : ''}`;
            }
            if (item.type === 'file_change') {
              const files = (item.changes || []).map((c) => c.path).join(', ');
              return `· edited ${short(files, 120)}`;
            }
            if (item.type === 'error' && item.message) {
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
        return {
          sessionId: state.sessionId,
          failed,
          texts: [...state.errors, ...state.texts],
          rateLimit: null,
          apiErrorStatus: null,
          message: state.errors[state.errors.length - 1] || null,
        };
      },
    };
  },
};

export const AGENTS = { claude, codex };
