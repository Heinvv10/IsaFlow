// Wide tables inside an `overflow-hidden` card were clipped below lg: their right-hand columns (and any Actions column)
// could not be reached at 390px. The card now scrolls sideways below lg (`max-lg:overflow-x-auto`; vertical overflow stays
// hidden and desktop is unchanged). Source census over pages/ and src/: any <table> (not a table-cards card table) whose
// wrapper is directly above it and is `overflow-hidden` must also carry `max-lg:overflow-x-auto`, so a new page cannot
// reintroduce the clipping. (happy-dom has no CSS, so rendered widths are proven in a browser in the PRs, not here.)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Left clipped on purpose: a popover renders inside the table, which an overflow container would change. */
const EXEMPT = new Set(['pages/accounting/practice/tasks/index.tsx']);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsxFiles(p) : p.endsWith('.tsx') ? [p] : [];
  });
}

function clippedWrappers(src: string): string[] {
  const lines = src.split('\n');
  const bad: string[] = [];
  lines.forEach((l, i) => {
    if (!l.includes('<table') || l.includes('table-cards')) return;
    let j = i - 1;
    while (j >= 0 && !lines[j]!.trim()) j--;
    const w = lines[j]!;
    if (w.includes('<div') && w.includes('overflow-hidden') && !w.includes('overflow-x-auto') && !w.includes('overflow-x-scroll')) {
      bad.push(`line ${j + 1}: ${w.trim().slice(0, 100)}`);
    }
  });
  return bad;
}

describe('wide tables in overflow-hidden cards scroll sideways below lg', () => {
  it('no table sits directly in an overflow-hidden card without max-lg:overflow-x-auto', () => {
    const offenders = [...tsxFiles('pages'), ...tsxFiles('src')]
      .filter((f) => !EXEMPT.has(f.replace(/\\/g, '/')))
      .flatMap((f) => clippedWrappers(readFileSync(f, 'utf8')).map((m) => `${f} ${m}`));
    expect(offenders).toEqual([]);
  });

  it('the exemption list only names files that still exist', () => {
    for (const f of EXEMPT) expect(statSync(f).isFile()).toBe(true);
  });
});
