/**
 * No script under scripts/ may drive production in a browser (#1942). The specs have their own census
 * (e2eDevTargetCensus); this one covers the scripts, which Playwright's guard fixtures never reach.
 *
 * Only files that use a browser are judged: production's address is ordinary text in a report generator, an nginx file or
 * the uptime probe, so a search of every script for the host name would refuse those. A JS/TS file uses a browser when it
 * imports Playwright or Puppeteer, and is read as syntax, so comments do not count. Files are read, never run.
 *
 * Named limits: a guarded script that then navigates to an address it assembles from pieces or takes from another
 * variable, a browser started as a child process of a JS/TS file, and scripts that call production without a browser.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { assertDevOrCiBaseUrl } from '../../e2e/helpers/devTarget';

const ROOT = path.resolve(__dirname, '../../..');
const BROWSER_MODULE = /^(?:playwright|playwright-core|@playwright\/test|puppeteer|puppeteer-core)$/;
const PRODUCTION_HOST = /(?:^|\/\/)(?:[\w-]+\.)*isaflow\.co\.za(?![\w.-])/i;

/** Tracked and new files. Git-ignored ones are private to one checkout (.gitignore: scripts/qa-*.ts), so they are not judged. */
const scriptFiles = (): string[] => execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'scripts'],
  { cwd: ROOT, encoding: 'utf8' }).split('\0').filter((f) => f && existsSync(path.join(ROOT, f)));
const read = (f: string): string => readFileSync(path.join(ROOT, f), 'utf8');
const parse = (src: string): ts.SourceFile => ts.createSourceFile('script.ts', src, ts.ScriptTarget.Latest, true);
const nodes = (root: ts.Node): ts.Node[] => {
  const all: ts.Node[] = [];
  const visit = (n: ts.Node): void => { all.push(n); ts.forEachChild(n, visit); };
  visit(root);
  return all;
};

/** 'launches' when a browser library is loaded, 'types' when only its types are (the page comes from another file). */
export function browserUse(src: string): 'launches' | 'types' | null {
  let use: 'types' | null = null;
  for (const n of nodes(parse(src))) {
    if (ts.isImportDeclaration(n) && BROWSER_MODULE.test((n.moduleSpecifier as ts.StringLiteral).text)) {
      const clause = n.importClause;
      const named = clause?.namedBindings;
      const typesOnly = !!clause && (clause.isTypeOnly
        || (!clause.name && !!named && ts.isNamedImports(named) && named.elements.every((e) => e.isTypeOnly)));
      if (!typesOnly) return 'launches';
      use = 'types';
    }
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === 'require')) {
      const arg = n.arguments[0];
      if (arg && ts.isStringLiteralLike(arg) && BROWSER_MODULE.test(arg.text)) return 'launches';
    }
  }
  return use;
}

const importsFromGuard = (file: ts.SourceFile): Set<string> => new Set(file.statements.flatMap((s) => {
  if (!ts.isImportDeclaration(s) || !/\/tests\/e2e\/helpers\/devTarget(?:\.ts)?$/.test((s.moduleSpecifier as ts.StringLiteral).text)) return [];
  const named = s.importClause?.namedBindings;
  return named && ts.isNamedImports(named) ? named.elements.filter((e) => !e.propertyName).map((e) => e.name.text) : [];
}));

/** The address is a top-level constant the guard returned, so a refused target stops the script as it loads. */
export function takesGuardedTarget(src: string): boolean {
  const file = parse(src);
  const guard = importsFromGuard(file);
  return file.statements.some((s) => ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => {
    const call = d.initializer;
    return !!call && ts.isCallExpression(call) && /^(?:assertDevOrCiBaseUrl|devBaseUrl)$/.test(call.expression.getText())
      && guard.has(call.expression.getText());
  }));
}

/** A script that restores a saved session must have the guard judge it: its cookies can belong to production. */
export function restoresUnjudgedSession(src: string): boolean {
  const file = parse(src);
  const all = nodes(file);
  const restores = all.some((n) => (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && n.name.getText() === 'storageState');
  const judged = importsFromGuard(file).has('assertDevStorageState')
    && all.some((n) => ts.isCallExpression(n) && n.expression.getText() === 'assertDevStorageState');
  return restores && !judged;
}

/** Every string that is a production address: an isaflow.co.za host, or a loopback URL the guard refuses. */
export function productionTargets(src: string): string[] {
  return nodes(parse(src)).flatMap((n) => {
    if (!ts.isStringLiteralLike(n) && !ts.isTemplateHead(n) && !ts.isTemplateMiddleOrTemplateTail(n)) return [];
    if (PRODUCTION_HOST.test(n.text)) return [n.text];
    if (!ts.isStringLiteralLike(n) || !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?![\w.-])/i.test(n.text)) return [];
    try { assertDevOrCiBaseUrl(n.text); return []; } catch { return [n.text]; }
  });
}

/** Scripts whose browser goes to another company's site, never to IsaFlow. */
const EXTERNAL: Record<string, RegExp> = {
  'scripts/xero-explore.mjs': /^https:\/\/(?:login|go)\.xero\.com\//,
  'scripts/xero-explore-deep.mjs': /^https:\/\/(?:login|go)\.xero\.com\//,
};
/** Maps the admin host name onto the guarded dev server (ADMIN_LAUNCH_ARGS), so the name never reaches production. */
const MAPS_ADMIN_HOST = 'scripts/acceptance/entity-onboarding-admin.ts';

const all = scriptFiles();
const uses = new Map(all.filter((f) => /\.[cm]?[jt]sx?$/.test(f)).flatMap((f) => {
  const src = read(f);
  const use = /playwright|puppeteer/.test(src) ? browserUse(src) : null;
  return use ? [[f, use] as const] : [];
}));
const browserFiles = [...uses.keys()];
const launchers = browserFiles.filter((f) => uses.get(f) === 'launches');

describe('browser script target census', () => {
  it('sees the browser scripts (sanity)', () => {
    expect(launchers).toContain('scripts/market-readiness-ui-audit.mjs');
    expect(launchers).toContain('scripts/acceptance/entity-onboarding-support.ts');
    expect(browserFiles).toContain(MAPS_ADMIN_HOST);
  });

  it.each(launchers.filter((f) => !EXTERNAL[f]))('%s takes its target through the dev-target guard', (f) => {
    expect(takesGuardedTarget(read(f)), `${f}: const BASE_URL = assertDevOrCiBaseUrl(...) from tests/e2e/helpers/devTarget`).toBe(true);
  });

  it.each(browserFiles.filter((f) => f !== MAPS_ADMIN_HOST))('%s names no production address', (f) => {
    expect(productionTargets(read(f))).toEqual([]);
  });

  it.each(browserFiles)('%s restores no session the guard has not judged', (f) => {
    expect(restoresUnjudgedSession(read(f))).toBe(false);
  });

  it.each(Object.entries(EXTERNAL))('%s goes to the other site only', (f, site) => {
    const urls = nodes(parse(read(f))).filter(ts.isStringLiteralLike).map((n) => n.text).filter((t) => /^https?:/.test(t));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => !site.test(u))).toEqual([]);
  });

  it('the acceptance admin run maps the admin host onto the guarded server', () => {
    const src = read(MAPS_ADMIN_HOST);
    expect(src).toContain('`--host-resolver-rules=MAP admin.isaflow.co.za ${BASE_URL.hostname}:${BASE_URL.port');
    expect(productionTargets(src)).toEqual(['http://admin.isaflow.co.za']);
  });

  it('no shell or Python script that starts a browser names a production URL', () => {
    const code = (f: string): string => read(f).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const others = all.filter((f) => /\.(?:sh|py)$/.test(f) && /playwright|puppeteer|chromium|google-chrome|selenium/i.test(code(f)));
    expect(others).toContain('scripts/verify-deploy.sh');
    expect(others.filter((f) => /https?:\/\/(?:[\w-]+\.)*isaflow\.co\.za/i.test(code(f)))).toEqual([]);
  });

  it('the UI audit asks the server for its database before it launches or logs in', () => {
    const src = read('scripts/market-readiness-ui-audit.mjs');
    expect(src).toMatch(/async function main\(\) \{\n {2}await assertDevServer\(BASE_URL\);\n/);
    expect(src.indexOf('assertDevStorageState(storageState)')).toBeGreaterThan(0);
    expect(src.indexOf('assertDevStorageState(storageState)')).toBeLessThan(src.indexOf('chromium.launch('));
  });
});

describe('the rules', () => {
  const guard = "import { assertDevOrCiBaseUrl } from '../tests/e2e/helpers/devTarget.ts';\n";

  it('tell a loaded browser library from its types', () => {
    for (const src of ["import { chromium } from 'playwright';", "import { chromium, type Page } from '@playwright/test';", "import pw from 'puppeteer';",
      "const { chromium } = await import('playwright');", "const p = require('puppeteer-core');"]) expect(browserUse(src), src).toBe('launches');
    for (const src of ["import type { Page } from 'playwright';", "import { type Page } from 'playwright';"]) expect(browserUse(src), src).toBe('types');
    for (const src of ["// import { chromium } from 'playwright';", "const why = 'uses playwright';"]) expect(browserUse(src), src).toBeNull();
  });

  it('count the guard only as the source of a top-level constant', () => {
    expect(takesGuardedTarget(`${guard}const BASE = assertDevOrCiBaseUrl(process.env.X ?? 'http://localhost:3200');`)).toBe(true);
    for (const src of [
      "const BASE = assertDevOrCiBaseUrl('x');", `${guard}// const BASE = assertDevOrCiBaseUrl('x');`,
      `${guard}function f() { const BASE = assertDevOrCiBaseUrl('x'); }`, `${guard}const BASE = process.env.QA_BASE_URL;`,
      "import { assertDevOrCiBaseUrl } from './mine';\nconst BASE = assertDevOrCiBaseUrl('x');",
    ]) expect(takesGuardedTarget(src), src).toBe(false);
  });

  it('find a production address, and leave other text alone', () => {
    for (const url of ['https://app.isaflow.co.za', 'https://admin.isaflow.co.za/users', 'HTTPS://APP.ISAFLOW.CO.ZA', 'admin.isaflow.co.za',
      'http://localhost:3101', 'http://127.0.0.1:3111/x', 'http://localhost']) expect(productionTargets(`const B = '${url}';`), url).toEqual([url]);
    expect(productionTargets('const B = `https://app.isaflow.co.za/${p}`;')).toEqual(['https://app.isaflow.co.za/']);
    expect(productionTargets("// https://app.isaflow.co.za\nconst A = 'admin@isaflow.co.za'; const B = 'http://localhost:3200/x'; const C = `http://localhost:${p}`;")).toEqual([]);
  });

  it('refuse a saved session nobody judged', () => {
    expect(restoresUnjudgedSession('await b.newContext({ storageState });')).toBe(true);
    expect(restoresUnjudgedSession("await b.newContext({ storageState: 'x.json' });")).toBe(true);
    expect(restoresUnjudgedSession("import { assertDevStorageState } from '../tests/e2e/helpers/devTarget.ts';\nassertDevStorageState(s);\nawait b.newContext({ storageState: s });")).toBe(false);
  });
});
