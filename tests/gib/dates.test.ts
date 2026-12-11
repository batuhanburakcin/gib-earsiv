import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { gibDate, isoDay, parseIsoDate, weekWindows } from '../../src/gib/dates';

test('gibDate dd/MM/yyyy üretir', () => {
  assert.equal(gibDate(new Date(2026, 8, 2)), '02/09/2026');
});

test('weekWindows aralığı 7 günlük, kesişmeyen, eksiksiz pencerelere böler', () => {
  const w = weekWindows(parseIsoDate('2026-09-01'), parseIsoDate('2026-09-15'));
  assert.deepEqual(w.map(([a, b]) => `${isoDay(a)}..${isoDay(b)}`), ['2026-09-01..2026-09-07', '2026-09-08..2026-09-14', '2026-09-15..2026-09-15']);
});

test('weekWindows tek gün ve ters aralık', () => {
  assert.equal(weekWindows(parseIsoDate('2026-09-01'), parseIsoDate('2026-09-01')).length, 1);
  assert.equal(weekWindows(parseIsoDate('2026-09-02'), parseIsoDate('2026-09-01')).length, 0);
});

test('parseIsoDate geçersiz girdiyi reddeder', () => {
  assert.throws(() => parseIsoDate('02.09.2026'), /Geçersiz tarih/);
});
