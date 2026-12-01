import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration, formatDuration, resolveUntil, zonedToEpoch } from '../src/time.js';

test('parseDuration', () => {
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('15m'), 900_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('1h30m'), 5_400_000);
  assert.equal(parseDuration('45'), 2_700_000);
  assert.throws(() => parseDuration('soon'));
  assert.throws(() => parseDuration('5 parsecs'));
});

test('formatDuration', () => {
  assert.equal(formatDuration(30_000), '30s');
  assert.equal(formatDuration(3 * 3_600_000 + 52 * 60_000), '3h 52m');
  assert.equal(formatDuration(26 * 3_600_000), '1d 2h');
});

test('zonedToEpoch handles a zone with DST', () => {
  // New York is UTC-5 in December, UTC-4 in July.
  assert.equal(new Date(zonedToEpoch({ year: 2026, month: 11, day: 1, hour: 9 }, 'America/New_York')).toISOString(), '2026-12-01T14:00:00.000Z');
  assert.equal(new Date(zonedToEpoch({ year: 2026, month: 6, day: 1, hour: 9 }, 'America/New_York')).toISOString(), '2026-07-01T13:00:00.000Z');
});

test('resolveUntil picks the next occurrence', () => {
  const lateEvening = Date.parse('2026-12-01T23:00:00Z');
  assert.equal(new Date(resolveUntil('07:00', lateEvening, 'UTC')).toISOString(), '2026-12-02T07:00:00.000Z');
  const morning = Date.parse('2026-12-01T05:00:00Z');
  assert.equal(new Date(resolveUntil('07:30', morning, 'UTC')).toISOString(), '2026-12-01T07:30:00.000Z');
  assert.equal(new Date(resolveUntil('7am', morning, 'UTC')).toISOString(), '2026-12-01T07:00:00.000Z');
  assert.throws(() => resolveUntil('25:00', morning, 'UTC'));
  assert.throws(() => resolveUntil('breakfast', morning, 'UTC'));
});
