import { describe, expect, test } from 'bun:test';
import { normalizeForeignDate } from '../import-mapping';

const at = (raw: string, format: 'mdy' | 'dmy' | 'iso' = 'mdy') =>
  normalizeForeignDate(raw, format, 'UTC');

describe('12-hour times in mapped imports', () => {
  test('PM times move to the afternoon', () => {
    expect(at('01/02/2026 3:15 PM')).toBe('2026-01-02T15:15:00.000Z');
    expect(at('01/02/2026 11:59:30 pm')).toBe('2026-01-02T23:59:30.000Z');
  });

  test('AM times stay in the morning, and 12 AM is midnight', () => {
    expect(at('01/02/2026 9:05 AM')).toBe('2026-01-02T09:05:00.000Z');
    expect(at('01/02/2026 12:30 AM')).toBe('2026-01-02T00:30:00.000Z');
  });

  test('12 PM is noon', () => {
    expect(at('02/01/2026 12:00 PM', 'dmy')).toBe('2026-01-02T12:00:00.000Z');
  });

  test('a marker with no space and with dots is understood', () => {
    expect(at('01/02/2026 3:15PM')).toBe('2026-01-02T15:15:00.000Z');
    expect(at('01/02/2026 3:15 p.m.')).toBe('2026-01-02T15:15:00.000Z');
  });

  test('an hour that cannot carry a marker is left for the row error', () => {
    expect(at('01/02/2026 13:15 PM')).toBe('01/02/2026 13:15 PM');
    expect(at('01/02/2026 0:15 PM')).toBe('01/02/2026 0:15 PM');
  });

  test('a zero hour with AM is still read as just after midnight', () => {
    expect(at('01/02/2026 00:30 AM')).toBe('2026-01-02T00:30:00.000Z');
  });

  test('a time zone name after the marker is left for the row error, not read as the morning', () => {
    expect(at('01/02/2026 3:15 PM EST')).toBe('01/02/2026 3:15 PM EST');
    expect(at('01/02/2026 9:05 am PST')).toBe('01/02/2026 9:05 am PST');
  });

  test('24-hour times are unchanged', () => {
    expect(at('2026-01-02 15:15', 'iso')).toBe('2026-01-02T15:15:00.000Z');
    expect(at('01/02/2026 03:15')).toBe('2026-01-02T03:15:00.000Z');
  });
});
