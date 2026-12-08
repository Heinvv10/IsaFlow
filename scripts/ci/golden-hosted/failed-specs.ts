/**
 * Names the red specs of a golden chunk from the Playwright JSON reports its runs wrote (golden-results/*.json,
 * PLAYWRIGHT_JSON_OUTPUT_NAME in playwright-golden.config.ts). One line per red spec, `file:line:col › titles`, or a
 * `global error:` line for a failure outside any spec (setup, config). Reporting only: it never decides pass or fail.
 *
 *   bun scripts/ci/golden-hosted/failed-specs.ts <dir>
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

type Suite = { title?: string; file?: string; specs?: Spec[]; suites?: Suite[] };
type Spec = { title: string; ok?: boolean; file?: string; line?: number; column?: number };
type Report = { suites?: Suite[]; errors?: { message?: string }[] };

const oneLine = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();

function walk(suite: Suite, titles: string[], isRoot: boolean, out: string[]): void {
  // A file's root suite is titled with the file path: leave it out, the location says it.
  const here = isRoot || !suite.title ? titles : [...titles, suite.title];
  for (const spec of suite.specs ?? []) {
    if (spec.ok !== false) continue;
    out.push(oneLine(`${spec.file ?? suite.file ?? '?'}:${spec.line ?? 0}:${spec.column ?? 0} › ${[...here, spec.title].join(' › ')}`));
  }
  for (const child of suite.suites ?? []) walk(child, here, false, out);
}

export function failedSpecs(report: Report): string[] {
  const out: string[] = [];
  for (const root of report.suites ?? []) walk(root, [], true, out);
  for (const e of report.errors ?? []) out.push(`global error: ${oneLine(e.message ?? 'unknown').slice(0, 300)}`);
  return out;
}

export function failedSpecsInDir(dir: string): string[] {
  const names = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const out: string[] = [];
  for (const f of names) {
    try {
      out.push(...failedSpecs(JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Report));
    } catch (e) {
      out.push(`unreadable report ${f}: ${oneLine(String(e)).slice(0, 200)}`);
    }
  }
  return [...new Set(out)];
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) { process.stderr.write('usage: failed-specs.ts <dir>\n'); process.exit(2); }
  process.stdout.write(failedSpecsInDir(dir).join('\n') + '\n');
}
