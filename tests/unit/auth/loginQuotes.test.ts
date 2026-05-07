import { describe, expect, it } from 'vitest';
import { getDailyLoginQuote, getLocalDayOfYear, LOGIN_QUOTES } from '@/lib/auth/loginQuotes';

describe('getDailyLoginQuote', () => {
  it('returns the same quote for the same local date', () => {
    const morning = new Date(2026, 4, 7, 8, 30);
    const evening = new Date(2026, 4, 7, 18, 45);

    expect(getDailyLoginQuote(morning)).toEqual(getDailyLoginQuote(evening));
  });

  it('rotates deterministically on consecutive local days', () => {
    const firstDay = new Date(2026, 0, 1);
    const secondDay = new Date(2026, 0, 2);

    const firstQuote = getDailyLoginQuote(firstDay);
    const secondQuote = getDailyLoginQuote(secondDay);

    expect(LOGIN_QUOTES.indexOf(secondQuote)).toBe((LOGIN_QUOTES.indexOf(firstQuote) + 1) % LOGIN_QUOTES.length);
  });

  it('wraps after the quote list length', () => {
    const base = new Date(2026, 0, 1);
    for (let offset = 0; offset < LOGIN_QUOTES.length + 3; offset++) {
      const d = new Date(2026, 0, 1 + offset);
      const expected = LOGIN_QUOTES[offset % LOGIN_QUOTES.length];
      expect(getDailyLoginQuote(d)).toEqual(expected);
    }
  });
});

describe('getLocalDayOfYear', () => {
  it('returns 0 for Jan 1', () => {
    expect(getLocalDayOfYear(new Date(2026, 0, 1))).toBe(0);
  });

  it('returns 364 for Dec 31 (non-leap year)', () => {
    expect(getLocalDayOfYear(new Date(2026, 11, 31))).toBe(364);
  });
});
