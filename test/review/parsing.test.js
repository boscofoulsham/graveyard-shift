// Review: reset-time parsing across midnight, DST, odd zones and clock skew,
// plus how a finished run is classified when limit-like text shows up in the
// wrong place. In-process, no child processes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResetTime, classifyLimitText } from '../../src/limits.js';
import { classifyAttempt, planWait, DEFAULTS } from '../../src/shift.js';
import { claude, codex } from '../../src/agents.js';
import { resolveUntil } from '../../src/time.js';

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const at = Date.parse;

function reset(text, now, tz) {
  return iso(parseResetTime(text, at(now), tz));
}

// ---- across midnight, in zones with odd offsets

test('midnight: 12:05am read at 23:55 in Asia/Kolkata (+5:30) is 10 minutes away', () => {
  assert.equal(reset("You've hit your session limit · resets 12:05am", '2026-12-01T18:25:00Z', 'Asia/Kolkata'), '2026-12-01T18:35:00.000Z');
});

test('midnight: "resets 12am" read at 23:55 local is 5 minutes away, not 24h', () => {
  assert.equal(reset("You've hit your session limit · resets 12am", '2026-12-01T18:25:00Z', 'Asia/Kolkata'), '2026-12-01T18:30:00.000Z');
});

test('local date ahead of UTC: Pacific/Kiritimati (+14)', () => {
  // now = Wed 2 Dec 13:00 local; next 3am local is Thu 3 Dec 03:00 = 2 Dec 13:00Z
  assert.equal(reset('Usage limit reached · limit resets 3am', '2026-12-01T23:00:00Z', 'Pacific/Kiritimati'), '2026-12-02T13:00:00.000Z');
});

test('half-hour DST zone: Australia/Lord_Howe (+11 in December)', () => {
  assert.equal(reset("You've hit your limit · resets 1:30am", '2026-12-01T12:00:00Z', 'Australia/Lord_Howe'), '2026-12-01T14:30:00.000Z');
});

test('45-minute zone: Pacific/Chatham (+13:45 in December), across midnight', () => {
  assert.equal(reset("You've hit your limit · resets 12:15am", '2026-12-01T10:00:00Z', 'Pacific/Chatham'), '2026-12-01T10:30:00.000Z');
});

test('weekday across midnight: Sunday 23:59, "resets Mon 12:00am" is one minute away', () => {
  assert.equal(reset("You've hit your weekly limit · resets Mon 12:00am", '2026-12-06T23:59:00Z', 'UTC'), '2026-12-07T00:00:00.000Z');
});

test('weekday that is today but earlier means next week', () => {
  assert.equal(reset("You've hit your weekly limit · resets Tue 9am", '2026-12-01T10:00:00Z', 'UTC'), '2026-12-08T09:00:00.000Z');
});

test('year rollover: "reset at Jan 1, 2am" on New Year\'s Eve', () => {
  assert.equal(reset('Claude usage limit reached. Your limit will reset at Jan 1, 2am.', '2026-12-31T23:30:00Z', 'UTC'), '2027-01-01T02:00:00.000Z');
});

test('codex other-day form across the year boundary at 12:05 AM', () => {
  assert.equal(reset('You’ve hit your usage limit. Try again at Jan 1st, 2027 12:05 AM.', '2026-12-31T20:00:00Z', 'UTC'), '2027-01-01T00:05:00.000Z');
});

// ---- DST transitions

test('DST spring-forward gap: 2:30am New York on 8 Mar 2026 lands within the hour either side', () => {
  const r = reset("You've hit your limit · resets 2:30am (America/New_York)", '2026-03-08T05:00:00Z', 'UTC');
  assert.ok(['2026-03-08T06:30:00.000Z', '2026-03-08T07:30:00.000Z'].includes(r), r);
});

test('DST fall-back overlap: 1:30am New York on 1 Nov 2026 is one of the two 1:30s', () => {
  const r = reset("You've hit your limit · resets 1:30am (America/New_York)", '2026-11-01T03:00:00Z', 'UTC');
  assert.ok(['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'].includes(r), r);
});

test('DST in the machine zone: London spring-forward night, "resets 3am" is 03:00 BST', () => {
  assert.equal(reset("You've hit your session limit · resets 3am", '2026-03-29T00:30:00Z', 'Europe/London'), '2026-03-29T02:00:00.000Z');
});

test('DST in the machine zone: London fall-back night, "resets 4am" is 04:00 GMT', () => {
  assert.equal(reset("You've hit your session limit · resets 4am", '2026-10-24T23:00:00Z', 'Europe/London'), '2026-10-25T04:00:00.000Z');
});

test('--until across a DST change still lands on the wall-clock time', () => {
  // Start 22:00 GMT on Sat 28 Mar 2026; 07:30 next morning is BST.
  assert.equal(iso(resolveUntil('07:30', at('2026-03-28T22:00:00Z'), 'Europe/London')), '2026-03-29T06:30:00.000Z');
});

// ---- zone strings that are not IANA names

test('offset-style zone "(UTC+9)" is not silently read as plain UTC', () => {
  const r = reset("You've hit your limit · resets 5pm (UTC+9)", '2026-12-01T01:00:00Z', 'Europe/Paris');
  // Correct is 08:00Z. Not knowing (null -> backoff) is acceptable. 17:00Z (9h late) is not.
  assert.ok(r === '2026-12-01T08:00:00.000Z' || r === null, `got ${r}`);
});

test('"(BST)" is read as British Summer Time, not Bangladesh', () => {
  // ICU treats "BST" as a link to Asia/Dhaka (+6).
  const r = reset("You've hit your limit · resets 5pm (BST)", '2026-07-01T08:00:00Z', 'UTC');
  assert.notEqual(r, '2026-07-01T11:00:00.000Z');
});

test('"tomorrow" is not dropped', () => {
  const r = reset('Usage limit reached · limit resets tomorrow at 11am', '2026-12-01T10:00:00Z', 'UTC');
  assert.ok(r === '2026-12-02T11:00:00.000Z' || r === null, `got ${r}`);
});

// ---- clock skew

test('clock skew: machine clock ahead of the server (reset already "passed") backs off >= 5m, never hot-loops', () => {
  const now = at('2026-12-01T03:00:30Z');
  const p = planWait({ resetAt: at('2026-12-01T03:00:00Z'), now, consecutiveUnknown: 0, opts: DEFAULTS });
  assert.equal(p.source, 'stale-reset');
  assert.ok(p.wakeAt - now >= 5 * 60_000);
  const p2 = planWait({ resetAt: at('2026-12-01T03:00:00Z'), now, consecutiveUnknown: 5, opts: DEFAULTS });
  assert.ok(p2.wakeAt - now <= DEFAULTS.maxBackoffMs);
});

test('clock skew: resetsAt in seconds, milliseconds or numeric string all agree', () => {
  const now = at('2026-12-01T01:00:00Z');
  const s = at('2026-12-01T03:00:00Z') / 1000;
  for (const resetsAt of [s, s * 1000, String(s)]) {
    const p = claude.createParser();
    p.onLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } }));
    p.onLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 429' }));
    const out = classifyAttempt(p.summary({ exitCode: 1 }), { exitCode: 1, stderr: '' }, now, 'UTC');
    assert.equal(out.kind, 'limit');
    assert.equal(iso(out.resetAt), '2026-12-01T03:00:00.000Z', `resetsAt=${JSON.stringify(resetsAt)}`);
  }
});

test('clock skew: garbage resetsAt falls back to the text, not NaN', () => {
  const p = claude.createParser();
  p.onLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 'soon' } }));
  p.onLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 3am (UTC)" }));
  const out = classifyAttempt(p.summary({ exitCode: 1 }), { exitCode: 1, stderr: '' }, at('2026-12-01T01:00:00Z'), 'UTC');
  assert.equal(iso(out.resetAt), '2026-12-01T03:00:00.000Z');
});

// ---- limit-like text in the wrong place

function claudeRun(lines, exitCode) {
  const p = claude.createParser();
  for (const l of lines) p.onLine(JSON.stringify(l));
  return classifyAttempt(p.summary({ exitCode }), { exitCode, stderr: '' }, at('2026-12-01T23:10:00Z'), 'UTC');
}
const said = (t) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] }, parent_tool_use_id: null });
const res = (isError, t) => ({ type: 'result', subtype: 'success', is_error: isError, result: t });

test('misclassify: assistant quoting a limit string, then an auth error, is an error (not a limit wait)', () => {
  const out = claudeRun([said('Updated the copy to: "You\'ve hit your session limit · resets 11pm".'), res(true, 'Invalid API key · Please run /login')], 1);
  assert.equal(out.kind, 'error');
});

test('misclassify: the real result message wins over limit text the assistant wrote earlier', () => {
  const out = claudeRun([said('Changed the banner to "Usage limit reached · resets 11pm".'), res(true, "You've hit your session limit · resets 3am (UTC)")], 1);
  assert.equal(out.kind, 'limit');
  assert.equal(iso(out.resetAt), '2026-12-02T03:00:00.000Z');
});

test('misclassify: a successful run whose summary mentions a limit message is a success', () => {
  const out = claudeRun([res(false, 'Fixed. The app now shows "You\'ve hit your usage limit. Try again later." when the quota runs out.')], 0);
  assert.equal(out.kind, 'success');
});

test('still a limit: the old exit-0 "Claude AI usage limit reached|<epoch>" result', () => {
  const out = claudeRun([res(false, 'Claude AI usage limit reached|1796180400')], 0);
  assert.equal(out.kind, 'limit');
  assert.equal(iso(out.resetAt), '2026-12-02T03:00:00.000Z');
});

test('codex: error text is preferred over agent_message text', () => {
  const p = codex.createParser();
  p.onLine(JSON.stringify({ type: 'thread.started', thread_id: 't' }));
  p.onLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Banner: "You’ve hit your usage limit. Try again at 9:00 PM."' } }));
  p.onLine(JSON.stringify({ type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Try again at 6:34 AM.' } }));
  const out = classifyAttempt(p.summary({ exitCode: 1 }), { exitCode: 1, stderr: '' }, at('2026-12-01T01:00:00Z'), 'UTC');
  assert.equal(iso(out.resetAt), '2026-12-01T06:34:00.000Z');
});

test('context-window and server-overload messages are never limits', () => {
  for (const t of ['Context limit reached · /compact or /clear to continue', 'API Error: Repeated 529 Overloaded errors', 'API Error: 429 {"type":"rate_limit_error"}']) {
    assert.equal(classifyLimitText(t, Date.now(), 'UTC').limit, false, t);
  }
});
