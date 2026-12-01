// Time helpers with no dependencies: durations, time-zone math via Intl,
// and turning the reset phrases agents print ("3:45pm", "Mon 12:00am",
// "Oct 7, 1am", "Dec 3rd, 2026 6:34 AM") into absolute instants.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Parse "90s", "15m", "2h", "1h30m", "1d", or a bare number of minutes. Returns ms. */
export function parseDuration(input) {
  if (typeof input === 'number') return input * MINUTE;
  const s = String(input).trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * MINUTE;
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)/g;
  let total = 0;
  let consumed = '';
  let m;
  while ((m = re.exec(s)) !== null) {
    const n = Number(m[1]);
    const u = m[2];
    if (u === 'ms') total += n;
    else if (u.startsWith('s')) total += n * 1000;
    else if (u.startsWith('m')) total += n * MINUTE;
    else if (u.startsWith('h')) total += n * HOUR;
    else total += n * DAY;
    consumed += m[0];
  }
  if (!consumed || consumed.replace(/\s/g, '') !== s.replace(/\s/g, '')) {
    throw new Error(`Can't read duration "${input}". Use forms like 90s, 15m, 2h, 1h30m.`);
  }
  return total;
}

export function formatDuration(ms) {
  if (ms < 0) ms = 0;
  if (ms < MINUTE) return `${Math.round(ms / 1000)}s`;
  const totalMin = Math.round(ms / MINUTE);
  const d = Math.floor(totalMin / (24 * 60));
  const h = Math.floor((totalMin % (24 * 60)) / 60);
  const m = totalMin % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m || parts.length === 0) parts.push(`${m}m`);
  return parts.join(' ');
}

export function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function isValidTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const fmtCache = new Map();
function partsIn(ms, tz) {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    fmtCache.set(tz, fmt);
  }
  const out = {};
  for (const p of fmt.formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month) - 1,
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAYS.indexOf(out.weekday.toLowerCase().slice(0, 3)),
  };
}

/** Wall-clock fields of an instant in a time zone. */
export function wallClock(ms, tz) {
  return partsIn(ms, tz);
}

function offsetAt(ms, tz) {
  const p = partsIn(ms, tz);
  const asUtc = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Convert a wall-clock time in `tz` to epoch ms. Handles DST by re-checking the offset. */
export function zonedToEpoch({ year, month, day, hour = 0, minute = 0 }, tz) {
  const guess = Date.UTC(year, month, day, hour, minute);
  let ms = guess - offsetAt(guess, tz);
  const second = guess - offsetAt(ms, tz);
  if (second !== ms) ms = second;
  return ms;
}

function addDays({ year, month, day }, n) {
  const d = new Date(Date.UTC(year, month, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() };
}

const TIME_RE = /\b(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?\s*m\b\.?/i;
const TIME24_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b/;

function readTime(s) {
  let m = TIME_RE.exec(s);
  if (m) {
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    if (h < 1 || h > 12 || min > 59) return null;
    const pm = m[3].toLowerCase() === 'p';
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
    return { hour: h, minute: min, index: m.index };
  }
  m = TIME24_RE.exec(s);
  if (m) return { hour: Number(m[1]), minute: Number(m[2]), index: m.index };
  return null;
}

/**
 * Pull a time zone out of a phrase: "(America/Santiago)", "(UTC)", "(UTC+9)",
 * trailing "UTC". Returns { tz, rest, unknownOffset } where tz may be null.
 *
 * Only Area/City names and UTC/GMT (with an optional whole-hour offset) are
 * trusted. Abbreviations are ambiguous: ICU accepts "BST" but reads it as
 * Asia/Dhaka, not British Summer Time. Those fall back to the local zone.
 */
export function extractTimeZone(phrase) {
  const offset = /\(?\b(?:UTC|GMT)\s*([+-−])\s*(\d{1,2})(?::?(\d{2}))?\)?/i.exec(phrase);
  if (offset) {
    const h = Number(offset[2]);
    const m = offset[3] ? Number(offset[3]) : 0;
    const rest = phrase.replace(offset[0], ' ');
    // Etc/GMT zones only exist for whole hours, and their sign is inverted.
    if (m !== 0 || h > 14) return { tz: null, rest, unknownOffset: true };
    if (h === 0) return { tz: 'UTC', rest };
    const sign = offset[1] === '+' ? '-' : '+';
    return { tz: `Etc/GMT${sign}${h}`, rest };
  }
  const paren = /\(\s*([A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)*)\s*\)/.exec(phrase);
  if (paren) {
    const name = paren[1];
    const rest = phrase.replace(paren[0], ' ');
    if (/^(UTC|GMT|Etc\/UTC)$/i.test(name)) return { tz: 'UTC', rest };
    if (name.includes('/') && isValidTimeZone(name)) return { tz: name, rest };
    return { tz: null, rest }; // abbreviation: use the local zone
  }
  const bare = /\b(UTC|GMT)\b/.exec(phrase);
  if (bare) return { tz: 'UTC', rest: phrase.replace(bare[0], ' ') };
  return { tz: null, rest: phrase };
}

/**
 * Resolve a reset phrase to epoch ms.
 *
 * phrase: the text after "resets", "reset at" or "try again at".
 * now: epoch ms. defaultTz: zone used when the phrase names none (agents print
 * local time, so this is the machine's zone unless overridden).
 * dateOnlyTz: zone for a date with no time ("Dec 1"); the Claude apps gateway
 * documents that as 00:00 UTC.
 *
 * Returns null when nothing usable is found.
 */
export function resolveResetPhrase(phrase, now, defaultTz = localTimeZone()) {
  if (!phrase) return null;
  const { tz: namedTz, rest, unknownOffset } = extractTimeZone(phrase);
  if (unknownOffset) return null; // e.g. UTC+5:30: better to back off than guess
  const tz = namedTz || defaultTz;
  const s = rest.replace(/(\d)(st|nd|rd|th)\b/gi, '$1').replace(/\s+/g, ' ').trim();
  const today = partsIn(now, tz);

  // ISO-ish: 2026-08-09 00:00
  let m = /\b(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(s);
  if (m) {
    return zonedToEpoch(
      { year: +m[1], month: +m[2] - 1, day: +m[3], hour: m[4] ? +m[4] : 0, minute: m[5] ? +m[5] : 0 },
      namedTz || (m[4] ? tz : 'UTC'),
    );
  }

  const time = readTime(s);

  // Month + day (+ optional year): "Oct 7, 1am", "Dec 3, 2026 6:34 AM", "November 1 at 00:00", "Dec 1"
  m = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})\\b(?:,?\\s+(\\d{4})\\b)?`, 'i').exec(s);
  if (m) {
    const month = MONTHS.indexOf(m[1].toLowerCase().slice(0, 3));
    const day = Number(m[2]);
    if (day < 1 || day > 31) return null;
    // A date with no time is a midnight reset; the gateway docs say 00:00 UTC.
    const zone = time ? tz : namedTz || 'UTC';
    const hour = time ? time.hour : 0;
    const minute = time ? time.minute : 0;
    if (m[3]) return zonedToEpoch({ year: +m[3], month, day, hour, minute }, zone);
    let at = zonedToEpoch({ year: today.year, month, day, hour, minute }, zone);
    if (at < now - DAY) at = zonedToEpoch({ year: today.year + 1, month, day, hour, minute }, zone);
    return at;
  }

  if (!time) return null;

  // Weekday + time: "Mon 12:00am"
  m = new RegExp(`\\b(${WEEKDAYS.join('|')})[a-z]*\\b`, 'i').exec(s);
  if (m && m.index < time.index) {
    const want = WEEKDAYS.indexOf(m[1].toLowerCase().slice(0, 3));
    for (let i = 0; i <= 7; i++) {
      const d = addDays(today, i);
      const candidate = zonedToEpoch({ ...d, hour: time.hour, minute: time.minute }, tz);
      const wd = partsIn(candidate, tz).weekday;
      if (wd === want && candidate > now - 5 * MINUTE) return candidate;
    }
    return null;
  }

  // "tomorrow at 11am"
  if (/\btomorrow\b/i.test(s)) {
    return zonedToEpoch({ ...addDays(today, 1), hour: time.hour, minute: time.minute }, tz);
  }

  // Time only: today, or tomorrow if that has already passed.
  // A few minutes of grace: "resets 3pm" read at 3:00:20pm means "now", not tomorrow.
  let at = zonedToEpoch({ ...today, hour: time.hour, minute: time.minute }, tz);
  if (at < now - 5 * MINUTE) {
    at = zonedToEpoch({ ...addDays(today, 1), hour: time.hour, minute: time.minute }, tz);
  }
  return at;
}

/** "in 4 days 20 hours", "in 2h 30m", "in 45 minutes" -> ms, or null. */
export function parseRelative(phrase) {
  const re = /(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\b/gi;
  let total = 0;
  let found = false;
  let m;
  while ((m = re.exec(phrase)) !== null) {
    found = true;
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u.startsWith('d')) total += n * DAY;
    else if (u.startsWith('h')) total += n * HOUR;
    else if (u.startsWith('m')) total += n * MINUTE;
    else total += n * 1000;
  }
  return found ? total : null;
}

/**
 * --until "HH:MM" (24h, or "7am") in local time: the next such moment after `from`.
 */
export function resolveUntil(input, from, tz = localTimeZone()) {
  const t = readTime(String(input)) || (/^\d{1,2}$/.test(String(input).trim()) ? { hour: Number(input), minute: 0 } : null);
  if (!t || t.hour > 23) throw new Error(`Can't read --until "${input}". Use 24h "HH:MM" (e.g. 07:30) or "7am".`);
  const today = partsIn(from, tz);
  let at = zonedToEpoch({ ...today, hour: t.hour, minute: t.minute }, tz);
  if (at <= from) at = zonedToEpoch({ ...addDays(today, 1), hour: t.hour, minute: t.minute }, tz);
  return at;
}

export function formatClock(ms, now = Date.now(), tz = localTimeZone()) {
  const p = partsIn(ms, tz);
  const hh = String(p.hour).padStart(2, '0');
  const mm = String(p.minute).padStart(2, '0');
  const today = partsIn(now, tz);
  const sameDay = today.year === p.year && today.month === p.month && today.day === p.day;
  if (sameDay) return `${hh}:${mm}`;
  return `${WEEKDAYS[p.weekday][0].toUpperCase()}${WEEKDAYS[p.weekday].slice(1)} ${p.day} ${MONTHS[p.month][0].toUpperCase()}${MONTHS[p.month].slice(1)} ${hh}:${mm}`;
}

export const _units = { MINUTE, HOUR, DAY };
