/**
 * supplier_payments and customer_payments hold actor ids as TEXT (1065), so a writer of either records the caller's
 * own id. `resolveUserUuid` answers ANOTHER account's id for an id that is not UUID-shaped, so no writer of these
 * rows may call it. The behaviour is pinned for two writers in their own suites; this covers the rest.
 */
import { execFileSync } from 'node:child_process';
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
});
