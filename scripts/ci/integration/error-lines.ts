/**
 * error-lines — a failed database's error-level server log lines, for the report (report.sh). The bounded log tail
 * loses them when much is logged after the failure, and the job uploads nothing.
 *
 *   bun scripts/ci/integration/error-lines.ts <database log>
 *
 * The CI log is public, so this is narrow: only `"level":"error"` entries of the server's logger, only their
 * component, message, error text, error code and constraint (no other data, no stack), each masked, and capped
 * in number here and in width by report.sh.
 *
 * A line belongs to the file whose result line vitest writes next (files run one at a time), so what is printed is
 * what was logged while a failing file ran. When no file is marked failed, or the run was cut short, the last lines
 * of what no result line claimed (or else of the whole log) are printed.
 */
import { readFileSync } from 'node:fs';
import { resultLine } from './resultLines';

const PER_FILE = 30;
const TOTAL = 100;
const START = '{"level":"error"';

const MASKS: Array<[RegExp, string]> = [
  [/eyJ[\w-]*\.[\w-]+\.[\w-]*/g, '[masked]'],
  [/\b(bearer|basic)\s+[^\s"']+/gi, '$1 [masked]'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/"']+@/gi, '$1[masked]@'],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]'],
  [/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie)["']?\s*[=:]\s*["']?)[^\s"',&;}]+/gi, '$1[masked]'],
  // Any long run holding a digit: keys, hashes, ids. Constraint and table names have none, or are short.
  [/(?=[A-Za-z+_=-]*\d)[A-Za-z0-9+_=-]{16,}/g, '[masked]'],
];
const mask = (text: string): string => MASKS.reduce((t, [re, to]) => t.replace(re, to), text);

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
    `${String(entry.timestamp ?? '')} [${String(entry.component ?? '')}] ${mask(String(entry.message ?? ''))}`,
    ...[data.message, error.message].filter((v): v is string => typeof v === 'string').map(mask),
    ...(/^[A-Z0-9_]{2,40}$/.test(code) ? [`code=${code}`] : []),
    ...(/^[a-z0-9_]{1,59}_(key|pkey|fkey|check|excl|idx)$/.test(constraint) ? [`constraint=${constraint}`] : []),
  ];
  // One line, and never a GitHub workflow command: every line is printed behind a prefix.
  // eslint-disable-next-line no-control-regex
  return parts.join(' | ').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replaceAll('##[', '## [');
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
