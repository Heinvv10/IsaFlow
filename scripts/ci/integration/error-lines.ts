/**
 * error-lines — a failed database's error-level server log lines, for the report (report.sh). The bounded log tail
 * loses them when much is logged after the failure, and the job uploads nothing.
 *
 *   bun scripts/ci/integration/error-lines.ts <database log>
 *
 * The CI log is public, so this is narrow: only `"level":"error"` entries of the server's logger, only their
 * component, message, error text, error code and constraint (no other data, no stack), masked (mask.ts), and capped
 * in number here and in width by report.sh.
 *
 * A line belongs to the file whose result line vitest writes next (files run one at a time), so what is printed is
 * what was logged while a failing file ran. When no file is marked failed, or the run was cut short, the last lines
 * of what no result line claimed (or else of the whole log) are printed.
 */
import { readFileSync } from 'node:fs';
import { printableLine } from './mask';
import { resultLine } from './resultLines';

const PER_FILE = 30;
const TOTAL = 100;
const START = '{"level":"error"';

/** One printable line of an entry, or null when the text is not one readable entry. */
function printable(raw: string): string | null {
  type Fields = { message?: unknown; code?: unknown; constraint?: unknown; error?: unknown; err?: unknown };
  let entry: { message?: unknown; timestamp?: unknown; component?: unknown; data?: Fields };
  try {
    entry = JSON.parse(raw.slice(0, raw.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
  const data: Fields = entry.data ?? {};
  const inner = [data.error, data.err].find((e) => e !== undefined);
  const error: Fields = typeof inner === 'object' && inner !== null ? inner : { message: inner };
  const code = String(error.code ?? data.code ?? '');
  const constraint = String(error.constraint ?? data.constraint ?? '');
  const parts = [
    `${String(entry.timestamp ?? '')} [${String(entry.component ?? '')}] ${String(entry.message ?? '')}`,
    ...[data.message, error.message].filter((v): v is string => typeof v === 'string'),
    ...(/^[A-Z0-9_]{2,40}$/.test(code) ? [`code=${code}`] : []),
    ...(/^[a-z0-9_]{1,59}_(key|pkey|fkey|check|excl|idx)$/.test(constraint) ? [`constraint=${constraint}`] : []),
  ];
  // One line: every line is printed behind a prefix.
  return printableLine(parts.join(' | '));
}

const log = process.argv[2];
if (!log) {
  process.stderr.write('usage: error-lines.ts <database log>\n');
  process.exit(2);
}
const text = readFileSync(log, 'utf8');
const all: string[] = [];
let open: string[] = [];
const out: string[] = [];
let unreadable = 0;
for (const line of text.split('\n')) {
  const at = line.indexOf(START);
  if (at !== -1) {
    const shown = printable(line.slice(at));
    if (shown === null) unreadable += 1;
    else { open.push(shown); all.push(shown); }
    continue;
  }
  const result = resultLine(line);
  if (!result) continue;
  if (result.mark === '❯' || result.mark === '×') {
    for (const shown of open.slice(-PER_FILE)) out.push(`  error-line ${result.file} | ${shown}`);
  }
  open = [];
}
const finished = /^\s*Test Files\s/m.test(text);
const rest = !finished && open.length > 0 ? open : out.length === 0 ? all : [];
for (const shown of rest.slice(-PER_FILE)) out.push(`  error-line (no failing file claims it) | ${shown}`);

const lines = out.slice(-TOTAL);
if (lines.length === 0) lines.push('  (no error-level line)');
if (out.length > lines.length) lines.unshift(`  (${out.length - lines.length} earlier lines not printed)`);
if (unreadable > 0) lines.push(`  (${unreadable} error entries could not be read and are not printed)`);
process.stdout.write(`${lines.join('\n')}\n`);
