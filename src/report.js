// `graveyard-shift report`: the morning summary, built from log.jsonl.

import { readLog } from './log.js';
import { formatDuration, localTimeZone, wallClock } from './time.js';
import { reasonText } from './shift.js';
import { cut } from './agents.js';

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function stamp(iso, tz) {
  if (!iso) return '?';
  const p = wallClock(Date.parse(iso), tz);
  return `${DOW[p.weekday]} ${p.day} ${MON[p.month]} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function hhmm(iso, tz) {
  if (!iso) return '?';
  const p = wallClock(Date.parse(iso), tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** Group log events into shifts, oldest first. */
export function shiftsFromEvents(events) {
  const byId = new Map();
  for (const ev of events) {
    if (!ev.shift) continue;
    if (!byId.has(ev.shift)) byId.set(ev.shift, { id: ev.shift, events: [] });
    byId.get(ev.shift).events.push(ev);
  }
  return [...byId.values()].map(summarise);
}

export function summarise(shift) {
  const evs = shift.events;
  const start = evs.find((e) => e.type === 'shift_start') || {};
  const endEv = evs.find((e) => e.type === 'shift_end') || null;
  const attempts = [];
  for (const e of evs) {
    if (e.type === 'attempt_start') attempts.push({ n: e.attempt, resume: e.resume, startedAt: e.ts });
    const a = attempts.find((x) => x.n === e.attempt);
    if (!a) continue;
    if (e.type === 'attempt_end') Object.assign(a, { endedAt: e.ts, outcome: e.outcome, exitCode: e.exitCode, message: e.message });
    if (e.type === 'limit') Object.assign(a, { resetAt: e.resetAt, limitText: e.text });
  }
  const waits = evs.filter((e) => e.type === 'wait');
  const checks = evs.filter((e) => e.type === 'check');
  return {
    id: shift.id,
    agent: start.agent,
    prompt: start.prompt,
    cwd: start.cwd,
    startedAt: start.ts,
    endedAt: endEv?.ts || null,
    reason: endEv?.reason || null,
    exitCode: endEv?.exitCode ?? null,
    sessionId: endEv?.sessionId || [...evs].reverse().find((e) => e.sessionId)?.sessionId || null,
    runs: attempts.length,
    resumes: attempts.filter((a) => a.resume).length,
    limits: attempts.filter((a) => a.outcome === 'limit').length,
    waits: waits.length,
    // Actual time waited (shift_end), else the planned waits for a shift still running.
    waitedMs: endEv?.waitedMs ?? waits.reduce((s, w) => s + (w.ms || 0), 0),
    checks: checks.map((c) => ({ at: c.ts, passed: c.passed, exitCode: c.exitCode })),
    doneWhen: start.doneWhen || null,
    attempts,
  };
}

export function formatShift(s, tz = localTimeZone()) {
  const lines = [];
  const running = !s.endedAt;
  const dur = s.endedAt && s.startedAt ? formatDuration(Date.parse(s.endedAt) - Date.parse(s.startedAt)) : null;
  lines.push(`graveyard-shift report: ${s.agent || '?'} shift started ${stamp(s.startedAt, tz)}`);
  if (s.prompt) lines.push(`  task      ${cut(s.prompt.replace(/\s+/g, ' '), 90)}`);
  lines.push(`  ended     ${running ? 'still running (or killed without a goodbye)' : `${stamp(s.endedAt, tz)}  (${dur})`}`);
  if (!running) lines.push(`  outcome   ${reasonText(s.reason)}${s.exitCode != null ? `  [exit ${s.exitCode}]` : ''}`);
  lines.push(`  runs      ${s.runs} (${s.runs ? 1 : 0} start + ${s.resumes} resume${s.resumes === 1 ? '' : 's'})`);
  lines.push(`  limits    ${s.limits} hit`);
  lines.push(`  waited    ${formatDuration(s.waitedMs)} over ${s.waits} wait${s.waits === 1 ? '' : 's'}`);
  if (s.doneWhen) {
    const last = s.checks[s.checks.length - 1];
    lines.push(`  check     ${s.doneWhen}  →  ${last ? (last.passed ? 'passed' : `failing (exit ${last.exitCode})`) : 'not run'}`);
  }
  if (s.sessionId) lines.push(`  session   ${s.sessionId}`);
  if (s.attempts.length) {
    lines.push('');
    for (const a of s.attempts) {
      let line = `  #${a.n}  ${hhmm(a.startedAt, tz)} → ${a.endedAt ? hhmm(a.endedAt, tz) : '…'}  ${a.outcome || 'running'}`;
      if (a.outcome === 'limit') line += a.resetAt ? `  (reset ${hhmm(a.resetAt, tz)})` : '  (no reset time)';
      if (a.outcome === 'error' && a.message) line += `  ${cut(String(a.message).replace(/\s+/g, ' '), 80)}`;
      lines.push(line);
    }
  }
  return lines.join('\n');
}

export function report(baseDir, { all = false, json = false, tz } = {}) {
  const shifts = shiftsFromEvents(readLog(baseDir));
  if (!shifts.length) return { text: 'No shifts logged here yet (looked for .graveyard-shift/log.jsonl).', shifts: [] };
  const chosen = all ? shifts : [shifts[shifts.length - 1]];
  if (json) return { text: JSON.stringify(all ? chosen : chosen[0], null, 2), shifts: chosen };
  return { text: chosen.map((s) => formatShift(s, tz)).join('\n\n'), shifts: chosen };
}
