/** #1662: the one verdict the push and "Link again" share on a sent ID or passport number. */
import { describe, expect, it } from 'vitest';
import {
  identityVerdict, isMalformedId, kindSent, normaliseIdentity,
} from '@/modules/accounting/services/payroll/externalHours/externalHoursIdentity';

const ID = '8001015009087';

describe('the number as compared', () => {
  it('has no spaces, hyphens, other separators or case', () => {
    expect(normaliseIdentity(' 800101-5009.087 ')).toBe(ID);
    expect(normaliseIdentity('ab/12_34')).toBe('AB1234');
    for (const nothing of [null, undefined, '', ' - ']) expect(normaliseIdentity(nothing)).toBeNull();
  });

  it('is an ID number when it is a long run of digits, whatever it was called', () => {
    expect(kindSent('800101500908', 'passport')).toBe('id');
    expect(kindSent('123456789', 'passport')).toBe('passport');
    expect(kindSent('A1234567', 'id')).toBe('id');
    expect([isMalformedId('800101500908'), isMalformedId(ID), isMalformedId('123456789')]).toEqual([true, false, false]);
  });
});

describe('identityVerdict', () => {
  const verdict = (kind: 'id' | 'passport' | null, matches: string[], own: { id_number?: string; passport_number?: string }) =>
    identityVerdict(kind, matches, 'me', own);

  it('takes the kind of the employee\'s number from its column, not from its shape', () => {
    expect(verdict('id', [], { id_number: '80010150090' })).toBe('differs');
    expect(verdict('passport', [], { id_number: ID })).toBe('unknown');
    expect(verdict('passport', [], { passport_number: ID })).toBe('differs');
  });

  it('says whose the number is', () => {
    expect(verdict('id', ['me', 'other'], {})).toBe('same');
    expect(verdict('id', ['other'], {})).toBe('another');
    expect(verdict('id', ['other'], { id_number: ID })).toBe('differs');
    expect(verdict('id', [], {})).toBe('unknown');
    expect(verdict(null, [], { id_number: ID })).toBe('unknown');
  });
});
