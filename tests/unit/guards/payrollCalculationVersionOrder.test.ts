/**
 * Calculation versions rise in merge order: the approval gate accepts "this version or higher", so a payroll change that
 * merges after another one with a lower or equal number would let lines calculated without it through.
 *
 * A change is an entry in the history of payrollCalculationVersion.ts that master does not have. Each must be numbered above
 * master's version, and the constant must be the highest entry. A branch that adds no entry is not judged (master itself,
 * a branch behind master). Reads origin/master, which CI fetches in full; without it the test fails rather than passes.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const FILE = 'src/modules/accounting/services/payroll/payrollCalculationVersion.ts';
const root = resolve(__dirname, '../../..');

/** A git hook exports GIT_DIR and friends; without them git reads the checkout this test is in. */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))) as NodeJS.ProcessEnv;

const read = (text: string) => ({
  version: Number(/^export const PAYROLL_CALCULATION_VERSION = (\d+);$/m.exec(text)?.[1]),
  entries: [...text.matchAll(/^ \* (\d+): .*$/gm)].map((m) => ({ number: Number(m[1]), line: m[0] })),
});

/** What is wrong with `mine` against `master`; empty when the versions are in merge order. */
function outOfOrder(mine: string, master: string): string[] {
  const here = read(mine);
  const base = read(master);
  if (!Number.isInteger(here.version) || !Number.isInteger(base.version)) return ['PAYROLL_CALCULATION_VERSION was not found.'];
  const known = new Set(base.entries.map((e) => e.line));
  const added = here.entries.filter((e) => !known.has(e.line));
  if (added.length === 0) return [];
  const highest = Math.max(...here.entries.map((e) => e.number));
  return [
    ...added.filter((e) => e.number <= base.version).map((e) =>
      `Calculation version ${e.number} is not above master's ${base.version}: renumber this change to ${base.version + 1} or higher.`),
    ...(here.version === highest ? [] : [`PAYROLL_CALCULATION_VERSION is ${here.version} but the history goes to ${highest}.`]),
  ];
}

describe('payroll calculation versions rise in merge order', () => {
  const mine = readFileSync(resolve(root, FILE), 'utf8');

  it("numbers this branch's changes above master's version", () => {
    const master = execFileSync('git', ['show', `origin/master:${FILE}`], { cwd: root, env, encoding: 'utf8' });
    expect(outOfOrder(mine, master)).toEqual([]);
  });

  it('refuses a late change that kept a number master has reached, and a constant left behind', () => {
    const file = (version: number, ...entries: string[]) =>
      `/**\n${entries.map((e) => ` * ${e}\n`).join('')} */\nexport const PAYROLL_CALCULATION_VERSION = ${version};\n`;
    const master = file(24, '23: a', '24: b');
    expect(outOfOrder(master, master)).toEqual([]);
    expect(outOfOrder(file(23, '23: a'), master)).toEqual([]);
    expect(outOfOrder(file(25, '23: a', '24: b', '25: c'), master)).toEqual([]);
    expect(outOfOrder(file(24, '23: a', '24: c'), master)).toEqual([expect.stringContaining("24 is not above master's 24")]);
    expect(outOfOrder(file(24, '23: a', '24: b', '25: c'), master)).toEqual([expect.stringContaining('is 24 but the history goes to 25')]);
  });
});
