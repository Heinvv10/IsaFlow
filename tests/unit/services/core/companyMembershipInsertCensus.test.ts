/**
 * Every app INSERT INTO company_users goes through insertCompanyMembership (src/lib/companyMembershipInsert.ts),
 * which retries the one race migration 1065's second unique key turns into a 500.
 *
 * How it is judged: by the SQL TEXT, on the TypeScript syntax tree (not imports followed). Every string literal,
 * template literal and tagged template in app code whose text holds `INSERT INTO [ONLY] [public.]company_users` must
 * sit inside the function passed as the second argument of a call to `insertCompanyMembership`, and that name must
 * be imported, unrenamed, from '@/lib/companyMembershipInsert'. The statement written anywhere else (a variable, a
 * helper, a named function handed over) fails.
 *
 * Scope: src/, pages/ and the top-level code files (middleware.ts and friends), on disk, untracked files included
 * (sourceCensus). Out of scope, named: scripts/ (migrations, seed and provisioning scripts write as the owner, outside
 * any request); SQL functions: create_company_with_owner inserts the first member of a company it created a statement
 * earlier in the same transaction, under an id nobody else knows until commit, so nothing can race that insert, and
 * routing it through a retry would cost a migration and a definer-registry row for a race that cannot happen; and a
 * statement or table name assembled at run time (companyMemberWriteCensus.test.ts refuses the table named as a string).
 */
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { sourceFiles } from '../../helpers/sourceCensus';

const HELPER = 'insertCompanyMembership';
const MODULE = '@/lib/companyMembershipInsert';
const INSERT = /\binsert\s+into\s+(?:only\s+)?(?:"?public"?\s*\.\s*)?"?company_users"?(?![\w$])/i;

/** The text of a literal-like node (a template's static parts joined), or null for any other node. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' ');
  return null;
}

/** True when `node` is inside the function given as argument 2 of a call to HELPER. */
function insideHelperCall(node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    const fn = n;
    if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) continue;
    const call = fn.parent;
    if (call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === HELPER
      && call.arguments[1] === fn) return true;
  }
  return false;
}

/** HELPER imported by name, not renamed, from MODULE. */
function importsHelper(file: ts.SourceFile): boolean {
  return file.statements.some((s) => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)
    && s.moduleSpecifier.text === MODULE && s.importClause?.namedBindings !== undefined
    && ts.isNamedImports(s.importClause.namedBindings)
    && s.importClause.namedBindings.elements.some((e) => e.name.text === HELPER && e.propertyName === undefined));
}

/** Each company_users INSERT in `text`: its line, and whether it goes through the helper. */
export function membershipInserts(text: string, name = 'x.ts'): Array<{ line: number; through: boolean }> {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true,
    name.endsWith('.tsx') || name.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const imported = importsHelper(file);
  const out: Array<{ line: number; through: boolean }> = [];
  const visit = (node: ts.Node) => {
    const t = literalText(node);
    if (t !== null && INSERT.test(t)) {
      out.push({ line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1, through: imported && insideHelperCall(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

const IMPORT = `import { insertCompanyMembership } from '@/lib/companyMembershipInsert';\n`;
const APP = sourceFiles().filter((f) => /\.(?:[cm]?[jt]sx?)$/.test(f.file) && !f.file.startsWith('scripts/')
  && (/^(?:src|pages)\//.test(f.file) || !f.file.includes('/')));

describe('company_users INSERT census', () => {
  it('reads the app tree, and sees the four writers it knows', () => {
    const writers = APP.filter((f) => membershipInserts(f.text, f.file).length > 0).map((f) => f.file);
    expect(writers).toEqual(expect.arrayContaining([
      'pages/api/invite/[token].ts',
      'pages/api/invitations/[token]/accept.ts',
      'src/modules/admin/services/companyMembershipService.ts',
      'src/modules/onboarding/services/tenantProvisioningService.ts',
    ]));
  });

  it('every app INSERT INTO company_users goes through insertCompanyMembership', () => {
    const outside = APP.flatMap((f) => membershipInserts(f.text, f.file).filter((i) => !i.through).map((i) => `${f.file}:${i.line}`));
    expect(outside, 'run it through insertCompanyMembership(client | null, () => <the INSERT>)').toEqual([]);
  });

  it.each([
    ['a plain query', "await c.query('INSERT INTO company_users (company_id) VALUES ($1)', [x]);"],
    ['a sql tag', 'await sql`INSERT INTO public.company_users (company_id) VALUES (${x})`;'],
    ['quoted, ONLY, mixed case', 'await c.query(`insert  into only "public"."company_users" (a) values (1)`);'],
    ['a template with a substitution', 'await c.query(`INSERT INTO company_users (a) VALUES (${x})`);'],
    ['a variable handed over', `${IMPORT}const q = 'INSERT INTO company_users (a) VALUES (1)'; await insertCompanyMembership(c, () => c.query(q));`],
    ['a named function handed over', `${IMPORT}function f() { return c.query('INSERT INTO company_users (a) VALUES (1)'); } await insertCompanyMembership(c, f);`],
    ['the first argument', `${IMPORT}await insertCompanyMembership(c.query('INSERT INTO company_users (a) VALUES (1)'), () => x);`],
    ['the helper not imported', "await insertCompanyMembership(c, () => c.query('INSERT INTO company_users (a) VALUES (1)'));"],
    ['the helper renamed', "import { insertCompanyMembership as i } from '@/lib/companyMembershipInsert';\nawait insertCompanyMembership(c, () => c.query('INSERT INTO company_users (a) VALUES (1)'));"],
    ['imported from elsewhere', "import { insertCompanyMembership } from './x';\nawait insertCompanyMembership(c, () => c.query('INSERT INTO company_users (a) VALUES (1)'));"],
  ])('flags %s', (_what, code) => {
    expect(membershipInserts(code).map((i) => i.through)).toEqual([false]);
  });

  it.each([
    ['an arrow', `${IMPORT}await insertCompanyMembership(client, () => client.query(\`INSERT INTO company_users (a) VALUES ($1)\`, [x]));`],
    ['a sql tag in the request transaction', `${IMPORT}await insertCompanyMembership(null, () => sql\`INSERT INTO company_users (a) SELECT \${x}\`).catch(f);`],
    ['a function expression', `${IMPORT}await insertCompanyMembership(c, function () { return c.query('INSERT INTO company_users (a) VALUES (1)'); });`],
  ])('passes %s', (_what, code) => {
    expect(membershipInserts(code).map((i) => i.through)).toEqual([true]);
  });

  it.each([
    ['another table', "await c.query('INSERT INTO company_users_archive (a) VALUES (1)');"],
    ['a read', "await c.query('SELECT 1 FROM company_users');"],
    ['a comment', '// INSERT INTO company_users\nconst x = 1;'],
  ])('ignores %s', (_what, code) => {
    expect(membershipInserts(code)).toEqual([]);
  });
});
