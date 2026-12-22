/**
 * A recurring run's per-template refusals as the list page shows them. recurring-invoices-run answers each failed template
 * as "<template id>: <message>" (a template of a company no longer registered for VAT, figures that disagree with its
 * lines, a held row): shown as "<template name>: <message>", the id kept where the list holds no such template.
 *
 * Pure: safe in a client bundle.
 */
export function runErrorLines(errors: readonly string[], templates: readonly { id: string; templateName: string }[]): string[] {
  const names = new Map(templates.map((t) => [t.id, t.templateName]));
  return errors.map((e) => {
    const at = e.indexOf(': ');
    const name = at > 0 ? names.get(e.slice(0, at)) : undefined;
    return name === undefined ? e : `${name}: ${e.slice(at + 2)}`;
  });
}
