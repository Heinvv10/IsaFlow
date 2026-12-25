/**
 * mask-log — stdin to stdout, every line masked (mask.ts): the filter for the failed shard's log tail (report.sh).
 * It writes once, after the whole input is masked, and report.sh prints it only when this ends well.
 */
import { readFileSync } from 'node:fs';
import { printableLine } from './mask';

process.stdout.write(readFileSync(0, 'utf8').split('\n').map(printableLine).join('\n'));
