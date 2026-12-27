/**
 * THE HOSTED BROWSER INSTALL'S RETRY, RUN FOR REAL.
 *
 * `timeout` ends a stalled `playwright install --with-deps`, but not the root
 * apt-get it started through sudo, which keeps the apt/dpkg locks. A retry that
 * does not wait for them dies on `dpkg --configure -a` before the second try.
 * The step's shell block is read from ci.yml and run with `bash -e`, as Actions
 * runs it, against fake bunx, timeout, sudo, dpkg, fuser and sleep on PATH: no
 * real waiting, apt or root. A fake lock lasts a number of fake sleeps.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterAll, describe, expect, it } from 'vitest';

type Workflow = { jobs: Record<string, { steps?: Array<{ run?: string }> }> };
const WORKFLOW = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as Workflow;
const COPIES = Object.values(WORKFLOW.jobs)
  .flatMap((job) => job.steps ?? [])
  .map((step) => step.run ?? '')
  .filter((run) => run.includes('playwright install --with-deps'));

/** `bunx` outcome per try: ok, fail, or a stall that leaves apt holding $LOCK for $TICKS sleeps. */
const FAKES: Record<string, string> = {
  bunx: `
n=$(( $(grep -c '^bunx' "$STATE/events" 2>/dev/null) + 1 ))
if [ "$n" = 1 ]; then outcome=$TRY1; else outcome=$TRY2; fi
echo "bunx $outcome" >> "$STATE/events"
case "$outcome" in
  stall) if [ -n "$LOCK" ]; then echo "$TICKS" > "$STATE/$LOCK.lock"; fi; exit 124 ;;
  ok) if [ -e "$STATE/dpkg.lock" ] || [ -e "$STATE/lists.lock" ]; then exit 100; fi; exit 0 ;;
  *) exit 1 ;;
esac`,
  timeout: `echo "$1" >> "$STATE/limits"; shift; exec "$@"`,
  sudo: `exec "$@"`,
  dpkg: `
if [ -e "$STATE/dpkg.lock" ]; then echo 'dpkg locked' >> "$STATE/events"; exit 2; fi
if [ -n "$DPKG_BROKEN" ]; then echo 'dpkg broken' >> "$STATE/events"; exit 1; fi
echo 'dpkg repaired' >> "$STATE/events"`,
  fuser: `[ -e "$STATE/lists.lock" ]`,
  sleep: `
echo "$1" >> "$STATE/sleeps"
for f in "$STATE"/*.lock; do
  [ -e "$f" ] || continue
  left=$(cat "$f")
  [ "$left" = forever ] && continue
  if [ "$left" -le 1 ]; then rm "$f"; else echo $(( left - 1 )) > "$f"; fi
done`,
};

const made: string[] = [];
afterAll(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function run(env: { TRY1: string; TRY2?: string; LOCK?: 'dpkg' | 'lists'; TICKS?: string; DPKG_BROKEN?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'isaflow-pw-retry-'));
  made.push(dir);
  for (const [name, body] of Object.entries(FAKES)) {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const r = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', COPIES[0] as string], {
    env: { NODE_ENV: 'test', PATH: `${dir}:/usr/bin:/bin`, STATE: dir, TRY2: 'ok', LOCK: '', TICKS: '', DPKG_BROKEN: '', ...env },
    encoding: 'utf8',
    timeout: 8000,
  });
  const lines = (file: string): string[] =>
    existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8').trim().split('\n') : [];
  return { status: r.status, out: r.stdout, events: lines('events'), sleeps: lines('sleeps'), limits: lines('limits') };
}

const tries = (events: string[]): number => events.filter((e) => e.startsWith('bunx')).length;

describe('the hosted playwright install step', () => {
  it('is the same block in every job that has it', () => {
    expect(COPIES).toHaveLength(3);
    expect(new Set(COPIES).size).toBe(1);
  });

  it('installs once when the first try succeeds', () => {
    const r = run({ TRY1: 'ok' });
    expect(r.status).toBe(0);
    expect(r.events).toEqual(['bunx ok']);
    expect(r.sleeps).toEqual([]);
    expect(r.limits).toEqual(['900']);
  });

  it('waits for the leftover apt-get to free the dpkg lock, repairs, then really retries', () => {
    const r = run({ TRY1: 'stall', LOCK: 'dpkg', TICKS: '3' });
    expect(r.status).toBe(0);
    expect(r.events).toEqual(['bunx stall', 'dpkg locked', 'dpkg locked', 'dpkg locked', 'dpkg repaired', 'bunx ok']);
    expect(r.sleeps).toEqual(['10', '10', '10']);
    expect(r.limits).toEqual(['900', '900']);
  });

  it('also waits when the leftover is still in apt-get update (lists lock only, dpkg free)', () => {
    const r = run({ TRY1: 'stall', LOCK: 'lists', TICKS: '2' });
    expect(r.status).toBe(0);
    expect(r.events).toEqual(['bunx stall', 'dpkg repaired', 'bunx ok']);
    expect(r.sleeps).toEqual(['10', '10']);
  });

  it.each(['dpkg', 'lists'] as const)('gives up after a bounded wait when the %s lock is never freed', (lock) => {
    const r = run({ TRY1: 'stall', LOCK: lock, TICKS: 'forever' });
    expect(r.status).toBe(1);
    expect(tries(r.events)).toBe(1);
    expect(r.sleeps).toHaveLength(29);
    expect(r.out).toContain('::error::apt/dpkg still locked');
  });

  it('does not take a failing dpkg repair for success', () => {
    const r = run({ TRY1: 'fail', DPKG_BROKEN: '1' });
    expect(r.status).toBe(1);
    expect(tries(r.events)).toBe(1);
    expect(r.out).toContain('::error::');
  });

  it.each(['stall', 'fail'])('fails when both tries %s', (outcome) => {
    const r = run({ TRY1: outcome, TRY2: outcome });
    expect(r.status).toBe(1);
    expect(tries(r.events)).toBe(2);
  });
});
