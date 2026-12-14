/**
 * The real logger never throws on the data it is handed (#1967).
 *
 * The rollback paths pass a non-Error rejection to log.error as it is (`loggable` in src/lib/thrownValue.ts), relying on the
 * logger serialising inside its own try. A throw here would replace the caller's error with the logger's. This pins that.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { log } from '@/lib/logger';

const hostile: Array<[string, () => unknown]> = [
  ['an Error whose message getter throws', () => {
    const e = new Error('x');
    Object.defineProperty(e, 'message', { get() { throw new Error('getter'); } });
    return e;
  }],
  ['an object whose toJSON throws', () => ({ toJSON() { throw new Error('toJSON'); } })],
  ['an object with a throwing getter', () => ({ get boom() { throw new Error('get'); } })],
  ['a cyclic object', () => { const o: Record<string, unknown> = {}; o.self = o; return o; }],
  ['a BigInt', () => 10n],
  ['a revoked Proxy', () => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; }],
  ['a Proxy whose every trap throws', () => new Proxy({}, {
    get() { throw new Error('get'); }, ownKeys() { throw new Error('ownKeys'); },
    getPrototypeOf() { throw new Error('proto'); }, getOwnPropertyDescriptor() { throw new Error('desc'); },
  })],
];

afterEach(() => { vi.restoreAllMocks(); });

describe('log.error with hostile data', () => {
  it.each(hostile)('%s: does not throw, and still writes the line', (_l, make) => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(() => log.error('rollback', { error: make() }, 'DB')).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0][0])).toContain('"message":"rollback"');
  });

  it('a getter that breaks the in-memory store while serialising does not make log.error throw', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const proc = process as unknown as { __appLogs?: unknown[] };
    const saved = proc.__appLogs;
    try {
      const v = { get boom() { proc.__appLogs = Object.freeze([]) as unknown[]; return 1; } };
      expect(() => log.error('rollback', { error: v }, 'DB')).not.toThrow();
    } finally {
      proc.__appLogs = saved;
    }
  });

  it('a nested Error keeps its message in the line', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    log.error('rollback', { error: { code: 'X1', cause: new Error('INNER_BOOM') } }, 'DB');
    expect(String(write.mock.calls[0][0])).toContain('INNER_BOOM');
  });
});
