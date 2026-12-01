#!/usr/bin/env node
// A stand-in for the `claude` and `codex` CLIs, used by the tests.
//
// It looks at its arguments to decide which CLI it is pretending to be
// (`exec ...` means Codex, anything else means Claude Code) and prints output
// in that CLI's headless JSON format. Shapes follow:
//   Claude Code stream-json: https://code.claude.com/docs/en/headless and
//     https://code.claude.com/docs/en/agent-sdk/typescript (SDKResultMessage,
//     SDKRateLimitEvent). The exact field values Claude Code puts on a
//     usage-limit result are not documented; the message text is from
//     https://code.claude.com/docs/en/errors#youve-hit-your-session-limit.
//   Codex exec --json: https://learn.chatgpt.com/docs/non-interactive-mode and
//     codex-rs/exec/src/exec_events.rs; the limit text is from
//     codex-rs/protocol/src/error.rs.
//
// Environment:
//   FAKE_AGENT_STATE     directory for the call counter and calls.jsonl (required)
//   FAKE_AGENT_SCENARIO  comma list, one step per invocation, e.g. "limit,success".
//                        Steps: success | success+mark | limit | limit-epoch |
//                        limit-event | limit-later | error
//   FAKE_RESET           reset phrase for "limit", e.g. "3am (UTC)" / "3:00 AM"
//   FAKE_RESET_EPOCH     epoch seconds for "limit-epoch" and "limit-event"

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const stateDir = process.env.FAKE_AGENT_STATE;
if (!stateDir) {
  process.stderr.write('FAKE_AGENT_STATE not set\n');
  process.exit(2);
}
mkdirSync(stateDir, { recursive: true });
const counterFile = join(stateDir, 'count');
const n = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
writeFileSync(counterFile, String(n + 1));
appendFileSync(join(stateDir, 'calls.jsonl'), `${JSON.stringify(args)}\n`);
// Both CLIs get the prompt on stdin (claude -p with no prompt argument; codex exec "-").
let stdin = '';
try {
  stdin = readFileSync(0, 'utf8');
} catch {}
appendFileSync(join(stateDir, 'prompts.jsonl'), `${JSON.stringify(stdin)}\n`);

const steps = (process.env.FAKE_AGENT_SCENARIO || 'success').split(',');
const step = steps[Math.min(n, steps.length - 1)];
const reset = process.env.FAKE_RESET || '3am (UTC)';
const resetEpoch = Number(process.env.FAKE_RESET_EPOCH || 0);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (args[0] === 'exec') codex();
else claude();

function claude() {
  if (!args.includes('-p') || !args.includes('stream-json') || !args.includes('--verbose')) {
    process.stderr.write('Error: When using --print, --output-format=stream-json requires --verbose\n');
    process.exit(1);
  }
  if (!stdin.trim()) {
    process.stderr.write('Error: Input must be provided either through stdin or as a prompt argument when using --print\n');
    process.exit(1);
  }
  const idx = (f) => args.indexOf(f);
  const sessionId =
    (idx('--resume') >= 0 && args[idx('--resume') + 1]) || (idx('--session-id') >= 0 && args[idx('--session-id') + 1]) || randomUUID();
  const base = { session_id: sessionId, uuid: randomUUID() };
  out({
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    tools: ['Bash', 'Edit', 'Read'],
    mcp_servers: [],
    model: 'claude-test-model',
    permissionMode: 'default',
    apiKeySource: 'none',
    ...base,
  });
  out({
    type: 'assistant',
    message: {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: `Working on it (call ${n + 1}).` }],
    },
    parent_tool_use_id: null,
    ...base,
  });
  out({
    type: 'assistant',
    message: {
      id: 'msg_02',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } }],
    },
    parent_tool_use_id: null,
    ...base,
  });
  out({
    type: 'user',
    message: { role: 'user', content: [{ tool_use_id: 'toolu_01', type: 'tool_result', content: '1 failing', is_error: true }] },
    parent_tool_use_id: null,
    ...base,
  });
  const result = (isError, text, extra = {}) =>
    out({
      type: 'result',
      subtype: 'success',
      is_error: isError,
      duration_ms: 1234,
      duration_api_ms: 1000,
      num_turns: 3,
      result: text,
      stop_reason: isError ? null : 'end_turn',
      total_cost_usd: 0.01,
      usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: {},
      permission_denials: [],
      ...extra,
      ...base,
    });

  switch (step) {
    case 'success':
    case 'success+mark':
      if (step === 'success+mark') writeFileSync(join(stateDir, 'done.marker'), 'ok');
      result(false, 'Done. The tests pass now.');
      process.exit(0);
      break;
    case 'limit':
      out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' }, ...base });
      result(true, `You've hit your session limit · resets ${reset}`, { api_error_status: 429 });
      process.exit(1);
      break;
    case 'limit-epoch':
      // Older Claude Code printed this as the result (anthropics/claude-code#3138).
      result(true, `Claude AI usage limit reached|${resetEpoch}`);
      process.exit(1);
      break;
    case 'limit-event':
      out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: resetEpoch }, ...base });
      result(true, 'API Error: Request rejected (429)', { api_error_status: 429 });
      process.exit(1);
      break;
    case 'limit-later':
      result(true, "You've hit your session limit", { api_error_status: 429 });
      process.exit(1);
      break;
    case 'error':
    default:
      result(true, 'Invalid API key · Please run /login');
      process.exit(1);
  }
}

function codex() {
  if (!args.includes('--json') || args[args.length - 1] !== '-' || !stdin.trim()) {
    process.stderr.write('expected --json and the prompt on stdin via "-"\n');
    process.exit(2);
  }
  const r = args.indexOf('resume');
  const threadId = r >= 0 ? args[r + 1] : '0199a213-81c0-7800-8aa1-bbab2a035a53';
  out({ type: 'thread.started', thread_id: threadId });
  out({ type: 'turn.started' });
  const cmd = { id: 'item_0', type: 'command_execution', command: "bash -lc 'npm test'", aggregated_output: '', exit_code: null, status: 'in_progress' };
  out({ type: 'item.started', item: cmd });
  out({ type: 'item.completed', item: { ...cmd, aggregated_output: '1 failing', exit_code: 1, status: 'failed' } });
  const fail = (message) => {
    out({ type: 'error', message });
    out({ type: 'turn.failed', error: { message } });
    process.exit(1);
  };
  switch (step) {
    case 'success':
    case 'success+mark':
      if (step === 'success+mark') writeFileSync(join(stateDir, 'done.marker'), 'ok');
      out({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Fixed the failing test.' } });
      out({ type: 'turn.completed', usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 } });
      process.exit(0);
      break;
    case 'limit':
      fail(
        `You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${reset}.`,
      );
      break;
    case 'limit-later':
      fail('You’ve hit your usage limit. Try again later.');
      break;
    case 'error':
    default:
      fail('unexpected status 401 Unauthorized: Missing bearer or basic authentication in header');
  }
}
