/**
 * What the report prints of the shard logs in the public CI log (report.sh): the failure excerpt, the tail and the
 * error-level lines, all masked (mask.ts), and nothing at all when the masker fails. Driven through report.sh.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mask } from '../../../scripts/ci/integration/mask';

const REPORT = join(process.cwd(), 'scripts/ci/integration/report.sh');
const made: string[] = [];
afterAll(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const entry = (message: string, data: object = {}, level = 'error') =>
  JSON.stringify({ level, message, timestamp: '2026-12-24T23:14:23.670Z', component: 'invite', data });
const passed = (file: string) => ` ✓ ${file} (3 tests) 40ms`;
const failed = (file: string) => ` ❯ ${file} (3 tests | 1 failed) 40ms`;
const FILE = 'tests/integration/b.int.test.ts';

function workDir(log: string[]): string {
  const work = mkdtempSync(join(tmpdir(), 'isaflow-error-lines-'));
  made.push(work);
  mkdirSync(join(work, 'c1'));
  writeFileSync(join(work, 'c1', 'isaflow_test.log'), `${log.join('\n')}\n`);
  return work;
}

/** Fakes, assembled here so the file holds nothing a secret scanner reads as a key. */
const long = ['ghp', 'FAKE0fake1FAKE2fake3FAKE4fake5FAKE6'].join('_');
const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'c2lnbmF0dXJl'].join('.');
// Short enough that only its own rule catches each: a token of brief parts, a brief value after a secret's name.
const brief = ['eyJab', 'cdefgh', 'ijklm'].join('.');
const url = ['postgresql://app', 'hunter2@db/x'].join(':');
// Plain words after a secret's name, bare and authorization schemes, and keys grouped into short parts.
const WORDS = ['sesameword', 'plainapikey', 'spacedvalue', 'swordfish', 'chocolatechip', 'openbarley'];
const SCHEMES = ['lowercaselongtokn', 'Zm9vYmFy', 'MixedCase', 'letmein', 'zzq'];
const GROUPED = ['ab12-cd34-ef56-gh78', 'q1w2_e3r4_t5y6_u7i8', 'abcd1234-efgh5678-ij90', 'wxyz9876-mnop5432', 'kl12-mn34-op56-red-green-blue-grey'];
const WORDED = 'password:sesameword and api_key: plainapikey and secret = spacedvalue and token: swordfish and cookie: chocolatechip'
  + ' and passwd": openbarley';
const SCHEMED = 'Bearer lowercaselongtokn and Basic Zm9vYmFy and bearer MixedCase and authorization: letmein and authorization=Bearer zzq';
// Other names, a database's own refusal text and statement parameters, and everything after the first pair of a cookie line.
const MORE = ['mailpassword', 'shortpwdword', 'hashedthing', 'rowsecret', 'otherrowsecret', 'paramsecret', "quoted param''s end", 'laterpairword', 'arraypairword'];
const MORE_TEXT = `SMTP_PASS=mailpassword pwd: shortpwdword token_hash=hashedthing Key (token_hash)=(rowsecret) already exists.`
  + ` Key (company_id, code)=(7, otherrowsecret (pty)) is not present in table "x". parameters: $1 = 'paramsecret', $2 = 'quoted param''s end'`;
const COOKIE_LINES = ['cookie: sid=a1; theme=laterpairword', 'set-cookie: [ "sid=a1; Path=/", "other=arraypairword" ]'];
const PLANTED = [long, jwt, brief, 'hunter2', 'zq9x', 'opaque-value', 'person@example.test', 'two words', 'k7Qp2', '8f14e45fceea167a',
  ...WORDS, ...SCHEMES, ...GROUPED];
const PLANTED_TEXT = `${long} and ${jwt} and ${brief} and ${url} and password=zq9x and Bearer opaque-value for person@example.test`
  + ` and "secret":"two words" and Authorization: Bearer k7Qp2 and 8f14e45fceea167a and ${WORDED} and ${SCHEMED} and ${GROUPED.join(' and ')}`;

/** What report.sh prints after the failed database's error-line heading; the raw tail is kept to one line. */
function errorLines(log: string[]): string[] {
  const out = execFileSync('bash', ['-c', 'source "$1"; CI_INT_FAILURE_LOG_LINES=1 report_integration_failure_logs "$2" 1 "1"', 'bash', REPORT, workDir(log)],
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
    const text = PLANTED_TEXT;
    const out = errorLines([
      entry(text, { message: text, other: long }),
      entry('wrapped', { error: { message: text, stack: long, code: long, constraint: long } }),
      entry('plain string', { error: text }),
      failed(FILE), ' Test Files  1 failed (1)',
    ]).join('\n');
    expect(out).toContain('[masked]');
    for (const secret of PLANTED) expect(out, secret).not.toContain(secret);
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

/** The whole report of one failed database, under the shell options finish_run prints with (no errexit) and its verdict already red. */
function report(log: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync('bash', ['-c', 'set -uo pipefail; source "$1"; FAILED=1; report_shard_results "$2" 1; report_integration_failure_logs "$2" 1 "1"; exit "$FAILED"',
    'bash', REPORT, workDir(log)], { encoding: 'utf8', cwd: process.cwd(), env });
}

describe('a failed shard\'s log tail', () => {
  it('lets no planted token through', () => {
    const out = report([PLANTED_TEXT, entry(PLANTED_TEXT), `   ${PLANTED_TEXT}`]).stdout;
    expect(out).toContain('[masked]');
    for (const secret of PLANTED) expect(out, secret).not.toContain(secret);
    expect(out).not.toContain('FAKE4fake5');
  });

  it('keeps test names, assertion lines, error codes, constraint names and paths as they were', () => {
    const readable = [
      ' ❯ tests/integration/w3-01-payroll-run-approval.int.test.ts (12 tests | 1 failed) 9ms',
      '     × pays a basic overtime day and refuses a bearer token without its scope, token: expired 120ms',
      ' FAIL  tests/integration/admin-delete-user-invitations-race.int.test.ts > two accept routes, one invitation > run 2',
      'AssertionError: expected [ 500, 200 ] to deeply equal [ 200, 409 ] // Object.is equality',
      '{"code":"23505","constraint":"company_users_company_id_user_id_key","table":"payroll_s18a_certificates_2026"}',
      'duplicate key value violates unique constraint "uq_payroll_1086_overtime_days_v2" (SQLSTATE 40P01)',
      '\tat emp201DeclarationRoute (node_modules/.bun/next@14.2.35/server.js:12:5)',
      ' ✓ tests/integration/brk684r2-settlement-void.int.test.ts (3 tests) 12ms, set BANK_TABLE_LOCK_E2E=1, a token: expired, token: invalid or token: missing',
      ' ❯ pays on the Basic Salary (3601), refuses a bearer token, a basic salary and a Basic Salary that starts later',
      'constraint "uq_payroll_1086_overtime_days_v2" of p4fu_r2_reopen_race and payroll_s18a_certificates_2026: refused 409 SDL_EMP201_FILED, then EMP501_NOT_READY',
      'Test Files  1 failed | 141 passed (142) 2026-12-24T23:14:23.670Z part 5/5 shard c3',
    ];
    const out = report(readable).stdout.split('\n');
    for (const line of readable) expect(out, line).toContain(line);
  });

  it('cannot start a workflow command', () => {
    const out = report(['::error::z', '  ::add-mask::y', 'a ##[error]w', 'a\r::stop-commands::x']).stdout.split('\n');
    expect(out.filter((l) => /^\s*::|##\[|\r/.test(l))).toEqual([]);
    expect(out).toContain(': :error::z');
  });

  it('prints nothing of the log when the masker fails, says so, and the result stays red', () => {
    // A masker that echoes what it read on both streams and then dies.
    const bin = mkdtempSync(join(tmpdir(), 'isaflow-error-lines-bin-'));
    made.push(bin);
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\nif [ -n "$2" ]; then cat "$2"; cat "$2" >&2; else tee /dev/stderr; fi\nexit 70\n');
    chmodSync(join(bin, 'bun'), 0o755);
    const run = report(['⎯⎯⎯ Failed Tests 1 ⎯⎯⎯', PLANTED_TEXT, entry('a server error'), ' Test Files  1 failed (1)'],
      { ...process.env, PATH: `${bin}:${process.env.PATH}` });
    const out = `${run.stdout}${run.stderr}`;
    expect(out).toContain('[integration] shard 1/1 isaflow_test: the log tail NOT PRINTED: the masker failed');
    expect(out).toContain('[integration] shard 1/1 isaflow_test: the error lines NOT PRINTED: the masker failed');
    for (const secret of [...PLANTED, 'a server error']) expect(out, secret).not.toContain(secret);
    expect(out).toContain('[integration] shard 1/1 isaflow_test: the failure excerpt NOT PRINTED: the masker failed');
    expect(run.status).toBe(1);
  });
});

describe('further shapes', () => {
  it('lets none of them through, in the tail and in the error lines, and keeps the column names', () => {
    const lines = [MORE_TEXT, ...COOKIE_LINES];
    const tail = report(lines).stdout;
    const errors = errorLines([entry(MORE_TEXT), ...COOKIE_LINES.map((l) => entry(l)), failed(FILE), ' Test Files  1 failed (1)']).join('\n');
    for (const out of [tail, errors]) {
      for (const secret of MORE) expect(out, secret).not.toContain(secret);
      expect(out).toContain('Key (token_hash)=([masked]) already exists.');
      expect(out).toContain('Key (company_id, code)=([masked]) is not present');
      expect(out).toContain('$1 = [masked]');
    }
  });

  it('masks the totals and the gate\'s own notes too, and a passing match is not a failed masker', () => {
    const run = report(['      Tests  1 failed (1) password=rawtotalsecret', '[integration] note: password=rawnotesecret', ' Test Files  1 failed (1)']);
    expect(run.stdout).not.toContain('rawtotalsecret');
    expect(run.stdout).not.toContain('rawnotesecret');
    expect(run.stdout).toContain('[integration] note: password=[masked]');
    expect(run.stdout).toContain('Test Files  1 failed (1)');
    expect(report(['no totals, no notes']).stdout).not.toContain('the totals NOT PRINTED');
  });

  it('gives the masker a time limit, says so and prints nothing of the log', () => {
    const bin = mkdtempSync(join(tmpdir(), 'isaflow-error-lines-slow-'));
    made.push(bin);
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\ncase "$1" in *mask-log.ts|*error-lines.ts) exec sleep 30 ;; esac\n');
    chmodSync(join(bin, 'bun'), 0o755);
    const run = report(['a line never masked', ' Test Files  1 failed (1)'], { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI_INT_MASK_SECONDS: '1' });
    expect(run.stdout).toContain('[integration] shard 1/1 isaflow_test: the log tail NOT PRINTED: the masker failed');
    expect(run.stdout).not.toContain('a line never masked');
    expect(run.status).toBe(1);
  }, 30_000);

  it.each(['eyJ', 'eyJ.', 'cookie:', ')=(', '$1 =', 'pwd=', 'Key (a)=(', ')=()', 'Failing row contains ('])('stays fast on a very long run of %s', (piece) => {
    const text = piece.repeat(Math.ceil(400_000 / piece.length));
    const start = performance.now();
    mask(text);
    // Linear work takes milliseconds; a quadratic rule takes tens of seconds at this length.
    expect(performance.now() - start).toBeLessThan(3000);
  }, 120_000);
});

describe('database rows and lines that hold a web token', () => {
  const both = (text: string) => [report([text]).stdout, errorLines([entry(text), failed(FILE), ' Test Files  1 failed (1)']).join('\n')];

  it.each([
    ['a token as the first cookie value', `cookie: ${jwt}; theme=afterjwtword`, 'afterjwtword'],
    ['a token as the first column of a key', `Key (token, code)=(${jwt}, secondcolword) already exists.`, 'secondcolword'],
    ['a failing row', 'DETAIL:  Failing row contains (12, rowvalueword, null, otherword).', 'rowvalueword'],
    ['a failing row that starts with a token', `Failing row contains (${jwt}, secondrowword).`, 'secondrowword'],
    ['a key value with no closing bracket', 'Key (email_address)=(cutoffvalueword, more', 'cutoffvalueword'],
  ])('masks every value after %s', (_what, text, value) => {
    for (const out of both(text)) {
      expect(out).toContain('[masked]');
      expect(out).not.toContain(value);
      expect(out).not.toContain(jwt);
    }
  });
});

describe('a failed test\'s excerpt', () => {
  it('lets no planted token through and keeps the failing test\'s name', () => {
    const work = workDir(['⎯⎯⎯ Failed Tests 1 ⎯⎯⎯', ' FAIL  tests/integration/b.int.test.ts > pays on the Basic Salary > run 3',
      `AssertionError: ${PLANTED_TEXT}`, ' Test Files  1 failed (1)']);
    const out = spawnSync('bash', ['-c', 'source "$1"; report_shard_results "$2" 1', 'bash', REPORT, work], { encoding: 'utf8', cwd: process.cwd() }).stdout;
    expect(out).toContain(' FAIL  tests/integration/b.int.test.ts > pays on the Basic Salary > run 3');
    expect(out).toContain('AssertionError: ');
    for (const secret of PLANTED) expect(out, secret).not.toContain(secret);
  });
});
