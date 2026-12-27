/**
 * Which files can reach an exported function, by IMPORT: a named import under any local name, a namespace import, a
 * dynamic import, and any of those through a module that re-exports it. Reads the syntax tree, so comments and strings
 * that only mention the name do not count.
 */
import { posix } from 'node:path';
import ts from 'typescript';

/** repo-relative path -> source. */
export type Sources = ReadonlyMap<string, string>;

function resolve(files: Sources, from: string, spec: string): string | undefined {
  const base = spec.startsWith('@/') ? `src/${spec.slice(2)}`
    : spec.startsWith('.') ? posix.join(posix.dirname(from), spec) : undefined;
  return base === undefined ? undefined : [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
    .find((f) => files.has(f));
}

export function importCensus(files: Sources) {
  const trees = new Map([...files].map(([f, text]) => [f, ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true)]));
  const walk = (node: ts.Node, visit: (n: ts.Node) => void): void => { visit(node); ts.forEachChild(node, (n) => walk(n, visit)); };
  const specOf = (from: string, e: ts.Expression | undefined) => e && ts.isStringLiteral(e) ? resolve(files, from, e.text) : undefined;

  /** The files that use `name` as exported by `definer` (itself left out). */
  return function users(definer: string, name: string): string[] {
    if (!files.has(definer)) throw new Error(`no such file: ${definer}`);
    // module -> the names it exports the function under.
    const exported = new Map<string, Set<string>>([[definer, new Set([name])]]);
    const add = (file: string, as: string): boolean => {
      const names = exported.get(file) ?? new Set<string>();
      exported.set(file, names);
      return !names.has(as) && !!names.add(as);
    };
    for (let grew = true; grew;) {
      grew = false;
      for (const [file, tree] of trees) {
        const imported = new Set<string>(); // local names bound to the function
        for (const s of tree.statements) {
          if (ts.isImportDeclaration(s) && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)) {
            const names = exported.get(specOf(file, s.moduleSpecifier) ?? '');
            for (const el of s.importClause.namedBindings.elements) {
              if (names?.has((el.propertyName ?? el.name).text)) imported.add(el.name.text);
            }
          }
          if (!ts.isExportDeclaration(s)) continue;
          const names = exported.get(specOf(file, s.moduleSpecifier) ?? '');
          if (!s.exportClause) { for (const n of names ?? []) grew = add(file, n) || grew; continue; }
          if (!ts.isNamedExports(s.exportClause)) continue;
          for (const el of s.exportClause.elements) {
            const local = (el.propertyName ?? el.name).text;
            if (s.moduleSpecifier ? names?.has(local) : imported.has(local)) grew = add(file, el.name.text) || grew;
          }
        }
      }
    }
    const found: string[] = [];
    for (const [file, tree] of trees) {
      if (file === definer) continue;
      let uses = false;
      const namespaces = new Map<string, Set<string>>();
      walk(tree, (n) => {
        if (ts.isImportDeclaration(n) && n.importClause && !n.importClause.isTypeOnly) {
          const names = exported.get(specOf(file, n.moduleSpecifier) ?? '');
          const bound = n.importClause.namedBindings;
          if (!names || !bound) return;
          if (ts.isNamespaceImport(bound)) namespaces.set(bound.name.text, names);
          else if (bound.elements.some((el) => !el.isTypeOnly && names.has((el.propertyName ?? el.name).text))) uses = true;
        }
        // import('m') and require('m'): what is taken from it is read below by name.
        if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === 'require')) {
          const names = exported.get(specOf(file, n.arguments[0]) ?? '');
          if (names && [...names].some((x) => new RegExp(`\\b${x}\\b`).test(tree.text))) uses = true;
        }
      });
      walk(tree, (n) => {
        if (ts.isPropertyAccessExpression(n) && namespaces.get(n.expression.getText())?.has(n.name.text)) uses = true;
        if (ts.isElementAccessExpression(n) && namespaces.has(n.expression.getText())) uses = true;
      });
      if (uses) found.push(file);
    }
    return found.sort();
  };
}
