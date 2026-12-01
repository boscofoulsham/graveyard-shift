// Recognise "usage limit reached" messages from Claude Code and Codex CLI and
// work out when the limit resets.
//
// Message formats this handles, with where each one comes from:
//
// Claude Code, current docs (https://code.claude.com/docs/en/errors#youve-hit-your-session-limit):
//   You've hit your session limit · resets 3:45pm
//   You've hit your weekly limit · resets Mon 12:00am
//   You've hit your Opus limit · resets 3:45pm
//   ... · your session limit resets 3:45pm          (spend-limit message naming a plan window)
//   spend limit reached · resets Dec 1               (Claude apps gateway, resets 00:00 UTC)
//   spend limit reached (daily; resets 2026-08-09 00:00 UTC)   (older gateway versions)
// Claude Code interactive wait banner (https://code.claude.com/docs/en/interactive-mode#wait-for-a-usage-limit-to-reset):
//   Usage limit reached · limit resets 3:45pm
// Claude Code, reported in public issues:
//   Claude AI usage limit reached|1751911200         (epoch seconds; anthropics/claude-code#3138, #6119)
//   Claude usage limit reached. Your limit will reset at 3pm (America/Santiago).   (#9236)
//   Claude usage limit reached. Your limit will reset at Oct 7, 1am.               (#8620)
//   Weekly limit reached ∙ resets 6pm                                              (#9564)
//   You've hit your limit · resets 7pm (America/Los_Angeles)                       (#22662, #9236)
//   You've hit your session limit · resets 5am (Asia/Tokyo)    (non-interactive run, #84690)
// Claude Code stream-json (https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent):
//   {"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":<number>}}
//
// Codex CLI, from source (codex-rs/protocol/src/error.rs, UsageLimitReachedError):
//   You’ve hit your usage limit. ... or try again at 6:34 AM.     (same local day: "%-I:%M %p")
//   You’ve hit your usage limit. Try again at Dec 3rd, 2026 6:34 AM.   (other day: "%b %-d{suffix}, %Y %-I:%M %p")
//   You’ve hit your usage limit. Try again later.                  (no reset time known)
//   Note the curly apostrophe in "You’ve".
// Codex, reported in openai/codex#21073: "Try again at 3:51 PM", relative "in 4 days 20 hours".

import { resolveResetPhrase, parseRelative, localTimeZone } from './time.js';

const APOS = "['’]";

// Text that means "you are out of plan usage for now". Deliberately does not
// match "Context limit reached" (that is the context window, not usage).
const LIMIT_PATTERNS = [
  /\bClaude(?: AI)? usage limit reached\b/i,
  /\busage limit reached\b/i,
  /\b(?:session|weekly|5-hour|five-hour|opus|sonnet|daily|hourly)\s+limit reached\b/i,
  new RegExp(`\\byou${APOS}ve hit your (?:[\\w'’-]+\\s+){0,3}limit\\b`, 'i'),
  new RegExp(`\\byou${APOS}ve hit your usage limit\\b`, 'i'),
  /\bspend limit reached\b/i,
  /\byour limit will reset\b/i,
];

// Out-of-money messages. These do not clear on a timer, so unless the message
// also names a reset time we stop instead of waiting.
const NO_TIMER_PATTERNS = [
  /credit balance is too low/i,
  /out of credits/i,
  /spend cap/i,
  /spend limit/i,
  /shared budget/i,
  /group's budget/i,
  /requires usage credits/i,
  /usage credits required/i,
];

// Where the reset time sits in each format. First match wins.
const RESET_PHRASES = [
  /limit will reset at\s+(.+?)(?:\.\s|\.?$|\n)/i,
  /\bresets\s+(?:on\s+)?(.+?)(?:\s+[·∙|]\s|\)|\.\s|\.?$|\n)/i,
  /\btry again at\s+(.+?)(?:\.\s|\.?$|\n)/i,
  /\btry again after it resets on\s+(.+?)(?:\.\s|\.?$|\n)/i,
];

/**
 * Find a reset instant in a message. Returns epoch ms or null.
 */
export function parseResetTime(text, now, tz = localTimeZone()) {
  if (!text) return null;
  const epoch = /usage limit reached\s*\|\s*(\d{10,13})\b/i.exec(text);
  if (epoch) return normaliseEpoch(Number(epoch[1]));

  for (const re of RESET_PHRASES) {
    const m = re.exec(text);
    if (m) {
      const phrase = closeParen(m[1]);
      const at = resolveResetPhrase(phrase, now, tz);
      if (at !== null && Number.isFinite(at)) return at;
    }
  }
  const rel = /\btry again in\s+(.+?)(?:\.\s|\.?$|\n)/i.exec(text);
  if (rel) {
    const ms = parseRelative(rel[1]);
    if (ms !== null) return now + ms;
  }
  return null;
}

// The "resets" pattern stops at ")" so "(daily; resets 2026-08-09 00:00 UTC)"
// works; that also eats the ")" of "resets 7pm (America/Los_Angeles)", so put it back.
function closeParen(phrase) {
  return /\([^)]*$/.test(phrase) ? `${phrase})` : phrase;
}

/** Claude's resetsAt is a number; seconds per the statusline docs. Accept ms too. */
// Anything later than this is nonsense (nanoseconds, a bug); clamp it so it
// reads as "very far away" (the shift stops on --max-wait) instead of
// producing an invalid Date.
const MAX_EPOCH_MS = Date.UTC(9999, 11, 31);

export function normaliseEpoch(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? n * 1000 : n;
  return Math.min(ms, MAX_EPOCH_MS);
}

// Older Claude Code printed this as the whole result (anthropics/claude-code#3138).
// The only result text that counts as a limit even on a non-error result.
export const LEGACY_LIMIT_RESULT = /^\s*Claude AI usage limit reached\s*\|\s*\d{10,13}\s*$/;

/**
 * Decide whether some agent output means "usage limit".
 * Returns { limit: boolean, resetAt: number|null, text: string|null }.
 */
export function classifyLimitText(texts, now, tz = localTimeZone()) {
  const list = (Array.isArray(texts) ? texts : [texts]).filter(Boolean).map(String);
  for (const raw of list) {
    for (const line of splitCandidates(raw)) {
      if (!LIMIT_PATTERNS.some((re) => re.test(line))) continue;
      const resetAt = parseResetTime(line, now, tz);
      if (resetAt !== null) return { limit: true, resetAt, text: line.trim() };
      if (NO_TIMER_PATTERNS.some((re) => re.test(line))) continue;
      return { limit: true, resetAt: null, text: line.trim() };
    }
  }
  return { limit: false, resetAt: null, text: null };
}

// Look at each line separately so one stray line can't pair a limit phrase with
// an unrelated time, but keep two-line wraps like "Your limit will reset\n at 3pm".
function splitCandidates(raw) {
  const lines = raw.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/reset\s*$/i.test(line) && i + 1 < lines.length) {
      out.push(`${line.trim()} ${lines[i + 1].trim()}`);
      i++;
    } else {
      out.push(line);
    }
  }
  return out;
}
