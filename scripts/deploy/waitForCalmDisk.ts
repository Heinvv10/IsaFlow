/**
 * bun scripts/deploy/waitForCalmDisk.ts <dir on the disk to watch>
 * Exits 0 only when the disk is calm in time (scripts/lib/calmDisk.ts). deploy.sh stops before its migrations on any other code.
 * No import.meta.main guard, so a runtime that lacks it cannot skip the wait and exit 0.
 */
import { fileURLToPath } from 'url';
import { measureApart, waitForCalm } from '../lib/calmDisk';

const calm = await waitForCalm(process.env.MIGRATE_WHEN_CALM_BEFORE ?? '', {
  measure: () => measureApart(fileURLToPath(new URL('./measureDisk.ts', import.meta.url)), process.argv[2] ?? ''),
  now: Date.now,
  sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  log: (line) => process.stdout.write(`${line}\n`),
});
if (!calm) process.stdout.write('Stopped before the migrations: nothing was changed, and the live version keeps serving.\n');
process.exit(calm ? 0 : 1);
