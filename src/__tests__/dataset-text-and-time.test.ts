import { describe, expect, it } from 'vitest';
import { ftsMatchQuery, normalizeText } from '../dataset/normalize.js';
import { latestPublication } from '../dataset/schedule.js';

describe('normalizeText', () => {
  it.each([
    ['  Łódź   Médical ', 'lodz medical'],
    ['STRAßE', 'strasse'],
    ['ΣΚΙΝΟΣ', 'σκινοσ'],
    ['Ærø Øresund', 'aero oresund'],
    ['İstanbul ısı', 'istanbul isi'],
    ['Example\tSkin\nLtd.', 'example skin ltd.'],
  ])('folds %j to %j', (input, expected) => {
    expect(normalizeText(input)).toBe(expected);
  });
  it('returns an empty string for non-text values', () => {
    expect(normalizeText(null)).toBe('');
    expect(normalizeText(7)).toBe('');
  });
});

describe('ftsMatchQuery', () => {
  it('rejects keywords without any letter or digit', () => {
    expect(ftsMatchQuery(' ,;!? ')).toBeNull();
  });
  it('never lets FTS syntax through from user input', () => {
    // Every word becomes a quoted term, so operators are searched for as plain words.
    expect(ftsMatchQuery('skin" OR NEAR(x) * -lesion {a}:b')).toBe(
      '"skin"* AND "or" AND "near"* AND "x" AND "lesion"* AND "a" AND "b"',
    );
  });
  it('matches words of one or two letters whole, since such a prefix matches most records', () => {
    expect(ftsMatchQuery('x ray uv lamp')).toBe('"x" AND "ray"* AND "uv" AND "lamp"*');
    expect(ftsMatchQuery('x ray')).not.toContain('"x"*');
  });
  it('limits the number of words', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => `word${i}`).join(' ');
    expect(ftsMatchQuery(twelve)?.split(' AND ')).toHaveLength(12);
    expect(() => ftsMatchQuery(`${twelve} more`)).toThrow(/13 words; use at most 12/);
  });
});

describe('latestPublication (07:00 Europe/Brussels)', () => {
  it.each([
    ['winter, after publication', '2026-12-08T10:00:00Z', '2026-12-08T06:00:00.000Z'],
    ['winter, before publication', '2026-12-08T05:59:00Z', '2026-12-07T06:00:00.000Z'],
    ['summer time', '2026-07-01T12:00:00Z', '2026-07-01T05:00:00.000Z'],
    ['summer time, just before', '2026-07-01T04:59:59Z', '2026-06-30T05:00:00.000Z'],
    ['day clocks go forward', '2026-03-29T05:30:00Z', '2026-03-29T05:00:00.000Z'],
    // Clocks go back at 01:00 UTC on 25 October, so 07:00 that day is 06:00 UTC.
    ['day clocks go back, before', '2026-10-25T05:30:00Z', '2026-10-24T05:00:00.000Z'],
    ['day clocks go back, after', '2026-10-25T06:30:00Z', '2026-10-25T06:00:00.000Z'],
    ['new year', '2027-01-01T03:00:00Z', '2026-12-31T06:00:00.000Z'],
    ['exactly at publication', '2026-12-08T06:00:00Z', '2026-12-08T06:00:00.000Z'],
    // 00:30 on 30 March in Brussels, the first night of summer time: the day before is 23 hours.
    ['night after clocks go forward', '2026-03-29T22:30:00Z', '2026-03-29T05:00:00.000Z'],
    // 00:30 on 26 October in Brussels, after a 25-hour day.
    ['night after clocks go back', '2026-10-25T23:30:00Z', '2026-10-25T06:00:00.000Z'],
  ])('%s: %s -> %s', (_label, now, expected) => {
    expect(latestPublication(new Date(now)).toISOString()).toBe(expected);
  });
});
