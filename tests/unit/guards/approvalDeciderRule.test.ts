/**
 * Who may decide an approval is one rule (idMayDecide in gl/approvalRank.ts; approval_id_may_decide in migration 1065).
 * Every file under src/ or pages/ that lists the company's other members, ranks a member's own stored role for a bank
 * control, or decides, asks it, or is named here with the reason it need not. The SQL half is
 * tests/integration/w7-aab-decider-rule-schema.int.test.ts.
 *
 * When this fails on your change: filter the members you count with idMayDecide, and refuse the acting user with
 * ID_MAY_NOT_DECIDE before any other check.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const PATH = 'approval_company_other_members\\(|ownCompanyRole\\(|actorRank\\(|soleApproverFacts\\(|approval_request_decide\\(';
const NEED_NOT: Record<string, string> = {
  'src/modules/accounting/services/ap/supplierBankBaseline.ts': 'defines ownCompanyRole; its callers judge',
  'src/modules/accounting/services/bank/autoPostSettingsService.ts': 'who may loosen a setting, not a decision on a document',
  'src/modules/accounting/services/budgets/overspendAlerts.ts': 'who is notified',
  'src/modules/accounting/services/budgets/sliceReviewRead.ts': 'who is notified',
  'src/modules/accounting/services/comments/recordCommentService.ts': 'who can be mentioned',
  'src/modules/accounting/services/gl/approvalRequestWrites.ts': 'calls approval_request_decide after assertMayDecide; the function applies the rule itself',
  'src/modules/accounting/services/gl/approvalRuleGuards.ts': 'who may change a rule, not a decision on a document',
};
const grep = (pattern: string, ...paths: string[]) =>
  execFileSync('git', ['grep', '-lE', '--untracked', pattern, '--', ...paths], { encoding: 'utf8' }).trim().split('\n');
/** The file without comments and import lines, so naming the rule is not using it. */
const code = (file: string) => readFileSync(file, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/^import [\s\S]*?;$/gm, '');

describe('who may decide an approval is one rule', () => {
  const files = grep(PATH, 'src/*.ts', 'src/*.tsx', 'pages/*.ts', 'pages/*.tsx').filter((f) => new RegExp(PATH).test(code(f)));

  it('every file that decides, or counts who could, asks idMayDecide or is named with its reason', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((f) => !/\bidMayDecide\b/.test(code(f))).sort()).toEqual(Object.keys(NEED_NOT).sort());
  });

  it('nobody writes the rule out again: the shape of an id is tested only by the helper', () => {
    const again = files.filter((f) => !f.endsWith('/approvalRank.ts') && /isValidUUID\(|UUID_RE\b|\[0-9a-f\]\{8\}/.test(code(f)));
    expect(again).toEqual([]);
  });

  it('every writer of a time entry\'s authors goes through timeEntryAuthor (the previous release casts that list to uuid[])', () => {
    const writers = grep('(INTO|UPDATE) time_entries', 'src/*.ts', 'pages/*.ts');
    const adds = writers.flatMap((f) => [...code(f).matchAll(/(?:INTO|UPDATE) time_entries[^`]*?approval_add_author\([^,]+, \$\{([^}]*)\}/g)]
      .map((m) => `${f}: ${m[1]}`));
    expect(adds).toHaveLength(3);
    expect(adds.filter((a) => !a.includes(': timeEntryAuthor('))).toEqual([]);
  });
});
