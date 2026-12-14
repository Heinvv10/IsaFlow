/**
 * #1967: the thrownValue readers log a READABLE value exactly as the bare master expressions they replaced (round-7 breaker).
 * messageOf = `e instanceof Error ? e.message : String(e)`, loggable = `{ message } | { error }`, messageProp = `e.message`,
 * codeOf = `e?.code`, told = the markTxUnusable text.
 */
import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { messageOf, messageProp, loggable, told, codeOf, UNREADABLE } from '@/lib/thrownValue';

const withMessage = (m: unknown) => { const e = new Error('x'); (e as { message: unknown }).message = m; return e; };
const xr = vm.runInNewContext('new Error("cross")');
const xrCode = vm.runInNewContext('Object.assign(new Error("c"), { code: "22P02" })');
const vals: Array<[string, unknown]> = [
  ['err', new Error('m')], ['errCode', Object.assign(new Error('m'), { code: '22P02' })], ['xr', xr], ['xrCode', xrCode],
  ['num msg', withMessage(5)], ['obj msg', withMessage({ a: 1 })], ['undef msg', withMessage(undefined)], ['sym msg', withMessage(Symbol('s'))],
  ['plain w msg', { message: 'pm', code: '22P02' }], ['plain', { a: 1 }], ['str', 's'], ['num', 7], ['null', null], ['undef', undefined],
  ['sym', Symbol('t')], ['big', 10n], ['fn', Object.assign(() => 1, { code: '22P02', message: 'f' })],
];
const mOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
describe('parity with master expressions', () => {
  for (const [n, v] of vals) {
    it(n, () => {
      expect(messageOf(v)).toStrictEqual(mOf(v));
      expect(loggable(v)).toStrictEqual(v instanceof Error ? { message: (v as Error).message } : { error: v });
      if (v !== null && v !== undefined) expect(messageProp(v)).toStrictEqual((v as { message?: unknown }).message);
      expect(codeOf(v)).toStrictEqual((v as { code?: unknown } | null)?.code);
      // markTxUnusable text: master `${cause}` with cause = mOf(v)
      let master: string | undefined; try { master = `${mOf(v)}`; } catch { master = undefined; }
      if (master !== undefined) expect(told(v)).toBe(master);
    });
  }
});

describe('messageOf reads an Error\'s message once', () => {
  it('a getter that throws first and then answers is UNREADABLE, not its second answer', () => {
    let reads = 0;
    const e = new Error('x');
    Object.defineProperty(e, 'message', { get() { reads += 1; if (reads === 1) throw new Error('first'); return 'second'; } });
    expect(messageOf(e)).toBe(UNREADABLE);
    expect(reads).toBe(1);
  });
});
