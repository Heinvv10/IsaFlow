// Wide tables inside an `overflow-hidden`/`overflow-clip` card were clipped below lg: their right-hand columns (and any
// Actions column) could not be reached at 390px. The card now scrolls sideways below lg (`max-lg:overflow-x-auto`; vertical
// overflow stays hidden and desktop is unchanged). Source census over pages/ and src/: for every <table> (not a
// table-cards card table) the NEAREST ancestor that sets an overflow must scroll below lg, however many elements sit between
// them, so a new page cannot reintroduce the clipping. A table with no overflow ancestor is not covered here (it pushes its
// layout pane instead). (happy-dom has no CSS, so rendered widths are proven in a browser in the PRs, not here.)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Left clipped on purpose, with the reason. Each must still offend (see the test below); drop it once the file is fixed. */
const EXEMPT = new Set<string>([]);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsxFiles(p) : p.endsWith('.tsx') ? [p] : [];
  });
}

/** A bare or max-lg: overflow-x-auto/scroll. A `lg:` or `md:` prefix does not count: it would still clip on a phone. */
const SCROLLS_BELOW_LG = /(^|[\s"'`])(max-lg:)?overflow-x-(auto|scroll)|\bSCROLL_REGION\b/;
const CLIPS = /(^|[\s"'`])overflow-(hidden|clip)\b/;
const TAG = /<(\/?)([a-zA-Z][\w.]*)\b((?:[^<>]|=>)*?)(\/?)(?<!=)>/g;

/** Each table whose nearest overflow-setting ancestor clips it below lg, as "line N: <ancestor opening tag>". */
export function clippedWrappers(src: string): string[] {
  const stack: { name: string; attrs: string; line: number }[] = [];
  const bad: string[] = [];
  const lineAt = (i: number) => src.slice(0, i).split('\n').length;
  for (const m of src.matchAll(TAG)) {
    const [, close, name, attrs, self] = m as unknown as [string, string, string, string, string];
    if (self === '/') continue;
    if (close) {
      for (let k = stack.length - 1; k >= 0; k--) if (stack[k]!.name === name) { stack.length = k; break; }
      continue;
    }
    if (name === 'table' && !attrs.includes('table-cards')) {
      for (let k = stack.length - 1; k >= 0; k--) {
        const a = stack[k]!;
        if (SCROLLS_BELOW_LG.test(a.attrs)) break;
        if (CLIPS.test(a.attrs)) { bad.push(`line ${a.line}: <${a.name}${a.attrs.replace(/\s+/g, ' ').slice(0, 90)}`); break; }
      }
    }
    stack.push({ name, attrs, line: lineAt(m.index ?? 0) });
  }
  return bad;
}

describe('wide tables in clipping cards scroll sideways below lg', () => {
  it('no table sits in an overflow-hidden/clip card without max-lg:overflow-x-auto on that card', () => {
    const offenders = [...tsxFiles('pages'), ...tsxFiles('src')]
      .filter((f) => !EXEMPT.has(f.replace(/\\/g, '/')))
      .flatMap((f) => clippedWrappers(readFileSync(f, 'utf8')).map((m) => `${f} ${m}`));
    expect(offenders).toEqual([]);
  });

  it('every exemption still has a clipped table (drop it from EXEMPT once the file is fixed)', () => {
    for (const f of EXEMPT) expect(clippedWrappers(readFileSync(f, 'utf8')).length).toBeGreaterThan(0);
  });

  it('flags a bad wrapper, however far above the table, and accepts the good ones', () => {
    const wrap = (cls: string) => `<div className="${cls}">\n  <table className="w-full">`;
    expect(clippedWrappers(wrap('rounded-lg overflow-hidden'))).toHaveLength(1);
    expect(clippedWrappers(wrap('rounded-lg overflow-clip'))).toHaveLength(1);
    expect(clippedWrappers(wrap('rounded-lg overflow-hidden lg:overflow-x-auto'))).toHaveLength(1);
    expect(clippedWrappers(wrap('rounded-lg overflow-hidden max-lg:overflow-x-auto'))).toHaveLength(0);
    expect(clippedWrappers(wrap('rounded-lg overflow-x-auto'))).toHaveLength(0);
    expect(clippedWrappers('<div className="overflow-hidden">\n<table className="table-cards w-full">')).toHaveLength(0);
    const far = '<div className="overflow-hidden">\n<div className="p-2">\n<section>\n<table className="w-full">';
    expect(clippedWrappers(far)).toHaveLength(1);
    const nearer = '<div className="overflow-hidden">\n<div className="max-lg:overflow-x-auto">\n<div className="p-2">\n<table className="w-full">';
    expect(clippedWrappers(nearer)).toHaveLength(0);
    const closed = '<div className="overflow-hidden">\n<div>x</div>\n</div>\n<table className="w-full">';
    expect(clippedWrappers(closed)).toHaveLength(0);
    const multi = '<div\n  className="rounded-lg overflow-clip"\n  onClick={() => go()}\n>\n<table className="w-full">';
    expect(clippedWrappers(multi)).toHaveLength(1);
  });
});
