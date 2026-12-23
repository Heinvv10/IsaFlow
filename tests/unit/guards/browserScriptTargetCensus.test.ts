/**
 * No script under scripts/ may drive production in a browser (#1942). The specs have their own census
 * (e2eDevTargetCensus); this one covers the scripts, which Playwright's guard fixtures never reach.
 *
 * Only files that use a browser are judged: production's address is ordinary text in a report generator, an nginx file or
 * the uptime probe, so a search of every script for the host name would refuse those. A JS/TS file uses a browser when it
 * imports Playwright or Puppeteer, and is read as syntax, so comments do not count. Files are read, never run.
 *
 * Named limits: what follows the guarded address in `${BASE}${path}`, a navigation that is not a direct call (an alias of
 * `goto`, `location` set in the page, a clicked link), a saved state changed after it was judged (its file or its object), a browser started as a child process of a JS/TS file, and scripts that call production without a browser.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_PORTS, assertDevOrCiBaseUrl } from '../../e2e/helpers/devTarget';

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

/** The address is a top-level `const` the guard returned: a refused target stops the script as it loads, and nothing replaces it later. */
export function takesGuardedTarget(src: string): boolean {
  const file = parse(src);
  const guard = importsFromGuard(file);
  return file.statements.some((s) => ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.Const) !== 0 && s.declarationList.declarations.some((d) => {
    const call = d.initializer;
    return !!call && ts.isCallExpression(call) && /^(?:assertDevOrCiBaseUrl|devBaseUrl)$/.test(call.expression.getText())
      && guard.has(call.expression.getText());
  }));
}

/** The file with its names resolved, so two variables that share a name stay apart. No library or import is loaded. */
function bind(src: string): { file: ts.SourceFile; checker: ts.TypeChecker } {
  const file = parse(src);
  const program = ts.createProgram(['script.ts'], { noLib: true, noResolve: true, types: [] }, {
    getSourceFile: (name) => (name === 'script.ts' ? file : undefined), fileExists: (name) => name === 'script.ts',
    readFile: () => undefined, writeFile: () => undefined, getDefaultLibFileName: () => 'lib.d.ts', getCurrentDirectory: () => '',
    getCanonicalFileName: (name) => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
  });
  return { file, checker: program.getTypeChecker() };
}

const ADMIN_HOST = 'http://admin.isaflow.co.za';
const REQUEST_CALL = /^(?:get|post|put|patch|delete|head|fetch)$/;
interface TargetOptions {
  /** The browser maps the admin host onto the guarded server (MAPS_ADMIN_HOST). */
  mapsAdminHost?: boolean;
  /** Whether the `name` this file imports from its own module `from` is a guarded address there. */
  imported?: (from: string, name: string) => boolean;
}

/** Judges expressions of one file: is this address the guarded constant, that constant with a path, or a relative path? */
function targetJudge(src: string, options: TargetOptions): { file: ts.SourceFile; declared: (n: ts.Node) => ts.Declaration | undefined; guarded: (e: ts.Expression) => boolean } {
  const { file, checker } = bind(src);
  const guard = importsFromGuard(file);
  const declared = (n: ts.Node): ts.Declaration | undefined => {
    const symbol = ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    return symbol?.declarations?.[0];
  };
  const fixed = (text: string): boolean => /^\/(?![/\\])/.test(text) || (!!options.mapsAdminHost && text === ADMIN_HOST);
  const guarded = (e: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) return guarded(e.expression);
    if (ts.isStringLiteralLike(e)) return fixed(e.text);
    if (ts.isConditionalExpression(e)) return guarded(e.whenTrue) && guarded(e.whenFalse);
    if (ts.isBinaryExpression(e)) return e.operatorToken.kind === ts.SyntaxKind.PlusToken && guarded(e.left);
    if (ts.isTemplateExpression(e)) {
      // `/${x}` can become `//host`, and `${BASE}.host` is another host.
      if (e.head.text) return /^\/[^/\\]/.test(e.head.text);
      const [first] = e.templateSpans;
      return !!first && guarded(first.expression) && /^(?:$|[/?#])/.test(first.literal.text);
    }
    if (ts.isCallExpression(e)) {
      const from = ts.isIdentifier(e.expression) ? declared(e.expression) : undefined;
      return !!from && ts.isImportSpecifier(from) && guard.has(from.name.text) && /^(?:assertDevOrCiBaseUrl|devBaseUrl)$/.test(from.name.text);
    }
    if (!ts.isIdentifier(e)) return false;
    const d = declared(e);
    if (d && ts.isImportSpecifier(d)) {
      const from = d.parent.parent.parent.moduleSpecifier as ts.StringLiteral;
      return !!options.imported?.(from.text, (d.propertyName ?? d.name).text);
    }
    return !!d && ts.isVariableDeclaration(d) && (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0 && !!d.initializer && ts.isIdentifier(d.name) && guarded(d.initializer);
  };
  return { file, declared, guarded };
}

/** Whether the file exports a top-level constant `name` that is a guarded address. */
export function exportsGuardedTarget(src: string, name: string): boolean {
  const { file, guarded } = targetJudge(src, {});
  return file.statements.some((s) => ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.Const) !== 0
    && !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    && s.declarationList.declarations.some((d) => d.name.getText() === name && !!d.initializer && guarded(d.initializer)));
}

/**
 * Every address the script opens or requests that is not the guarded constant (or a path on it): the argument of any
 * `.goto()`, of `fetch()`, of a verb on a Playwright request context, and every `baseURL` option, which moves relative
 * paths. Anything the rule cannot follow (a parameter, a `let`, process.env) is refused.
 */
export function unguardedTargets(src: string, options: TargetOptions = {}): string[] {
  const { file, declared, guarded } = targetJudge(src, options);
  /** `request`, `x.request`, `await x.request.newContext()`, or a constant that holds one. */
  const isRequestContext = (e: ts.Expression): boolean => {
    if (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e)) return isRequestContext(e.expression);
    if (ts.isPropertyAccessExpression(e)) return e.name.text === 'request';
    if (ts.isCallExpression(e)) return ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'newContext' && isRequestContext(e.expression.expression);
    if (!ts.isIdentifier(e)) return false;
    const d = declared(e);
    return e.text === 'request' || (!!d && ts.isVariableDeclaration(d) && !!d.initializer && isRequestContext(d.initializer));
  };
  return nodes(file).flatMap((n) => {
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      if (!(ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) || n.name.text !== 'baseURL') return [];
      return guarded(ts.isPropertyAssignment(n) ? n.initializer : n.name) ? [] : [n.getText()];
    }
    if (!ts.isCallExpression(n)) return [];
    const called = n.expression;
    const method = ts.isPropertyAccessExpression(called) ? called.name.text
      : ts.isElementAccessExpression(called) && ts.isStringLiteralLike(called.argumentExpression) ? called.argumentExpression.text : '';
    const opens = ts.isIdentifier(called) ? called.text === 'fetch'
      : method === 'goto' || (REQUEST_CALL.test(method) && isRequestContext((called as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression));
    const [target] = n.arguments;
    return opens && !(target && guarded(target)) ? [n.getText()] : [];
  });
}

/**
 * A script that restores a saved session must have the guard judge it: its cookies can belong to production. Each restore
 * needs its own `assertDevStorageState(<the same state>);` statement, earlier in a block that encloses the restore, so it
 * always runs first; `if (state)` around it is fine. A function declaration between that block and the restore is refused:
 * it is hoisted, so a call above the statement would restore first. Judge inside that function instead. A function
 * expression or class below the statement does not exist until the statement has run. The same state is the same `const`,
 * or the same string.
 */
export function restoresUnjudgedSession(src: string): boolean {
  const { file, checker } = bind(src);
  const all = nodes(file);
  const sameState = (a: ts.Node, b: ts.Node): boolean => {
    if (ts.isStringLiteralLike(a) && ts.isStringLiteralLike(b)) return a.text === b.text;
    if (!ts.isIdentifier(a) || !ts.isIdentifier(b)) return false;
    const symbolOf = (n: ts.Identifier): ts.Symbol | undefined => (ts.isShorthandPropertyAssignment(n.parent)
      ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n));
    const symbol = symbolOf(a);
    const declared = symbol?.valueDeclaration;
    return !!declared && symbol === symbolOf(b) && (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) !== 0;
  };
  const guard = importsFromGuard(file);
  const judgements = all.flatMap((n) => {
    if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression) || n.expression.text !== 'assertDevStorageState' || !guard.has(n.expression.text)
      || !checker.getSymbolAtLocation(n.expression)?.declarations?.some(ts.isImportSpecifier)) return [];
    const state = n.arguments[0];
    return state && ts.isExpressionStatement(n.parent) ? [{ state, statement: n.parent }] : [];
  });
  const runsBefore = (judged: ts.Expression, statement: ts.Statement, restore: ts.Node): boolean => {
    let at: ts.Node = statement;
    for (;;) {
      const branch = ts.isBlock(at.parent) ? at.parent : at;
      const test = branch.parent;
      if (!test || !ts.isIfStatement(test) || test.thenStatement !== branch || !sameState(test.expression, judged)) break;
      at = test;
    }
    const block = at.parent;
    if (!(ts.isBlock(block) || ts.isSourceFile(block)) || at.end > restore.pos || restore.end > block.end) return false;
    for (let up = restore.parent; up !== block; up = up.parent) if (ts.isFunctionDeclaration(up)) return false;
    return true;
  };
  return all.some((n) => {
    if (!ts.isPropertyAssignment(n) && !ts.isShorthandPropertyAssignment(n)) return false;
    if (!(ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) || n.name.text !== 'storageState') return false;
    const restored = ts.isPropertyAssignment(n) ? n.initializer : n.name;
    return !judgements.some((j) => sameState(j.state, restored) && runsBefore(j.state, j.statement, n));
  });
}

/**
 * Every string that is a production address: an isaflow.co.za host, or a loopback URL the guard refuses. A template is
 * judged by the text before its first `${}` once that settles the port: the address has ended (`/`, `?`, `#`), or the port
 * has four digits (`:3111${path}`; no dev port is longer). `localhost:${port}` and `localhost:3${n}` settle nothing.
 */
export function productionTargets(src: string): string[] {
  return nodes(parse(src)).flatMap((n) => {
    if (!ts.isStringLiteralLike(n) && !ts.isTemplateHead(n) && !ts.isTemplateMiddleOrTemplateTail(n)) return [];
    if (PRODUCTION_HOST.test(n.text)) return [n.text];
    const settled = ts.isStringLiteralLike(n) || (ts.isTemplateHead(n) && /^https?:\/\/(?:[^/?#]+[/?#]|[^/?#]+:\d{4,}$)/i.test(n.text));
    if (!settled || !/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?![\w.-])/i.test(n.text)) return [];
    try { assertDevOrCiBaseUrl(n.text); return []; } catch { return [n.text]; }
  });
}

/**
 * An app-host `/admin` page: the middleware redirects it to NEXT_PUBLIC_ADMIN_URL, by default production's admin host, so
 * a guarded base URL does not keep it on dev. Open it on the mapped admin host (MAPS_ADMIN_HOST). `/api/admin` stays put.
 */
export function adminPagePaths(src: string): string[] {
  return nodes(parse(src)).flatMap((n) => ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n))
    && /^(?:https?:\/\/[^/]+)?\/admin(?![\w-])/i.test(n.text) ? [n.text] : []));
}

/**
 * Every production address in shell or Python code: an isaflow.co.za URL, or this machine on a production port, with or
 * without the scheme (a URL without a port is port 80 or 443). A port that is a variable or a pattern settles nothing.
 */
export function productionTargetsInText(src: string): string[] {
  const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  const hosts = code.match(/https?:\/\/(?:[\w-]+\.)*isaflow\.co\.za/gi) ?? [];
  const local = [...code.matchAll(/(?<![\w.-])(https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+)(?![\d$[{])|(?![\w.:$[{-]))/gi)]
    .filter(([, scheme, port]) => (port ? PRODUCTION_PORTS.includes(Number(port)) : !!scheme)).map(([url]) => url);
  return [...hosts, ...local];
}

/**
 * Shell and Python browser scripts that name a production port on purpose, with every address they may name.
 * verify-deploy.sh is the post-deploy verification: its job is to test the colour under deploy, and it refuses one that
 * VERIFY_COLOUR_PORT and VERIFY_DEPLOY_RUN do not name. nginx's :3101 is not excused.
 */
const VERIFIES_A_COLOUR: Record<string, readonly string[]> = {
  'scripts/verify-deploy.sh': ['http://localhost:3111', 'http://localhost:3112'],
};

/** Scripts whose browser goes to another company's site, never to IsaFlow. */
const EXTERNAL: Record<string, RegExp> = {
  'scripts/xero-explore.mjs': /^https:\/\/(?:login|go)\.xero\.com\//,
  'scripts/xero-explore-deep.mjs': /^https:\/\/(?:login|go)\.xero\.com\//,
};
/** Map the admin host name onto the guarded dev server (ADMIN_LAUNCH_ARGS), so the name never reaches production. */
const MAPS_ADMIN_HOST: Record<string, string> = {
  'scripts/acceptance/entity-onboarding-admin.ts': '[`--host-resolver-rules=MAP admin.isaflow.co.za ${BASE_URL.hostname}:${BASE_URL.port',
  'scripts/qa-new-features-3200.ts': 'devOnlyBrowserArgs(BASE, new URL(ADMIN_HOST).hostname)',
};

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
    expect(browserFiles).toEqual(expect.arrayContaining(Object.keys(MAPS_ADMIN_HOST)));
  });

  it.each(launchers.filter((f) => !EXTERNAL[f]))('%s takes its target through the dev-target guard', (f) => {
    expect(takesGuardedTarget(read(f)), `${f}: const BASE_URL = assertDevOrCiBaseUrl(...) from tests/e2e/helpers/devTarget`).toBe(true);
  });

  it.each(browserFiles.filter((f) => !EXTERNAL[f]))('%s opens and requests the guarded address only', (f) => {
    const imported = (from: string, name: string): boolean => {
      const module = path.join(path.dirname(f), from.endsWith('.ts') ? from : `${from}.ts`);
      return from.startsWith('.') && existsSync(path.join(ROOT, module)) && exportsGuardedTarget(read(module), name);
    };
    expect(unguardedTargets(read(f), { mapsAdminHost: f in MAPS_ADMIN_HOST, imported })).toEqual([]);
  });

  it.each(browserFiles.filter((f) => !MAPS_ADMIN_HOST[f]))('%s names no production address', (f) => {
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

  it.each(browserFiles)('%s opens no /admin page on the app host', (f) => {
    expect(adminPagePaths(read(f))).toEqual([]);
  });

  it.each(Object.entries(MAPS_ADMIN_HOST))('%s maps the admin host onto the guarded server', (f, mapping) => {
    const src = read(f);
    expect(src).toContain(`const ADMIN_LAUNCH_ARGS = ${mapping}`);
    expect(productionTargets(src)).toEqual(['http://admin.isaflow.co.za']);
  });

  it('no shell or Python script that starts a browser names a production address', () => {
    const code = (f: string): string => read(f).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const others = all.filter((f) => /\.(?:sh|py)$/.test(f) && /playwright|puppeteer|chromium|google-chrome|selenium/i.test(code(f)));
    expect(others).toContain('scripts/verify-deploy.sh');
    for (const f of others) expect([...new Set(productionTargetsInText(read(f)))].sort(), f).toEqual(VERIFIES_A_COLOUR[f] ?? []);
  });

  it('the feature QA script asks the server for its database before it launches or logs in', () => {
    expect(read('scripts/qa-new-features-3200.ts')).toMatch(/\n\(async \(\) => \{\n {2}await assertDevServer\(BASE\);\n/);
  });

  it('the feature QA script launches with the admin mapping and stops when any request is for another server', () => {
    const src = read('scripts/qa-new-features-3200.ts');
    expect(src).toMatch(/chromium\.launch\(\{[^}]*\.\.\.ADMIN_LAUNCH_ARGS\]/);
    expect(src).toMatch(/const url = page\.url\(\);\n {2}stopUnlessOnDevServer\(url\);/);
    const watch = src.indexOf("context.on('request', (request) => stopUnlessOnDevServer(request.url()));");
    expect(watch).toBeGreaterThan(0);
    expect(watch).toBeLessThan(src.indexOf('context.newPage()'));
  });

  // The script's own function, run: the check above only sees that it is called.
  it.each([
    ['http://localhost:3200/accounting', false], ['http://admin.isaflow.co.za/companies', false], ['about:blank', false],
    ['chrome-error://chromewebdata/', false], ['https://admin.isaflow.co.za/companies', true], ['https://app.isaflow.co.za/', true],
    ['http://localhost:3101/', true], ['http://localhost:3201/', true],
  ])('the feature QA script on %s: stops = %s', (url, stops) => {
    const fn = /function stopUnlessOnDevServer\([\s\S]*?\n\}\n/.exec(read('scripts/qa-new-features-3200.ts'))?.[0] ?? '';
    const exits: number[] = [];
    const js = ts.transpile(fn, { target: ts.ScriptTarget.ES2020 });
    new Function('BASE', 'ADMIN_HOST', 'console', 'process', 'url', `${js}\nstopUnlessOnDevServer(url);`)(
      'http://localhost:3200', 'http://admin.isaflow.co.za', { error: () => undefined }, { exit: (code: number) => exits.push(code) }, url);
    expect(exits).toEqual(stops ? [1] : []);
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
      `${guard}let BASE = assertDevOrCiBaseUrl('x');\nBASE = process.env.QA_BASE_URL;`, `${guard}var BASE = assertDevOrCiBaseUrl('x');\nBASE = process.env.QA_BASE_URL;`,
      "import { assertDevOrCiBaseUrl } from './mine';\nconst BASE = assertDevOrCiBaseUrl('x');",
    ]) expect(takesGuardedTarget(src), src).toBe(false);
  });

  describe('for the address a script opens', () => {
    const base = `${guard}const BASE = assertDevOrCiBaseUrl(process.env.X ?? 'http://localhost:3200');\n`;

    it.each([
      ['the constant', 'await page.goto(BASE);'], ['a path on it', 'await page.goto(`${BASE}/x/${id}`);'], ['a path added', "await page.goto(BASE + '/x');"],
      ['a constant made from it', 'const url = `${BASE}${route}`;\nawait page.goto(url);'], ['a relative path', "await page.request.get('/api/x'); await fetch(`/api/${x}`);"],
      ['the guard called in place', "await page.goto(assertDevOrCiBaseUrl('x'));"],
      ['a baseURL option', 'await b.newContext({ baseURL: BASE });'], ['other calls of the same names', 'map.get(key); resp.request().method(); params.delete(name);'],
    ])('accept %s', (_name, src) => expect(unguardedTargets(base + src)).toEqual([]));

    it.each([
      ['a separate address from the environment', 'const url = process.env.QA_URL;\nawait page.goto(url);'],
      ['the environment in place', 'await page.goto(process.env.QA_URL ?? BASE);'], ['a path on another address', 'const OTHER = process.env.QA_URL;\nawait page.goto(`${OTHER}/login`);'],
      ['either of two', 'await page.goto(x ? BASE : process.env.QA_URL);'], ['a literal', "await page.goto('http://localhost:3200/x');"],
      ['a parameter', 'const go = async (url) => { await page.goto(url); };'], ['a variable that can be reassigned', 'let url = BASE;\nurl = process.env.QA_URL;\nawait page.goto(url);'],
      ['an inner constant of the same name', 'const main = async () => { const BASE = process.env.QA_URL; await page.goto(BASE); };'],
      ['a request', 'await page.request.post(`${process.env.QA_URL}/api/auth/login`, {});'], ['a request context held in a constant', 'const api = page.request;\nawait api.get(process.env.QA_URL);'],
      ['a new request context', 'const api = await request.newContext();\nawait api.get(process.env.QA_URL);'], ['fetch', 'await fetch(process.env.QA_URL);'],
      ['a baseURL option', "await b.newContext({ baseURL: process.env.QA_URL });\nawait page.goto('/x');"], ['a quoted method', "await page['goto'](process.env.QA_URL);"],
      ['a protocol-relative address', "await page.goto('//app.example/x');"], ['a host that starts like it', 'await page.goto(`${BASE}.example/x`);'],
      ['the admin host, not mapped', "await page.goto('http://admin.isaflow.co.za');"], ['an import nobody judged', "import { URL2 } from './x';\nawait page.goto(URL2);"],
    ])('refuse %s, though the script has a guarded constant', (_name, src) => {
      expect(takesGuardedTarget(base + src)).toBe(true);
      expect(unguardedTargets(base + src)).toHaveLength(1);
    });

    it('follow the mapped admin host and an import from another script', () => {
      expect(unguardedTargets("const A = 'http://admin.isaflow.co.za';\nawait page.goto(`${A}/users`);", { mapsAdminHost: true })).toEqual([]);
      const imported = (from: string, name: string): boolean => from === './support' && exportsGuardedTarget(`${guard}export const BASE = assertDevOrCiBaseUrl('x');\nexport const RAW = process.env.X;`, name);
      expect(unguardedTargets("import { BASE as B } from './support';\nawait page.goto(`${B}/x`);", { imported })).toEqual([]);
      expect(unguardedTargets("import { RAW } from './support';\nawait page.goto(RAW);", { imported })).toHaveLength(1);
    });
  });

  it('find a production address, and leave other text alone', () => {
    for (const url of ['https://app.isaflow.co.za', 'https://admin.isaflow.co.za/users', 'HTTPS://APP.ISAFLOW.CO.ZA', 'admin.isaflow.co.za',
      'http://localhost:3101', 'http://127.0.0.1:3111/x', 'http://localhost', 'http://[::1]:3111', 'http://[::1]', 'http://0.0.0.0:3112/x']) expect(productionTargets(`const B = '${url}';`), url).toEqual([url]);
    expect(productionTargets('const B = `https://app.isaflow.co.za/${p}`;')).toEqual(['https://app.isaflow.co.za/']);
    expect(productionTargets("// https://app.isaflow.co.za\nconst A = 'admin@isaflow.co.za'; const B = 'http://localhost:3200/x'; const C = `http://localhost:${p}`;")).toEqual([]);
  });

  it('find a production port before a dynamic path, and leave a dynamic port alone', () => {
    for (const [template, head] of [
      ['http://localhost:3111/${p}', 'http://localhost:3111/'], ['http://127.0.0.1:3112/x/${p}?q=${q}', 'http://127.0.0.1:3112/x/'],
      ['http://localhost:3101?next=${p}', 'http://localhost:3101?next='], ['http://localhost/${p}', 'http://localhost/'],
      ['http://localhost:3111${p}', 'http://localhost:3111'], ['http://[::1]:3111${p}', 'http://[::1]:3111'], ['http://0.0.0.0:3101/${p}', 'http://0.0.0.0:3101/'],
    ]) expect(productionTargets(`await page.goto(\`${template}\`);`), template).toEqual([head]);
    for (const template of ['http://localhost:3200/${p}', 'http://localhost:3200${p}', 'http://localhost:${port}/x', 'http://localhost:3${n}/x', 'http://[::1]:${port}/x',
      'http://localhost${suffix}', 'http://localhost.example/${p}']) expect(productionTargets(`await page.goto(\`${template}\`);`), template).toEqual([]);
  });

  it('find an /admin page on the app host, and leave the admin API alone', () => {
    for (const path of ["'/admin'", "'/admin/companies'", '`${BASE}/admin/users`', "'http://localhost:3200/admin?x=1'"]) {
      expect(adminPagePaths(`await page.goto(${path});`), path).toHaveLength(1);
    }
    expect(adminPagePaths("f('/api/admin/users', '/administration', '/accounting', 'Navigate to /admin');")).toEqual([]);
  });

  it('find a production address in shell and Python, and leave dev and dynamic ports alone', () => {
    for (const url of ['http://localhost:3101', 'http://127.0.0.1:3111', 'http://localhost:3112', 'localhost:3101', 'http://localhost',
      'https://127.0.0.1', 'http://[::1]:3111', 'http://0.0.0.0:80', 'https://app.isaflow.co.za']) {
      for (const src of [`chromium --headless "${url}"`, `page.goto(f"${url}/{path}")`, `URL=${url}`]) expect(productionTargetsInText(src), src).toEqual([url]);
    }
    for (const src of ['chromium http://localhost:3200/x', 'curl http://127.0.0.1:$PORT/x', 'http://localhost:${PORT}', 'f"http://localhost:{port}/x"',
      'http://localhost:3[2-7][0-9][0-9])', 'http://localhost:31110', 'psql -h 127.0.0.1 -p 5432', '# chromium http://localhost:3101']) {
      expect(productionTargetsInText(src), src).toEqual([]);
    }
  });

  describe('for a saved session', () => {
    const judge = "import { assertDevStorageState } from '../tests/e2e/helpers/devTarget.ts';\n";
    const open = (state: string): string => `await b.newContext({ storageState: ${state} });\n`;

    it.each([
      ['the same const', `${judge}const s = process.env.S;\nassertDevStorageState(s);\n${open('s')}`],
      ['the same path', `${judge}assertDevStorageState('x.json');\n${open("'x.json'")}`],
      ['two contexts, each judged', `${judge}const a = f(); const c = g();\nassertDevStorageState(a);\n${open('a')}assertDevStorageState(c);\n${open('c')}`],
      ['one state restored twice', `${judge}const a = f();\nassertDevStorageState(a);\n${open('a')}${open('a')}`],
      ['judged when set, spread when set', `${judge}const storageState = f();\nif (storageState) { log(); assertDevStorageState(storageState); }\nawait b.newContext({ ...(storageState ? { storageState } : {}) });`],
      ['judged at the top, restored in a function made after it', `${judge}const s = f();\nassertDevStorageState(s);\nconst main = async () => { ${open('s')} };\nmain();`],
      ['judged and restored in one hoisted function', `${judge}const s = f();\nmain();\nasync function main() { assertDevStorageState(s); ${open('s')} }`],
      ['only saved, never restored', "await ctx.storageState({ path: 'x.json' });"],
    ])('accept %s', (_name, src) => expect(restoresUnjudgedSession(src)).toBe(false));

    it.each([
      ['nobody judged', 'const storageState = f();\nawait b.newContext({ storageState });'],
      ['a path nobody judged', open("'x.json'")],
      ['a quoted key', "await b.newContext({ 'storageState': 'x.json' });"],
      ['a second context with another state', `${judge}const a = f(); const c = g();\nassertDevStorageState(a);\n${open('a')}${open('c')}`],
      ['a second context with another path', `${judge}assertDevStorageState('a.json');\n${open("'a.json'")}${open("'c.json'")}`],
      ['judged after it is restored', `${judge}const s = f();\n${open('s')}assertDevStorageState(s);`],
      ['judged in another function', `${judge}const s = f();\nfunction check() { assertDevStorageState(s); }\n${open('s')}`],
      ['judged only on some other condition', `${judge}const s = f();\nif (process.env.CI) assertDevStorageState(s);\n${open('s')}`],
      ['judged only when it is unset', `${judge}const s = f();\nif (s) { log(); } else { assertDevStorageState(s); }\n${open('s')}`],
      ['a refusal that is caught', `${judge}const s = f();\ntry { assertDevStorageState(s); } catch { log(); }\n${open('s')}`],
      ['an inner variable of the same name', `${judge}const s = f();\nassertDevStorageState(s);\nconst main = async () => { const s = g(); ${open('s')} };\nmain();`],
      ['a hoisted function called before the judgement', `${judge}const s = f();\nmain();\nassertDevStorageState(s);\nasync function main() { ${open('s')} }`],
      ['a hoisted function around the function that restores', `${judge}const s = f();\nmain();\nassertDevStorageState(s);\nfunction main() { const go = async () => { ${open('s')} }; go(); }`],
      ['a function hoisted inside another', `${judge}async function run() { const s = f(); go(); assertDevStorageState(s); async function go() { ${open('s')} } }`],
      ['a variable that can be reassigned', `${judge}let s = f();\nassertDevStorageState(s);\ns = g();\n${open('s')}`],
      ['a guard of its own', `const s = f();\nfunction assertDevStorageState() {}\nassertDevStorageState(s);\n${open('s')}`],
    ])('refuse %s', (_name, src) => expect(restoresUnjudgedSession(src)).toBe(true));
  });
});
