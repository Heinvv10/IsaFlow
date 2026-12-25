/**
 * The failed shard's error-level server log lines in the public CI log (report.sh + error-lines.ts): they are there,
 * only they, masked and capped. Driven through report.sh, as the gate prints them.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const REPORT = join(process.cwd(), 'scripts/ci/integration/report.sh');
const made: string[] = [];
afterAll(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const entry = (message: string, data: object = {}, level = 'error') =>
  JSON.stringify({ level, message, timestamp: '2026-12-24T23:14:23.670Z', component: 'invite', data });
const passed = (file: string) => ` ✓ ${file} (3 tests) 40ms`;
const failed = (file: string) => ` ❯ ${file} (3 tests | 1 failed) 40ms`;
const FILE = 'tests/integration/b.int.test.ts';

/** What report.sh prints after the failed database's error-line heading; the raw tail is kept to one line. */
function errorLines(log: string[]): string[] {
  const work = mkdtempSync(join(tmpdir(), 'isaflow-error-lines-'));
  made.push(work);
  mkdirSync(join(work, 'c1'));
  writeFileSync(join(work, 'c1', 'isaflow_test.log'), `${log.join('\n')}\n`);
  const out = execFileSync('bash', ['-c', 'source "$1"; CI_INT_FAILURE_LOG_LINES=1 report_integration_failure_logs "$2" 1 "1"', 'bash', REPORT, work],
    { encoding: 'utf8', cwd: process.cwd() });
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.includes('error lines, masked'));
  expect(at).toBeGreaterThan(-1);
  return lines.slice(at + 1).filter((l) => l !== '');
}

describe('a failed shard\'s error-level server log lines', () => {
  it('prints those logged while a failing file ran, with error text, code and constraint, and nothing else', () => {
    const out = errorLines([
      entry('from a passing file'), passed('tests/integration/a.int.test.ts'),
      entry('just a warning', {}, 'warn'), entry('an info line', {}, 'info'), 'plain output',
      `[seed] glued ${entry('Invite token handler error', { message: 'deadlock detected', body: { note: 'private words' } })}`,
      entry('write failed', { error: { message: 'duplicate key value violates unique constraint "company_users_pkey"', code: '23505', constraint: 'company_users_pkey', stack: 'at secretPlace' } }),
      failed(FILE), ' Test Files  1 failed | 1 passed (2)',
    ]);
    expect(out).toEqual([
      `  error-line ${FILE} | 2026-12-24T23:14:23.670Z [invite] Invite token handler error | deadlock detected`,
      `  error-line ${FILE} | 2026-12-24T23:14:23.670Z [invite] write failed | duplicate key value violates unique constraint "company_users_pkey" | code=23505 | constraint=company_users_pkey`,
    ]);
  });

  it('lets no planted token through, wherever it sits', () => {
    // Fakes, assembled here so the file holds nothing a secret scanner reads as a key.
    const long = ['ghp', 'FAKE0fake1FAKE2fake3FAKE4fake5FAKE6'].join('_');
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'c2lnbmF0dXJl'].join('.');
    // Short enough that only its own rule catches each: a token of brief parts, a brief value after a secret's name.
    const brief = ['eyJab', 'cdefgh', 'ijklm'].join('.');
    const url = ['postgresql://app', 'hunter2@db/x'].join(':');
    const planted = [long, jwt, brief, 'hunter2', 'zq9x', 'opaque-value', 'person@example.test'];
    const text = `${long} and ${jwt} and ${brief} and ${url} and password=zq9x and Bearer opaque-value for person@example.test`;
    const out = errorLines([
      entry(text, { message: text, other: long }),
      entry('wrapped', { error: { message: text, stack: long, code: long, constraint: long } }),
      entry('plain string', { error: text }),
      failed(FILE), ' Test Files  1 failed (1)',
    ]).join('\n');
    expect(out).toContain('[masked]');
    for (const secret of planted) expect(out, secret).not.toContain(secret);
    expect(out).not.toContain('FAKE4fake5');
  });

  it('cannot start a line of its own, so no workflow command comes out of a message', () => {
    const out = errorLines([entry('x\n::add-mask::y\r\n::error::z ##[error]w'), failed(FILE), ' Test Files  1 failed (1)']);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain('##[');
    expect(out[0]!.startsWith('  error-line ')).toBe(true);
  });

  it('keeps the last 30 per failing file and the last 100 in all, and says what it left out', () => {
    const file = (n: number) => `tests/integration/f${n}.int.test.ts`;
    const log = [1, 2, 3, 4].flatMap((n) => [...Array.from({ length: 35 }, (_, i) => entry(`file ${n} line ${i} ${'y'.repeat(9)} ${'z '.repeat(400)}`)), failed(file(n))]);
    const out = errorLines([...log, ' Test Files  4 failed (4)']);
    expect(out[0]).toBe('  (20 earlier lines not printed)');
    expect(out).toHaveLength(101);
    expect(out.at(-1)).toContain('file 4 line 34');
    expect(out.join('\n')).not.toContain('file 4 line 4 ');
    expect(Math.max(...out.map((l) => l.length))).toBeLessThanOrEqual(400);
  });

  it('a run cut short shows what was logged after the last finished file; no failing file shows the last lines', () => {
    expect(errorLines([entry('old'), passed(FILE), entry('before the hang')]).join('\n')).toMatch(/no failing file claims it.*before the hang/);
    // A file failed earlier and the run then hung: both are printed.
    const cut = errorLines([entry('the failure'), failed(FILE), entry('before the hang')]).join('\n');
    expect(cut).toContain('the failure');
    expect(cut).toContain('before the hang');
    expect(errorLines([entry('the only one'), passed(FILE), ' Test Files  1 passed (1)']).join('\n')).toContain('the only one');
    expect(errorLines(['nothing logged', ' Test Files  1 failed (1)'])).toEqual(['  (no error-level line)']);
    expect(errorLines([`{"level":"error","message":"cut off`, failed(FILE)]).join('\n')).toContain('1 error entries could not be read');
  });
});
