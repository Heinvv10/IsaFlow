/**
 * supplier_payments and customer_payments hold actor ids as TEXT (1065), so a writer of either records the caller's
 * own id. `resolveUserUuid` answers ANOTHER account's id for an id that is not UUID-shaped, so no writer of these
 * rows may call it, and each binds the user it was given to every actor column, whatever the helper that would replace it
 * is called. The behaviour is pinned for two writers in their own suites; this covers the rest.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Files under src/ and pages/ matching the pattern (git grep, so it stays cheap on a loaded box). */
const filesMatching = (pattern: string): string[] =>
  execFileSync('git', ['grep', '-lE', pattern, '--', 'src/*.ts', 'pages/*.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);

describe('writers of subledger payment rows', () => {
  it("never swap the caller's id for a stand-in", () => {
    const writers = filesMatching('INSERT INTO (supplier_payments|customer_payments)\\b|insertCustomerBankReceipt\\(');
    // The helper by name, and an inline copy of its fallback read.
    const standIns = new Set(filesMatching('resolveUserUuid\\(|FROM users WHERE id::TEXT ~'));
    expect(writers.length).toBeGreaterThan(5);
    expect(standIns.size).toBeGreaterThan(0);
    expect(writers.filter((f) => standIns.has(f))).toEqual([]);
  });

  /** `a, f(b, c), ${d}` at its top-level commas. */
  const items = (list: string): string[] => {
    const out = [''];
    let depth = 0;
    for (const ch of list) {
      if ('({['.includes(ch)) depth += 1;
      if (')}]'.includes(ch)) depth -= 1;
      if (ch === ',' && depth === 0) out.push(''); else out[out.length - 1] += ch;
    }
    return out.map((x) => x.trim());
  };
  /** The text inside the bracket opening at or after `from`. */
  const inside = (text: string, from: number): string => {
    const open = text.indexOf('(', from);
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      if (text[i] === ')' && (depth -= 1) === 0) return text.slice(open + 1, i);
    }
    throw new Error('unclosed bracket');
  };

  it('bind the user they were given to every actor column', () => {
    const bound = filesMatching('INSERT INTO (supplier_payments|customer_payments)\\b').flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return [...text.matchAll(/INSERT INTO (?:supplier_payments|customer_payments)\b/g)].flatMap((m) => {
        const columns = items(inside(text, m.index));
        const values = items(inside(text, text.indexOf('VALUES', m.index)));
        expect(values, file).toHaveLength(columns.length);
        return columns.flatMap((c, i) => (c.endsWith('_by') ? [`${file.split('/').pop()} ${c} ${values[i]}`] : []));
      });
    });
    expect(bound.length).toBeGreaterThanOrEqual(16);
    // customerBankReceipt takes the user as createdBy (next test); the gateway's receipt is the gateway's own actor.
    expect(bound.filter((b) => !b.endsWith(' ${userId}')).sort()).toEqual([
      'customerBankReceipt.ts confirmed_by ${r.createdBy}', 'customerBankReceipt.ts created_by ${r.createdBy}',
      'gatewayInvoiceReceiptService.ts created_by ${actorId}']);
  });

  it('hand it to the shared bank receipt, and never give the name to another value', () => {
    const callers = filesMatching('insertCustomerBankReceipt\\(').filter((f) => !f.endsWith('/customerBankReceipt.ts'));
    expect(callers).toHaveLength(3);
    for (const file of callers) {
      const text = readFileSync(file, 'utf8');
      expect(inside(text, text.indexOf('insertCustomerBankReceipt(')), file).toMatch(/\bcreatedBy: userId,/);
    }
    const writers = [...callers, ...filesMatching('INSERT INTO (supplier_payments|customer_payments)\\b')];
    expect(writers.filter((f) => /\b(const|let|var) userId\b|\buserId = /.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
});
