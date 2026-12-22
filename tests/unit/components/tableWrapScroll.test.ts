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

/** A bare or max-lg: overflow-x-auto/scroll. A `lg:` or `md:` prefix does not count: it would still clip on a phone. */
const SCROLLS_BELOW_LG = /(^|[\s"'`])(max-lg:)?overflow-x-(auto|scroll)/;

function clippedWrappers(src: string): string[] {
  const lines = src.split('\n');
  const bad: string[] = [];
  lines.forEach((l, i) => {
    if (!l.includes('<table') || l.includes('table-cards')) return;
    let j = i - 1;
    while (j >= 0 && !lines[j]!.trim()) j--;
    const w = lines[j]!;
    if (w.includes('<div') && w.includes('overflow-hidden') && !SCROLLS_BELOW_LG.test(w)) {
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

  it('every exemption still has a clipped table (drop it from EXEMPT once the file is fixed)', () => {
    for (const f of EXEMPT) expect(clippedWrappers(readFileSync(f, 'utf8')).length).toBeGreaterThan(0);
  });

  it('flags a bad wrapper and accepts the good ones', () => {
    const wrap = (cls: string) => `<div className="${cls}">\n  <table className="w-full">`;
    expect(clippedWrappers(wrap('rounded-lg overflow-hidden'))).toHaveLength(1);
    expect(clippedWrappers(wrap('rounded-lg overflow-hidden lg:overflow-x-auto'))).toHaveLength(1);
    expect(clippedWrappers(wrap('rounded-lg overflow-hidden max-lg:overflow-x-auto'))).toHaveLength(0);
    expect(clippedWrappers(wrap('rounded-lg overflow-x-auto'))).toHaveLength(0);
    expect(clippedWrappers('<div className="overflow-hidden">\n<table className="table-cards w-full">')).toHaveLength(0);
  });
});
