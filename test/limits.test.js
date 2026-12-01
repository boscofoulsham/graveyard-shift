// Time parsing for the real limit messages. Each case cites where the format
// was seen. All times are checked as absolute instants.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLimitText, parseResetTime } from '../src/limits.js';

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const at = (s) => Date.parse(s);

function expectLimit(text, now, tz, expected) {
  const r = classifyLimitText(text, at(now), tz);
  assert.equal(r.limit, true, `should be a limit: ${text}`);
  assert.equal(iso(r.resetAt), expected, `reset time for: ${text}`);
}

function expectNotLimit(text) {
  const r = classifyLimitText(text, at('2026-12-01T10:00:00Z'), 'UTC');
  assert.equal(r.limit, false, `should not be a limit: ${text}`);
}

// --- Claude Code, current docs: https://code.claude.com/docs/en/errors#youve-hit-your-session-limit

test('docs: session limit, time only, local zone', () => {
  expectLimit("You've hit your session limit · resets 3:45pm", '2026-12-01T10:00:00Z', 'Europe/London', '2026-12-01T15:45:00.000Z');
});

test('docs: session limit time already passed today means tomorrow', () => {
  expectLimit("You've hit your session limit · resets 3:45pm", '2026-12-01T18:00:00Z', 'UTC', '2026-12-02T15:45:00.000Z');
});

test('docs: weekly limit with weekday', () => {
  // 2026-12-01 is a Tuesday; next Monday is 2026-12-07.
  expectLimit("You've hit your weekly limit · resets Mon 12:00am", '2026-12-01T10:00:00Z', 'UTC', '2026-12-07T00:00:00.000Z');
});

test('docs: Opus and Sonnet limits', () => {
  expectLimit("You've hit your Opus limit · resets 3:45pm", '2026-12-01T10:00:00Z', 'UTC', '2026-12-01T15:45:00.000Z');
  expectLimit("You've hit your Sonnet limit · resets 3:45pm", '2026-12-01T10:00:00Z', 'UTC', '2026-12-01T15:45:00.000Z');
});

test('docs: spend-limit message that names a plan window reset', () => {
  expectLimit(
    "You've hit your org's monthly spend limit · visit https://claude.ai/admin-settings/usage to raise it · your session limit resets 3:45pm",
    '2026-12-01T10:00:00Z',
    'UTC',
    '2026-12-01T15:45:00.000Z',
  );
});

test('docs: gateway spend limit with a date resets 00:00 UTC', () => {
  expectLimit('spend limit reached · resets Dec 1', '2026-11-30T12:00:00Z', 'America/New_York', '2026-12-01T00:00:00.000Z');
});

test('docs: older gateway format with ISO date', () => {
  expectLimit('spend limit reached (daily; resets 2026-08-09 00:00 UTC)', '2026-08-08T12:00:00Z', 'Asia/Tokyo', '2026-08-09T00:00:00.000Z');
});

test('docs: interactive wait banner', () => {
  expectLimit('Usage limit reached · limit resets 3:45pm', '2026-12-01T10:00:00Z', 'UTC', '2026-12-01T15:45:00.000Z');
});

// --- Claude Code, public issues

test('anthropics/claude-code#3138: pipe + epoch seconds', () => {
  expectLimit('Claude AI usage limit reached|1751911200', '2025-07-07T15:00:00Z', 'UTC', '2025-07-07T18:00:00.000Z');
});

test('anthropics/claude-code#6119: epoch in the title, zone in the message', () => {
  expectLimit('Claude AI usage limit reached|1755615600', '2025-08-19T12:00:00Z', 'UTC', '2025-08-19T15:00:00.000Z');
  // 5pm Warsaw in August is UTC+2.
  expectLimit(
    'Claude usage limit reached. Your limit will reset at 5pm (Europe/Warsaw).',
    '2025-08-19T12:00:00Z',
    'UTC',
    '2025-08-19T15:00:00.000Z',
  );
});

test('anthropics/claude-code#9236: named zone, and the wrapped two-line form', () => {
  // America/Santiago in October 2025 is UTC-3.
  expectLimit(
    'Claude usage limit reached. Your limit will reset at 3pm (America/Santiago).',
    '2025-10-09T12:00:00Z',
    'UTC',
    '2025-10-09T18:00:00.000Z',
  );
  expectLimit(
    'Claude usage limit reached. Your limit will reset \n     at 3pm (America/Santiago).',
    '2025-10-09T12:00:00Z',
    'UTC',
    '2025-10-09T18:00:00.000Z',
  );
  expectLimit("You've hit your limit · resets 6pm (UTC)", '2025-10-09T12:00:00Z', 'Asia/Tokyo', '2025-10-09T18:00:00.000Z');
  // Asia/Tbilisi is UTC+4.
  expectLimit("You've hit your limit · resets 3pm (Asia/Tbilisi)", '2025-10-09T08:00:00Z', 'UTC', '2025-10-09T11:00:00.000Z');
});

test('anthropics/claude-code#8620: month and day without a year', () => {
  expectLimit('Claude usage limit reached. Your limit will reset at Oct 7, 1am.', '2025-09-30T20:00:00Z', 'UTC', '2025-10-07T01:00:00.000Z');
});

test('anthropics/claude-code#9564: "∙" separator', () => {
  expectLimit('Weekly limit reached ∙ resets 6pm', '2025-10-15T09:00:00Z', 'UTC', '2025-10-15T18:00:00.000Z');
});

test('anthropics/claude-code#22662: reset across midnight UTC in another zone', () => {
  // 7pm Los Angeles on 2 Feb 2026 is 03:00 UTC on 3 Feb.
  expectLimit("You've hit your limit · resets 7pm (America/Los_Angeles)", '2026-02-03T00:00:00Z', 'UTC', '2026-02-03T03:00:00.000Z');
});

test('anthropics/claude-code#84690: non-interactive session limit with zone', () => {
  // 5am Tokyo is 20:00 UTC the day before.
  expectLimit("You've hit your session limit · resets 5am (Asia/Tokyo)", '2026-06-01T12:00:00Z', 'UTC', '2026-06-01T20:00:00.000Z');
});

// --- Codex CLI, from codex-rs/protocol/src/error.rs (UsageLimitReachedError)

test('codex: same-day time "%-I:%M %p", curly apostrophe', () => {
  expectLimit(
    'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:34 AM.',
    '2026-12-01T01:00:00Z',
    'UTC',
    '2026-12-01T06:34:00.000Z',
  );
});

test('codex: other-day form "%b %-d{suffix}, %Y %-I:%M %p"', () => {
  expectLimit('You’ve hit your usage limit. Try again at Dec 3rd, 2026 6:34 AM.', '2026-12-01T01:00:00Z', 'UTC', '2026-12-03T06:34:00.000Z');
  expectLimit('You’ve hit your usage limit. Try again at Jan 11th, 2027 12:05 PM.', '2026-12-30T01:00:00Z', 'UTC', '2027-01-11T12:05:00.000Z');
});

test('codex: straight apostrophe still matches', () => {
  expectLimit("You've hit your usage limit. Try again at 3:51 PM.", '2026-12-01T10:00:00Z', 'UTC', '2026-12-01T15:51:00.000Z');
});

test('codex: model-specific limit', () => {
  expectLimit(
    'You’ve hit your usage limit for gpt-5.5-codex. Switch to another model now, or try again at 9:00 PM.',
    '2026-12-01T10:00:00Z',
    'UTC',
    '2026-12-01T21:00:00.000Z',
  );
});

test('codex: "Try again later" is a limit with no reset time', () => {
  expectLimit('You’ve hit your usage limit. Try again later.', '2026-12-01T10:00:00Z', 'UTC', null);
});

test('openai/codex#21073: relative "in 4 days 20 hours"', () => {
  expectLimit('You’ve hit your usage limit. Try again in 4 days 20 hours.', '2026-12-01T10:00:00Z', 'UTC', '2026-12-06T06:00:00.000Z');
});

// --- Not usage limits (must stop, not wait)

test('context window is not a usage limit', () => {
  expectNotLimit('Context limit reached · /compact or /clear to continue');
});

test('out-of-money messages with no reset time are not waited on', () => {
  expectNotLimit('Credit balance is too low');
  expectNotLimit('spend limit reached');
  expectNotLimit("You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage?from=cc_cli_limit_message");
  expectNotLimit('Your workspace is out of credits. Add credits to continue.');
  expectNotLimit('You hit your spend cap set in your workspace. Increase your spend cap to continue.');
});

test('ordinary errors are not limits', () => {
  expectNotLimit('Invalid API key · Please run /login');
  expectNotLimit('unexpected status 401 Unauthorized');
  expectNotLimit('API Error: Server is temporarily limiting requests (not your usage limit)');
});

test('a limit phrase on one line does not borrow a time from another line', () => {
  const r = classifyLimitText(['build finished at 4:10pm', 'You’ve hit your usage limit. Try again later.'], at('2026-12-01T10:00:00Z'), 'UTC');
  assert.equal(r.limit, true);
  assert.equal(r.resetAt, null);
});

test('DST: 1:30am on the day London clocks go back resolves to the first 1:30', () => {
  // 2026-10-25: BST ends at 02:00 BST -> 01:00 GMT.
  const ms = parseResetTime('resets 1:30am (Europe/London)', at('2026-10-24T22:00:00Z'), 'UTC');
  assert.ok(['2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z'].includes(iso(ms)), iso(ms));
});

// --- 12am / 12pm: the easiest thing to get wrong in a 12-hour clock

test('12am is midnight and 12pm is noon (Claude form)', () => {
  expectLimit("You've hit your session limit · resets 12am", '2026-12-01T22:00:00Z', 'UTC', '2026-12-02T00:00:00.000Z');
  expectLimit("You've hit your session limit · resets 12pm", '2026-12-01T09:00:00Z', 'UTC', '2026-12-01T12:00:00.000Z');
  expectLimit("You've hit your session limit · resets 12:30am", '2026-12-01T22:00:00Z', 'UTC', '2026-12-02T00:30:00.000Z');
  expectLimit("You've hit your session limit · resets 12:45pm", '2026-12-01T09:00:00Z', 'UTC', '2026-12-01T12:45:00.000Z');
});

test('12 AM / 12 PM in the Codex forms', () => {
  expectLimit('You’ve hit your usage limit. Try again at 12:10 AM.', '2026-12-01T23:00:00Z', 'UTC', '2026-12-02T00:10:00.000Z');
  expectLimit('You’ve hit your usage limit. Try again at 12:10 PM.', '2026-12-01T09:00:00Z', 'UTC', '2026-12-01T12:10:00.000Z');
  expectLimit('You’ve hit your usage limit. Try again at Dec 2nd, 2026 12:00 AM.', '2026-12-01T09:00:00Z', 'UTC', '2026-12-02T00:00:00.000Z');
});

// --- zone strings that are not Area/City names

test('offset zones are read as offsets; unknown abbreviations fall back to local time', () => {
  expectLimit("You've hit your limit · resets 5pm (UTC+9)", '2026-12-01T01:00:00Z', 'Europe/Paris', '2026-12-01T08:00:00.000Z');
  // BST would be Asia/Dhaka to ICU; we use the machine zone instead.
  expectLimit("You've hit your limit · resets 5pm (BST)", '2026-07-01T08:00:00Z', 'Europe/London', '2026-07-01T16:00:00.000Z');
  // Half-hour offsets: no reset time rather than a wrong one.
  expectLimit("You've hit your limit · resets 5pm (GMT+5:30)", '2026-12-01T01:00:00Z', 'UTC', null);
});

test('"tomorrow at 11am" is tomorrow', () => {
  expectLimit('Usage limit reached · limit resets tomorrow at 11am', '2026-12-01T10:00:00Z', 'UTC', '2026-12-02T11:00:00.000Z');
});
