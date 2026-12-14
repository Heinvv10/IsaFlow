import { describe, expect, it } from 'vitest';
import { showsCode, showsFigure } from '../../helpers/leakChecks';

const UUID_400 = 'a9bab03f-f8f0-400a-8b1c-0123456789ab';

describe('showsFigure', () => {
  it('ignores a figure inside a uuid, sees one standing alone', () => {
    expect(showsFigure(`{"link":"/pay-runs/${UUID_400}"}`, 400)).toBe(false);
    expect(showsFigure(`{"figure":400,"id":"${UUID_400}"}`, 400)).toBe(true);
  });
  it('ignores a figure that is only a timestamp part (blanked, not just the lookbehind)', () => {
    expect(showsFigure('{"at":"2026-12-14T10:00:00Z"}', 10)).toBe(false);
    expect(showsFigure('{"at":"2026-12-14T10:00:00Z","n":10}', 10)).toBe(true);
  });
  it('keeps cents and longer numbers apart', () => {
    expect(showsFigure('{"figure":4321.97}', 4321.97)).toBe(true);
    expect(showsFigure('{"figure":14321.97}', 4321.97)).toBe(false);
  });
});

describe('showsCode', () => {
  it('sees a code in a value, a sentence and an escaped string', () => {
    expect(showsCode('{"postalCode":"0028"}', '0028')).toBe(true);
    expect(showsCode('{"summary":"moved to Hatfield 0028 today"}', '0028')).toBe(true);
    expect(showsCode('{"line":"{\\"code\\":\\"0028\\"}"}', '0028')).toBe(true);
  });
  it('ignores a code inside a uuid group, a timestamp or a longer number', () => {
    expect(showsCode('{"id":"00280000-0000-4000-8000-000000000000","x":"1a2b3c4d-0028-4000-8000-000000000000"}', '0028')).toBe(false);
    expect(showsCode('{"at":"2026-12-14T10:00:00.0028Z"}', '0028')).toBe(false);
    expect(showsCode('{"n":100281}', '0028')).toBe(false);
  });
});
