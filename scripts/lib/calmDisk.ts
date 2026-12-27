/**
 * Optional release step: hold the database migrations until the disk is calm. A build leaves writes behind that can
 * make every commit slow for some seconds. Used by scripts/deploy/waitForCalmDisk.ts and measureDisk.ts.
 */
import { spawn } from 'child_process';
import { closeSync, constants, fdatasyncSync, openSync, writeSync } from 'fs';
import { loadavg } from 'os';

export interface Reading { median: number; p95: number; load: number }
export interface Deps {
  /** Rejects with DiskHangs when the reading takes longer than READING_MS. */
  measure: () => Promise<Reading>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}
export class DiskHangs extends Error {}

export const CALM_IN_A_ROW = 3;
export const EVERY_MS = 10_000;
export const READING_MS = 20_000;
export const LIMIT_MS = 300_000;
const FLUSHES = 30;
const BLOCK = Buffer.alloc(8192, 'x');
/** Linux open(2): a file on the disk of the folder it is given, without a name, so it is gone however the process ends. */
const O_TMPFILE = 0o20200000;

/** Only the disk counts; the load is for the log. NaN is not calm. */
export const isCalm = (r: Reading): boolean => r.median < 8 && r.p95 < 15;

/** 30 writes of 8 kB, each flushed to the disk that holds `dir`, in ms. */
export function measureDisk(dir: string): Omit<Reading, 'load'> {
  const fd = openSync(dir, constants.O_RDWR | O_TMPFILE, 0o600);
  const ms: number[] = [];
  try {
    for (let i = 0; i < FLUSHES; i++) {
      const start = performance.now();
      writeSync(fd, BLOCK, 0, BLOCK.length, i * BLOCK.length);
      fdatasyncSync(fd);
      ms.push(performance.now() - start);
    }
  } finally {
    closeSync(fd);
  }
  ms.sort((a, b) => a - b);
  return { median: ms[Math.floor(FLUSHES * 0.5)]!, p95: ms[Math.floor(FLUSHES * 0.95)]! };
}

/**
 * One reading by a process of its own (`program`, which prints it as JSON). A process that waits for a flush the disk
 * never answers cannot end, not even on SIGKILL, and whoever waits for it hangs too. So at the limit it is killed and
 * left alone: neither its end nor its output is waited for.
 */
export async function measureApart(program: string, dir: string): Promise<Reading> {
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [program, dir], { stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.unref();
      reject(new DiskHangs(`${FLUSHES} small flushes did not finish in ${READING_MS / 1000} s`));
    }, READING_MS);
    child.stdout.on('data', (d) => { text += String(d); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(text); else reject(new Error(text.trim() || `exit ${code}`)); });
  });
  return { ...(JSON.parse(out) as Omit<Reading, 'load'>), load: loadavg()[0]! };
}

const clock = (t: number): string =>
  new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', minute: '2-digit' });

/**
 * True once three readings in a row, 10 s apart, are calm. False when that would take more than 5 minutes, when the clock reaches
 * `before` (HH:MM, Johannesburg, the same day) first, or when the disk hangs. A reading that fails counts as not calm.
 * `before` is for planning, not a safety limit: the migrations start a moment after the last reading, and a day's end is not looked at.
 */
export async function waitForCalm(before: string, { measure, now, sleep, log }: Deps): Promise<boolean> {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(before)) {
    log(`ERROR: MIGRATE_WHEN_CALM_BEFORE must be a time as HH:MM, not "${before}"`);
    return false;
  }
  log(`Waiting for a calm disk before the migrations (at most ${LIMIT_MS / 60_000} minutes, and before ${before})...`);
  const end = now() + LIMIT_MS;
  for (let calm = 0; ;) {
    try {
      const r = await measure();
      calm = isCalm(r) ? calm + 1 : 0;
      log(`  ${clock(now())} flush median ${r.median.toFixed(1)} ms, p95 ${r.p95.toFixed(1)} ms, load ${r.load.toFixed(1)}: ${calm ? `calm ${calm} of ${CALM_IN_A_ROW}` : 'not calm'}`);
    } catch (err) {
      if (err instanceof DiskHangs) { log(`ERROR: the disk hangs: ${err.message}`); return false; }
      calm = 0;
      log(`  ${clock(now())} could not measure the disk, counts as not calm: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (clock(now()) >= before) { log(`ERROR: it is ${before} or later`); return false; }
    // Before success: the process may have stood still between two readings.
    if (now() > end) { log(`ERROR: more than ${LIMIT_MS / 60_000} minutes have passed`); return false; }
    if (calm === CALM_IN_A_ROW) { log('The disk is calm: the migrations may start'); return true; }
    // The next reading, however slow, must end within the limit.
    if (now() + EVERY_MS + READING_MS > end) { log(`ERROR: the disk was not calm within ${LIMIT_MS / 60_000} minutes`); return false; }
    await sleep(EVERY_MS);
  }
}
