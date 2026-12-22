// A fixed-width `shrink-0` column (w-72 and friends) in a flex row crushes the sibling form column to 0 px on a
// phone: the new bank transaction, asset, goods received, recurring invoice, supplier credit note, batch payment,
// item and delivery note forms were unusable at 390 px. CLASS CENSUS only (jsdom has no layout): every such column
// must carry `w-full lg:w-72` and every row that holds one must stack below lg. Geometry was measured in a browser.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function tsx(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    if (n === 'node_modules' || n === '.next') return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsx(p) : p.endsWith('.tsx') ? [p] : [];
  });
}

const tokens = (l: string): string[] | null => {
  const m = l.match(/className="([^"]*)"/);
  return m ? m[1].split(/\s+/) : null;
};
const FIXED_W = /^w-(48|52|56|60|64|72|80|96)$/;
const FIXED_ARB = /^w-\[(2[4-9]\d|[3-9]\d\d)px\]$/; // 240px and wider

/** `shrink-0` elements that carry a fixed width with no responsive prefix (and are not hidden on a phone), as line numbers. */
export function bareFixedAsides(src: string): number[] {
  return src.split('\n').flatMap((l, i) => {
    const t = tokens(l);
    return t && (t.includes('shrink-0') || t.includes('flex-shrink-0')) && t.some((k) => FIXED_W.test(k) || FIXED_ARB.test(k)) && !t.some((k) => k === 'hidden' || k.endsWith(':hidden')) ? [i + 1] : [];
  });
}

/** For a `lg:w-N shrink-0` column, the nearest row line above it must stack below lg. */
export function unstackedRows(src: string): number[] {
  const L = src.split('\n');
  return L.flatMap((l, i) => {
    const t = tokens(l);
    if (!t || !t.includes('shrink-0') || !t.some((k) => /^lg:w-\d+$/.test(k))) return [];
    for (let j = i - 1; j >= 0; j--) {
      const r = tokens(L[j]);
      if (r && r.includes('flex') && r.some((k) => k.startsWith('gap-')) && r.some((k) => /^(lg:)?items-(start|stretch)$/.test(k))) {
        return r.includes('flex-col') && r.includes('lg:flex-row') ? [] : [i + 1];
      }
    }
    return [i + 1];
  });
}

// The admin component showcase is a desktop-only design reference (sticky full-height nav column); it is not a form page.
const EXEMPT = new Set(['pages/admin/components.tsx']);

describe('fixed-width asides stack below lg', () => {
  const files = [...tsx(join(ROOT, 'pages')), ...tsx(join(ROOT, 'src'))].filter((f) => !EXEMPT.has(f.slice(ROOT.length + 1)));

  it('has no bare fixed-width shrink-0 column in any page or component', () => {
    const bad = files.flatMap((f) => bareFixedAsides(readFileSync(f, 'utf8')).map((n) => `${f.slice(ROOT.length + 1)}:${n}`));
    expect(bad).toEqual([]);
  });

  it('puts every lg:w-N column in a row that is flex-col below lg and lg:flex-row from lg', () => {
    const bad = files.flatMap((f) => unstackedRows(readFileSync(f, 'utf8')).map((n) => `${f.slice(ROOT.length + 1)}:${n}`));
    expect(bad).toEqual([]);
  });

  it('finds the 12 form pages that carry a summary column (census is not vacuous)', () => {
    const n = files.filter((f) => /lg:w-72 shrink-0/.test(readFileSync(f, 'utf8'))).length;
    expect(n).toBeGreaterThanOrEqual(12);
  });

  it('detects the fixtures', () => {
    expect(bareFixedAsides('<div className="w-72 shrink-0">')).toEqual([1]);
    expect(bareFixedAsides('<div className="w-full lg:w-72 shrink-0">')).toEqual([]);
    expect(bareFixedAsides('<div className="w-72 flex-shrink-0">')).toEqual([1]);
    expect(bareFixedAsides('<div className="w-[320px] shrink-0">')).toEqual([1]);
    expect(bareFixedAsides('<div className="max-lg:hidden w-56 flex-shrink-0">')).toEqual([]);
    expect(unstackedRows('<div className="flex gap-6 items-start">\n<div className="w-full lg:w-72 shrink-0">')).toEqual([2]);
    expect(unstackedRows('<div className="flex flex-col lg:flex-row gap-6 items-stretch lg:items-start">\n<div className="w-full lg:w-72 shrink-0">')).toEqual([]);
  });
});
