/** bun scripts/deploy/measureDisk.ts <dir>: one reading of the disk that holds <dir>, as JSON. Started by waitForCalmDisk.ts. */
import { measureDisk } from '../lib/calmDisk';

try {
  process.stdout.write(JSON.stringify(measureDisk(process.argv[2] ?? '')));
} catch (err) {
  process.stdout.write(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
