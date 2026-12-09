/**
 * The box-wide CI slot cap (scripts/ci/ci-slot.sh, taken by run-ci.sh before
 * its first gate). The REAL run-ci.sh runs, group prepush, with `bun` replaced
 * by a stub: a run given HOLD=<path> touches <path>.started at its first gate
 * (`bun run type-check`) and then holds there, slot and all, until <path>.go
 * exists. Every case uses its own temp CI_SLOT_DIR, never the real slots.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'ci-slot-'));
const bin = join(dir, 'bin');
mkdirSync(bin);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(join(bin, 'bun'), [
  '#!/bin/bash',
  'if [ "$*" = "run type-check" ] && [ -n "${HOLD:-}" ]; then',
  '  h=$HOLD',
  // NEST=1: a run-ci.sh started from inside this holder, as a test that spawns run-ci.sh is.
  '  if [ -n "${NEST:-}" ]; then HOLD= NEST= bash scripts/ci/run-ci.sh prepush > "$h.nested" 2>&1 || exit 1; fi',
  '  : > "$h.started"',
  '  while [ ! -e "$h.go" ]; do sleep 0.1; done',
  'fi',
  'exit 0',
  '',
].join('\n'));
chmodSync(join(bin, 'bun'), 0o755);

// The job's own GITHUB_*/CI_* variables and a parent run's ISAFLOW_CI_SLOT
// (this file runs inside `bun run ci`) are dropped: each case sets what it names.
const inherited = (k: string) =>
  /^(GIT_|GITHUB_|RUNNER_|ACTIONS_|CI_)/.test(k) || k === 'CI' || k === 'ISAFLOW_CI_SLOT';
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !inherited(k)));
let caseNo = 0;
function caseDir(): string {
  const d = join(dir, `case-${++caseNo}`);
  mkdirSync(d);
  return d;
}
const envFor = (slots: string, env: Record<string, string>) => ({
  ...baseEnv, PATH: `${bin}:${process.env.PATH}`, AGENT_RUN_BIN: join(dir, 'absent'),
  CI_SLOT_DIR: slots, CI_SLOT_WAIT_SECS: '1', ...env,
});

interface Run { child: ChildProcess; hold: string; out: () => string; done: Promise<number | null> }
const live: ChildProcess[] = [];
afterEach(() => {
  for (const c of live.splice(0)) {
    try { process.kill(-(c.pid as number), 'SIGKILL'); } catch { /* group already gone */ }
  }
});

function start(cd: string, name: string, slots: string, env: Record<string, string> = {}): Run {
  const hold = join(cd, name);
  const child = spawn('/bin/bash', ['scripts/ci/run-ci.sh', 'prepush'], {
    cwd: process.cwd(), detached: true, env: envFor(slots, { HOLD: hold, ...env }),
  });
  live.push(child);
  let out = '';
  child.stdout?.on('data', (b: Buffer) => { out += b.toString(); });
  child.stderr?.on('data', (b: Buffer) => { out += b.toString(); });
  const done = new Promise<number | null>((res) => child.on('close', (code) => res(code)));
  return { child, hold, out: () => out, done };
}

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const started = (r: Run) => existsSync(`${r.hold}.started`);
const release = (r: Run) => writeFileSync(`${r.hold}.go`, '');
const waits = (out: string) => (out.match(/waiting for CI slot \(\d+ busy/g) ?? []).length;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('run-ci.sh: box-wide CI slots', () => {
  it('a 4th concurrent run waits (default 3 slots), says so every interval, and starts when a slot frees', async () => {
    const cd = caseDir();
    const slots = join(cd, 'slots');
    const holders = ['a', 'b', 'c'].map((n) => start(cd, n, slots));
    await until('3 holders at their first gate', () => holders.every(started));
    const d = start(cd, 'd', slots);
    await until('the 4th run waiting', () => /waiting for CI slot \(3 busy/.test(d.out()));
    await sleep(2500);
    expect(started(d)).toBe(false);
    expect(waits(d.out())).toBeGreaterThanOrEqual(2);
    release(holders[0]);
    expect(await holders[0].done).toBe(0);
    await until('the 4th run starting', () => started(d));
    for (const r of [...holders.slice(1), d]) release(r);
    expect(await Promise.all([holders[1].done, holders[2].done, d.done])).toEqual([0, 0, 0]);
    const slotOf = (r: Run) => /\[ci\] CI slot: took slot (\d) of 3/.exec(r.out())?.[1];
    expect(slotOf(d)).toBe(slotOf(holders[0]));
    expect(new Set(holders.map(slotOf))).toEqual(new Set(['1', '2', '3']));
    // Shared with other local users: dir 1777, files 0666.
    expect((spawnSync('stat', ['-c', '%a', slots, join(slots, 'slot-1')], { encoding: 'utf8' }).stdout).split('\n'))
      .toEqual(['1777', '666', '']);
  }, 40_000);

  it.each([
    ['GITHUB_ACTIONS=true', { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request' }],
    ['CI_RELEASE=1', { CI_RELEASE: '1' }],
    ['CI_NO_SLOTS=1', { CI_NO_SLOTS: '1' }],
  ])('%s skips the cap while every slot is busy', async (why, env) => {
    const cd = caseDir();
    const slots = join(cd, 'slots');
    const holder = start(cd, 'holder', slots, { CI_SLOTS: '1' });
    await until('the holder at its first gate', () => started(holder));
    const r = spawnSync('/bin/bash', ['scripts/ci/run-ci.sh', 'prepush'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 20_000, env: envFor(slots, { CI_SLOTS: '1', ...env }),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`[ci] CI slot: none taken, ${why}`);
    expect(waits(r.stdout)).toBe(0);
    // Control: the same run without the flag waits on that slot.
    const control = spawnSync('/bin/bash', ['scripts/ci/run-ci.sh', 'prepush'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 3_000, killSignal: 'SIGKILL', env: envFor(slots, { CI_SLOTS: '1' }),
    });
    expect(control.status).toBeNull();
    expect(waits(control.stdout)).toBeGreaterThanOrEqual(1);
    release(holder);
    expect(await holder.done).toBe(0);
  }, 40_000);

  it('deploy.sh sets CI_RELEASE=1 on its own `bun run ci`, and nothing else under scripts/ or .github/ sets it', () => {
    const deploy = readFileSync('scripts/deploy.sh', 'utf8');
    expect(deploy).toMatch(/^\s*CI_RELEASE=1 \$BUN run ci$/m);
    expect(deploy).not.toMatch(/^\s*\$BUN run ci\b/m);
    const setters = spawnSync('grep', ['-rlE', 'CI_RELEASE=1', 'scripts', '.github'], { encoding: 'utf8' }).stdout
      .split('\n').filter(Boolean).sort();
    expect(setters).toEqual(['scripts/ci/ci-slot.sh', 'scripts/ci/run-ci.sh', 'scripts/deploy.sh']);
  });

  it('a SIGKILLed run frees its slot', async () => {
    const cd = caseDir();
    const slots = join(cd, 'slots');
    const a = start(cd, 'a', slots, { CI_SLOTS: '1' });
    await until('a at its first gate', () => started(a));
    const b = start(cd, 'b', slots, { CI_SLOTS: '1' });
    await until('b waiting', () => waits(b.out()) >= 1);
    process.kill(-(a.child.pid as number), 'SIGKILL');
    await until('b starting after a was killed', () => started(b), 10_000);
    release(b);
    expect(await b.done).toBe(0);
  }, 40_000);

  it('a gate that outlives its killed run-ci.sh keeps the slot until it exits', async () => {
    const cd = caseDir();
    const slots = join(cd, 'slots');
    const a = start(cd, 'a', slots, { CI_SLOTS: '1' });
    await until('a at its first gate', () => started(a));
    process.kill(a.child.pid as number, 'SIGKILL'); // run-ci.sh only; its `bun` keeps running
    const b = start(cd, 'b', slots, { CI_SLOTS: '1' });
    await until('b waiting', () => waits(b.out()) >= 1);
    await sleep(1500);
    expect(started(b)).toBe(false);
    release(a); // the orphaned gate finishes
    await until('b starting', () => started(b), 10_000);
    release(b);
    expect(await b.done).toBe(0);
  }, 40_000);

  it('a run-ci.sh started inside a holder does not wait on its parent\'s slot', async () => {
    const cd = caseDir();
    const slots = join(cd, 'slots');
    const a = start(cd, 'a', slots, { CI_SLOTS: '1', NEST: '1' });
    await until('a past its nested run', () => started(a), 20_000);
    const nested = readFileSync(`${a.hold}.nested`, 'utf8');
    expect(nested).toContain('[ci] CI slot: none taken, a parent run has it (slot 1/1)');
    expect(nested).toContain('[ci] all checks passed (group: prepush');
    release(a);
    expect(await a.done).toBe(0);
  }, 40_000);

  it('locks a slot file it cannot write (another user\'s 0644 file)', () => {
    const cd = caseDir();
    const slots = join(cd, 'slots');
    mkdirSync(slots);
    writeFileSync(join(slots, 'slot-1'), '');
    chmodSync(join(slots, 'slot-1'), 0o444);
    const r = spawnSync('/bin/bash', ['scripts/ci/run-ci.sh', 'prepush'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 20_000, env: envFor(slots, { CI_SLOTS: '1' }),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[ci] CI slot: took slot 1 of 1');
  });

  it('an unusable slot dir warns and runs without the cap', () => {
    const cd = caseDir();
    writeFileSync(join(cd, 'file'), '');
    const r = spawnSync('/bin/bash', ['scripts/ci/run-ci.sh', 'prepush'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 20_000, env: envFor(join(cd, 'file', 'slots'), {}),
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('running without the box-wide CI slot cap');
    expect(r.stdout).toContain('[ci] all checks passed (group: prepush');
  });
});
