/**
 * The optional wait for a calm disk before a release's migrations. The loop runs on a clock of its own; the scripts run
 * under bun; and the REAL lines of deploy.sh, from the end of the build to the end of the switch, run under bash against
 * the blue/green scratch box, with only the migrations and the verification stubbed (deploy.sh itself would deploy production).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DiskHangs, isCalm, waitForCalm, type Reading } from '../../../scripts/lib/calmDisk';
import { Box, LIB } from './blueGreenHarness';

const root = process.cwd();
const bun = execFileSync('bash', ['-c', 'command -v bun'], { encoding: 'utf8' }).trim();
const dir = mkdtempSync(join(tmpdir(), 'calm-disk-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CALM: Reading = { median: 4, p95: 8, load: 10 };
const BUSY: Reading = { median: 9, p95: 29, load: 15 };

/** Runs the wait from 17:50:00 Johannesburg time; reading i is `at(i)` (it may throw) and takes `takes` ms. */
async function wait(at: (i: number) => Reading, before = '23:59', takes = 0, stall = (_sleep: number) => 0) {
  const start = Date.parse('2026-01-05T17:50:00+02:00');
  let t = start;
  let readings = 0, sleeps = 0;
  const log: string[] = [];
  const ok = await waitForCalm(before, {
    measure: async () => { t += takes; return at(readings++); },
    now: () => t, sleep: async (ms) => { t += ms + stall(sleeps++); }, log: (l) => log.push(l),
  });
  return { ok, seconds: (t - start) / 1000, readings, log: log.join('\n') };
}

describe('isCalm', () => {
  it('needs the median and the 95th percentile below their limits', () => {
    expect(isCalm({ median: 7.9, p95: 14.9, load: 10 })).toBe(true);
    for (const r of [{ ...CALM, median: 8 }, { ...CALM, p95: 15 }, { ...CALM, median: NaN }]) expect(isCalm(r)).toBe(false);
  });
});

describe('waitForCalm', () => {
  it('calm at once: goes on after three readings, 20 s, and logs the start, every reading and the result', async () => {
    const r = await wait(() => CALM);
    expect(r).toMatchObject({ ok: true, readings: 3, seconds: 20 });
    expect(r.log.split('\n')).toEqual([
      'Waiting for a calm disk before the migrations (at most 5 minutes, and before 23:59)...',
      '  17:50 flush median 4.0 ms, p95 8.0 ms, load 10.0: calm 1 of 3',
      '  17:50 flush median 4.0 ms, p95 8.0 ms, load 10.0: calm 2 of 3',
      '  17:50 flush median 4.0 ms, p95 8.0 ms, load 10.0: calm 3 of 3',
      'The disk is calm: the migrations may start',
    ]);
  });

  it('high load, calm disk: goes on, and the log shows the load', async () => {
    const r = await wait(() => ({ ...CALM, load: 56 }));
    expect(r).toMatchObject({ ok: true, readings: 3 });
    expect(r.log).toContain('load 56.0: calm 3 of 3');
  });

  it('calm after a while: a busy reading starts the count again', async () => {
    const seen = [BUSY, CALM, CALM, BUSY, CALM, CALM, CALM];
    expect(await wait((i) => seen[i]!)).toMatchObject({ ok: true, readings: 7, seconds: 60 });
  });

  it('never calm: stops within 5 minutes, however slow the last reading is', async () => {
    const r = await wait(() => BUSY);
    expect(r).toMatchObject({ ok: false, readings: 29, seconds: 280 });
    expect(r.log).toContain('not calm within 5 minutes');
    for (const takes of [1, 7_000, 13_000, 20_000]) {
      const slow = await wait(() => BUSY, '23:59', takes);
      expect(slow.ok).toBe(false);
      expect(slow.seconds).toBeGreaterThan(260);
      expect(slow.seconds).toBeLessThanOrEqual(300);
    }
  });

  it('calm readings do not count once the 5 minutes are over', async () => {
    // Calm at 0:00 and 0:10; the next reading comes after a stall.
    expect(await wait(() => CALM, '23:59', 0, (i) => (i === 1 ? 280_000 : 0))).toMatchObject({ ok: true, seconds: 300 });
    const r = await wait(() => CALM, '23:59', 0, (i) => (i === 1 ? 280_001 : 0));
    expect(r).toMatchObject({ ok: false, readings: 3 });
    expect(r.log).toContain('more than 5 minutes have passed');
  });

  it('a reading that fails counts as not calm, and the count starts again', async () => {
    const broken = () => { throw new Error('EIO'); };
    expect((await wait(broken)).ok).toBe(false);
    const r = await wait((i) => (i === 2 ? broken() : CALM));
    expect(r).toMatchObject({ ok: true, readings: 6 });
    expect(r.log).toContain('could not measure the disk, counts as not calm: EIO');
  });

  it('a disk that hangs stops it at once', async () => {
    const r = await wait(() => { throw new DiskHangs('no answer in 20 s'); });
    expect(r).toMatchObject({ ok: false, readings: 1 });
    expect(r.log).toContain('ERROR: the disk hangs: no answer in 20 s');
  });

  it('does not go on at or after the latest time, however calm', async () => {
    expect(await wait(() => CALM, '17:51')).toMatchObject({ ok: true });
    expect(await wait(() => CALM, '17:50')).toMatchObject({ ok: false, readings: 1 });
    expect(await wait(() => CALM, '09:00')).toMatchObject({ ok: false, readings: 1 });
    // The third calm reading ends at 17:51:05.
    expect(await wait(() => CALM, '17:51', 15_000)).toMatchObject({ ok: false, readings: 3 });
  });

  it.each(['', '1', 'yes', '17:5', '24:00', '17:60', '17:55 '])('refuses "%s" as a time without measuring', async (before) => {
    expect(await wait(() => CALM, before)).toMatchObject({ ok: false, readings: 0 });
  });
});

describe('measureDisk.ts', () => {
  const measure = (d: string) => spawnSync(bun, [join(root, 'scripts/deploy/measureDisk.ts'), d], { encoding: 'utf8' });

  it('measures for real and leaves no file', () => {
    const r = measure(dir);
    const { median, p95 } = JSON.parse(r.stdout) as Reading;
    expect(median).toBeGreaterThan(0);
    expect(p95).toBeGreaterThanOrEqual(median);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('fails with the reason when it cannot write', () => {
    expect(measure(join(dir, 'missing'))).toMatchObject({ status: 1, stdout: expect.stringContaining('ENOENT') });
  });

  it('killed between two flushes: no file, neither before nor after', async () => {
    const at = mkdtempSync(join(tmpdir(), 'calm-disk-kill-'));
    try {
      const src = readFileSync(join(root, 'scripts/lib/calmDisk.ts'), 'utf8');
      const flush = 'fdatasyncSync(fd);\n';
      expect(src.split(flush)).toHaveLength(2);
      mkdirSync(join(at, 'lib')); mkdirSync(join(at, 'deploy')); mkdirSync(join(at, 'disk'));
      writeFileSync(join(at, 'lib/calmDisk.ts'), src.replace(flush, `${flush}process.stdout.write('flushed'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n`));
      copyFileSync(join(root, 'scripts/deploy/measureDisk.ts'), join(at, 'deploy/measureDisk.ts'));
      const child = spawn(bun, [join(at, 'deploy/measureDisk.ts'), join(at, 'disk')], { stdio: ['ignore', 'pipe', 'ignore'] });
      const ended = new Promise((done) => { child.on('exit', (_code, signal) => done(signal)); });
      expect(String(await new Promise((got) => { child.stdout.once('data', got); }))).toBe('flushed');
      const during = readdirSync(join(at, 'disk'));
      child.kill('SIGKILL');
      expect({ during, signal: await ended, after: readdirSync(join(at, 'disk')) }).toEqual({ during: [], signal: 'SIGKILL', after: [] });
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  });
});

describe('deploy.sh from the end of the build to the switch', () => {
  let b: Box;
  beforeEach(() => { b = new Box(); });
  afterEach(() => b.dispose());

  const lines = readFileSync(join(root, 'scripts', 'deploy.sh'), 'utf8').split('\n');
  const from = lines.findIndex((l) => l.startsWith('echo "Build integrity OK'));
  const to = lines.indexOf('echo "=== Deploy complete ==="');
  const on = lines.findIndex((l) => l.includes('/scripts/deploy/waitForCalmDisk.ts')) - 1; // its `if`
  const off = lines.indexOf('fi', on);
  const WITH = lines.slice(from, to + 1), WITHOUT = [...lines.slice(from, on), ...lines.slice(off + 1, to + 1)];

  /** What the measuring process does; each stands in for scripts/deploy/measureDisk.ts in the release's worktree. */
  const say = (r: Reading) => `process.stdout.write(${JSON.stringify(JSON.stringify(r))});`;
  const MEASURES = {
    calm: say(CALM),
    busy: say(BUSY),
    'calm after a while': `import { appendFileSync, readFileSync } from 'fs'; const f = process.env.HOME + '/readings'; appendFileSync(f, 'x');
      if (readFileSync(f, 'utf8').length < 4) { ${say(BUSY)} } else { ${say(CALM)} }`,
    'calm at 08:00': `import { writeFileSync } from 'fs'; writeFileSync(process.env.HOME + '/hour', '08'); ${say(CALM)}`,
    broken: `process.stdout.write('EIO: i/o error'); process.exitCode = 1;`,
    // Ignores a normal signal, blocks, and has a child of its own that outlives a SIGKILL and keeps the output open.
    hangs: `import { spawn } from 'child_process'; import { writeFileSync } from 'fs'; process.on('SIGTERM', () => {});
      const c = spawn('sleep', ['120'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true }); writeFileSync(process.env.HOME + '/pid-hangs', String(c.pid));
      writeFileSync(process.env.HOME + '/measuring', String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
  };

  /** Everything users or a later deploy can see: live and idle folders, markers, nginx's upstream, the recorded SHA. */
  const state = () => {
    const files: Record<string, string> = {};
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else files[p.slice(b.root.length)] = readFileSync(p, 'utf8'); } };
    for (const d of ['rel', 'conf.d', 'envhome']) walk(b.path(d));
    return { files, unit: readFileSync(b.env.BG_UNIT_FILE!, 'utf8'), static: existsSync(b.path('static')), calls: b.calls() };
  };

  async function release(measure: keyof typeof MEASURES, before?: string, block = WITH, marker?: string, pending = '(none)') {
    const [A, B, front] = [await b.colour(), await b.colour(), await b.front()];
    Object.assign(b.env, { BG_PORTS: `${A} ${B}`, BG_FRONT_URL: `http://127.0.0.1:${front}`, BG_PUBLIC_HEALTH: `http://127.0.0.1:${front}/api/health` });
    b.upstream(A);
    b.release(A, 'live-sha');
    b.release(B, 'old-sha', marker);
    writeFileSync(b.env.BG_UNIT_FILE!, '# unit before');
    writeFileSync(b.path('envhome', '.env.local'), '');
    // A Monday, 20:00 unless the case writes another hour.
    b.stub('date', `case "$*" in +%u) echo 1 ;; +%H) cat "${b.path('hour')}" 2>/dev/null || echo 20 ;; *) exec /bin/date "$@" ;; esac`);
    // The release's worktree: the real step with a clock that starts at 17:50 and short times (never calm
    // ends after 1 s, a hang after 2 s), and the measuring process of this case.
    const [reading, limit] = measure === 'hangs' ? [2_000, 60_000] : measure === 'busy' || measure === 'broken' ? [30_000, 31_000] : [30_000, 60_000];
    const repo = b.build('N1', ['chunks/n.js']);
    mkdirSync(join(repo, 'scripts/lib')); mkdirSync(join(repo, 'scripts/deploy'));
    let step = readFileSync(join(root, 'scripts/lib/calmDisk.ts'), 'utf8');
    for (const [real, short] of [['EVERY_MS = 10_000', 'EVERY_MS = 50'], ['READING_MS = 20_000', `READING_MS = ${reading}`], ['LIMIT_MS = 300_000', `LIMIT_MS = ${limit}`]] as const) {
      expect(step.split(real)).toHaveLength(2);
      step = step.replace(real, short);
    }
    writeFileSync(join(repo, 'scripts/lib/calmDisk.ts'), step);
    const script = readFileSync(join(root, 'scripts/deploy/waitForCalmDisk.ts'), 'utf8');
    expect(script.split('now: Date.now,')).toHaveLength(2);
    writeFileSync(join(repo, 'scripts/deploy/waitForCalmDisk.ts'), script.replace('now: Date.now,', `now: () => Date.now() + ${Date.parse('2026-01-05T17:50:00+02:00') - Date.now()},`));
    writeFileSync(join(repo, 'scripts/deploy/measureDisk.ts'), MEASURES[measure]);
    writeFileSync(join(repo, 'scripts/verify-deploy.sh'), 'echo VERIFIED');
    b.stub('bun', `[ "$2" = --dry-run ] && { echo "  toApply: ${pending}"; exit 0; }
case "$1" in
  */waitForCalmDisk.ts) [ -e /dev/fd/9 ] && echo FD9-OPEN; exec "${bun}" "$@" ;;
  */apply-migrations.ts) echo MIGRATED ;;
  */audit-schema-drift.ts | */check-app-login-roles.ts) echo "\${1##*/}" ;;
  *) exit 99 ;;
esac`);
    const old = state(), start = Date.now();
    // Output to a file, as the automatic release does: a process left behind must not keep the caller waiting.
    const r = spawnSync('bash', ['-c', `{ set -e
. "${LIB}"
BUN="${b.path('bin', 'bun')}" REPO_DIR="${repo}" DEPLOY_DIR="${b.path('envhome')}" GIT_SHA=new-sha MANIFEST_ENTRIES=1000
sudo() { "$@"; }; owner_database_url_for() { echo stub; }
exec 9>"${b.path('deploy.lock')}"
${block.join('\n')}
} > "${b.path('deploy.log')}" 2>&1`], { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...b.env, ...(before === undefined ? {} : { MIGRATE_WHEN_CALM_BEFORE: before }) } as unknown as NodeJS.ProcessEnv });
    const out = readFileSync(b.path('deploy.log'), 'utf8').replaceAll(b.root, 'BOX').replaceAll(String(A), 'LIVE').replaceAll(String(B), 'IDLE');
    return { status: r.status, out, ms: Date.now() - start, migrated: out.includes('MIGRATED'), live: b.live() === `[${A}]` ? 'old' : b.live() === `[${B}]` ? 'new' : 'none', marker: b.marker(B), old, now: state() };
  }
  /** Whether the process was gone; ends it if it was not. */
  const killed = (pid: number) => { try { process.kill(pid, 'SIGKILL'); return false; } catch { return true; } };
  const RELEASED = { status: 0, migrated: true, live: 'new', marker: null };

  it('finds the step', () => {
    expect([from > -1, from < on, on < off, off < to]).toEqual([true, true, true, true]);
    expect(WITH.length - WITHOUT.length).toBe(3);
  });

  it('off: does and prints exactly what deploy.sh does without the step', async () => {
    const unset = await release('hangs');
    b.dispose(); b = new Box();
    const without = await release('hangs', undefined, WITHOUT);
    expect(unset).toMatchObject(RELEASED);
    expect(unset.out).toBe(without.out);
    b.dispose(); b = new Box();
    expect((await release('hangs', '')).out).toBe(without.out);
  }, 60_000);

  it.each(['calm', 'calm after a while'] as const)('on, %s: waits, then migrates, verifies and switches', async (measure) => {
    const r = await release(measure, '18:30');
    expect(r).toMatchObject(RELEASED);
    const at = ['calm 3 of 3', 'Running database migrations...', 'MIGRATED', 'VERIFIED', '=== Deploy complete ==='].map((s) => r.out.indexOf(s));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(r.out.includes('not calm')).toBe(measure !== 'calm');
    expect(r.out).not.toContain('FD9-OPEN'); // a measuring process left behind must not keep the deploy lock
  }, 30_000);

  it('business hours begin during the wait: a pending migration is still refused', async () => {
    const r = await release('calm at 08:00', '18:30', WITH, undefined, '0001_x.sql');
    expect(r).toMatchObject({ status: 1, migrated: false, live: 'old', marker: null });
    expect(r.now).toEqual(r.old);
    expect(r.out).toContain('The disk is calm: the migrations may start');
    expect(r.out).toContain('ERROR: pending migrations (0001_x.sql)');
    b.dispose(); b = new Box();
    expect(await release('calm', '18:30', WITH, undefined, '0001_x.sql')).toMatchObject(RELEASED); // after hours
  }, 30_000);

  it.each([
    ['never calm', 'busy', '18:30', 'the disk was not calm within'],
    ['a measurement that fails', 'broken', '18:30', 'counts as not calm: EIO'],
    ['a measurement that hangs', 'hangs', '18:30', 'the disk hangs'],
    ['a time that has passed', 'calm', '17:50', 'it is 17:50 or later'],
    ['a setting that is no time', 'calm', 'soon', 'must be a time as HH:MM'],
  ] as const)('on, %s: stops within the limit, nothing migrated, both colours as they were', async (_name, measure, before, why) => {
    for (const marker of [undefined, 'old-sha: VERIFICATION FAILED']) {
      const r = await release(measure, before, WITH, marker);
      expect(r).toMatchObject({ status: 1, migrated: false, live: 'old', marker: marker ?? null });
      expect(r.now).toEqual(r.old);
      expect(r.ms).toBeLessThan(20_000); // the process left behind lives for 120 s
      expect(r.out).toContain(why);
      expect(r.out).toContain('Stopped before the migrations: nothing was changed, and the live version keeps serving.');
      expect(r.out).not.toContain('Running database migrations');
      if (measure === 'hangs') expect(killed(Number(readFileSync(b.path('measuring'), 'utf8')))).toBe(true);
      b.dispose(); b = new Box();
    }
  }, 60_000);
});
