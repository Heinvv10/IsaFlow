/**
 * #1656 census — one company-role list.
 *
 * The admin portal granted admin/accountant/bookkeeper/viewer, the app owner/admin/manager/viewer; a person the portal
 * added as `bookkeeper` could sign in and do nothing (withWriteAccess 403, no module defaults). The fix is ONE list,
 * COMPANY_ROLES in src/lib/auth/companyRoles.ts, which both import. This census keeps it one: it reads every tracked
 * .ts/.tsx file under src/ and pages/ (git ls-files) with the TypeScript parser and fails on
 *   (a) a string-literal array or union type that spells out all four company roles anywhere but companyRoles.ts
 *       (a copy that can drift: import COMPANY_ROLES instead), and
 *   (b) a string-literal array or union type naming a retired role (accountant, bookkeeper, storeman, technician)
 *       beside a company role, unless pinned below with the reason it is not a company-membership list.
 * A subset such as ['owner', 'admin'] (who may do one thing) is not a role list and is not flagged.
 * A pinned file must hold exactly its pinned count: a new list there, or a pinned one gone, is red too.
 *
 * Limits: lists built at run time (concatenation, Object.keys of a record) are not seen; APPROVER_RANK
 * (approvalRank.ts) is such a record — the approval-rule rank ladder, deliberately keeping the retired names so rules
 * that demand them keep their rank.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import ts from 'typescript';

const COMPANY = ['owner', 'admin', 'manager', 'viewer'];
const RETIRED = ['accountant', 'bookkeeper', 'storeman', 'technician'];
const HOME = 'src/lib/auth/companyRoles.ts';

const PLATFORM = 'the platform user role (users.role / JWT); not a company membership — only super_admin is read from it';
const BUREAU = 'a bureau (practice) membership role in bureau_users; grants no company access';
/** file -> number of flagged lists, and why each is allowed. */
const PINNED: Record<string, { lists: number; reason: string }> = {
  'src/lib/auth/types.ts': { lists: 1, reason: PLATFORM },
  'src/modules/bureau/services/bureauService.ts': { lists: 1, reason: BUREAU },
  'src/modules/admin/types/admin.types.ts': { lists: 1, reason: BUREAU },
  'src/modules/admin/services/adminUserService.ts': { lists: 1, reason: BUREAU },
  'src/components/admin/users/UserActionBar.tsx': { lists: 1, reason: BUREAU },
  'pages/bureau/index.tsx': { lists: 1, reason: BUREAU },
  'pages/bureau/clients/index.tsx': { lists: 1, reason: BUREAU },
  'pages/bureau/settings.tsx': { lists: 1, reason: BUREAU },
  'src/components/accounting/reportControls/useDensity.ts': {
    lists: 1, reason: "a report density ('owner' | 'accountant' view), not a role",
  },
};

function literalValues(node: ts.Node): string[] | null {
  if (ts.isArrayLiteralExpression(node)) {
    const els = node.elements;
    if (els.length < 2 || !els.every(ts.isStringLiteralLike)) return null;
    return els.map((e) => (e as ts.StringLiteralLike).text);
  }
  if (ts.isUnionTypeNode(node)) {
    const types = node.types;
    if (types.length < 2) return null;
    const out: string[] = [];
    for (const t of types) {
      if (!ts.isLiteralTypeNode(t) || !ts.isStringLiteral(t.literal)) return null;
      out.push(t.literal.text);
    }
    return out;
  }
  return null;
}

/** Why this list breaks the rule, or null. */
function offence(values: string[], file: string): string | null {
  const company = COMPANY.filter((r) => values.includes(r));
  const retired = RETIRED.filter((r) => values.includes(r));
  if (company.length === COMPANY.length && file !== HOME) return 'copies the four company roles (import COMPANY_ROLES)';
  if (retired.length > 0 && company.length > 0) return `names retired role(s) ${retired.join(', ')}`;
  return null;
}

export function censusFile(file: string, text: string): string[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const values = literalValues(node);
    const why = values && offence(values, file);
    if (why) {
      const { line } = src.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${file}:${line + 1} ${why}: ${JSON.stringify(values)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return found;
}

const files = execFileSync('git', ['ls-files', '-z', '--', 'src', 'pages'], { encoding: 'utf8' })
  .split('\0').filter((f) => /\.tsx?$/.test(f) && !/\.(test|spec)\.tsx?$/.test(f));

describe('#1656 company-role census', () => {
  const byFile = new Map<string, string[]>();
  for (const f of files) {
    const hits = censusFile(f, readFileSync(f, 'utf8'));
    if (hits.length > 0) byFile.set(f, hits);
  }

  it('reads the tree (a broken git ls-files would pass vacuously)', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain(HOME);
  });

  it('has no role list outside companyRoles.ts but the pinned ones', () => {
    const unpinned = [...byFile].filter(([f]) => !PINNED[f]).flatMap(([, hits]) => hits);
    expect(unpinned).toEqual([]);
  });

  it('each pinned file holds exactly its pinned lists', () => {
    const counts = Object.fromEntries(Object.keys(PINNED).map((f) => [f, byFile.get(f)?.length ?? 0]));
    expect(counts).toEqual(Object.fromEntries(Object.entries(PINNED).map(([f, p]) => [f, p.lists])));
  });

  it('flags a copy of the four roles and a retired role beside a company role (self-test)', () => {
    expect(censusFile('src/x.ts', "const R = ['owner', 'admin', 'manager', 'viewer'];")).toHaveLength(1);
    expect(censusFile('src/x.tsx', "type R = 'admin' | 'bookkeeper';")).toHaveLength(1);
    expect(censusFile('src/x.ts', "const W = ['owner', 'admin'];")).toEqual([]);
    expect(censusFile(HOME, "export const COMPANY_ROLES = ['owner', 'admin', 'manager', 'viewer'] as const;")).toEqual([]);
  });
});
