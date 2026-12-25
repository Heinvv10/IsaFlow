/**
 * A supplier payment from a bank line against supplier credit notes: every route holds the supplier's bills before its
 * journal takes a number, as raising a note does, so neither can deadlock the other.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import { createSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceService';
import { approveSupplierInvoice } from '@/modules/accounting/services/ap/supplierInvoiceWorkflowService';
import { createCreditNote } from '@/modules/accounting/services/ar/creditNoteService';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { createAndPostAsPreviewed } from '@/modules/accounting/services/ap/supplierCreditNotePreview';
import { allocateTransaction } from '@/modules/accounting/services/bank/bankAllocationService';
import { splitAllocateTransaction } from '@/modules/accounting/services/bank/bankSplitAllocate';
import { reallocateReconciledTransaction } from '@/modules/accounting/services/bank/bankReallocationService';
import { reverseLinesJudged } from '@/modules/accounting/services/bank/reverseLinesCreditLast';
import { reverseReconciledTransaction } from '@/modules/accounting/services/bank/bankReverseReconciled';
import { holdBillsForSupplierPayments, preLockSupplierPayments, preLockSweepSupplierPayments } from '@/modules/accounting/services/bank/supplierPaymentPrelock';
import { completeReconciliation, startReconciliation } from '@/modules/accounting/services/bank/bankReconciliationService';
import { applyRules } from '@/modules/accounting/services/bank/bankRulesService';
import { bulkAllocateBankTransactionsTool } from '@/lib/mcp/tools/writeBankBulkAllocate';
import type { McpToolContext } from '@/lib/mcp/types';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { dropFixtureMember, inTx, seedBankTx, seedFixture, seedFixtureMember, seedSupplier, type Fixture } from './helpers/l1FifoFixture';

vi.mock('@/lib/auth', () => ({ withAuth: (fn: unknown) => fn, withWriteAccess: (fn: unknown) => fn }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (fn: unknown) => fn }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (fn: unknown) => fn }));

const describeIfDisposable = describe.skipIf(!isDisposableDb());

type Row = Record<string, unknown>;
let fx: Fixture;
let seq = 0;
let expenseId = '';

const asUser = <T,>(run: () => Promise<T>): Promise<T> => inTx(fx, async () => {
  await sql`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: fx.userId, role: 'authenticated', session_id: crypto.randomUUID() })}, true),
    set_config('app.current_company_id', ${fx.companyId}, true)`;
  return run();
});
const mcp = () => ({ companyId: fx.companyId, userId: fx.userId, tokenJti: 'jti', companyRole: 'owner', scopes: ['write:banking'] }) as unknown as McpToolContext;

async function bill(supplierId: string, amount = 1000): Promise<string> {
  const created = await asUser(() => createSupplierInvoice(fx.companyId, { supplierId, invoiceNumber: `PAIR${++seq}-${fx.tag}`.slice(0, 50),
    invoiceDate: '2026-06-01', taxRate: 15, items: [{ description: 'Line', quantity: 1, unitPrice: amount, taxRate: 15, glAccountId: expenseId }] }, fx.userId));
  await asUser(() => approveSupplierInvoice(fx.companyId, created.id, fx.userId));
  return created.id;
}
const note = (supplierId: string, billId: string) => ({ type: 'supplier' as const, supplierId, supplierInvoiceId: billId,
  creditDate: '2026-06-10', subtotal: 1, taxRate: 15 });
const draft = (s: string, b: string) => asUser(() => createCreditNote(fx.companyId, note(s, b), fx.userId));
const post = (id: string) => asUser(() => approveCreditNote(fx.companyId, id, fx.userId));
const line = () => seedBankTx(fx, { date: '2026-06-15', amount: -10, description: `PAY${++seq}X` });
const lineInTx = () => asUser(line);
const description = async (tx: string) => String(((await sql`SELECT description FROM bank_transactions WHERE id = ${tx}::UUID`) as Row[])[0]!.description);

/** Every route from a bank line to a supplier payment; `prepare` seeds it, the result posts it. */
const ROUTES: Record<string, (supplierId: string, billId: string) => Promise<() => Promise<unknown>>> = {
  'allocate one line naming the bill': async (s, b) => {
    const tx = await lineInTx();
    return () => asUser(() => allocateTransaction(fx.companyId, tx, '', fx.userId, undefined, 'supplier', s,
      undefined, undefined, undefined, undefined, b));
  },
  'bulk allocate (MCP) naming the bill': async (s, b) => {
    const batch = await mixedBatch(s, b);
    return async () => expect(await batch()).toBe(2);
  },
  'allocate one line': async (s) => {
    const tx = await lineInTx();
    return () => asUser(() => allocateTransaction(fx.companyId, tx, '', fx.userId, undefined, 'supplier', s));
  },
  'split a line': async (s) => {
    const tx = await lineInTx();
    return () => asUser(() => splitAllocateTransaction(fx.companyId, tx, [{ contactType: 'supplier', contactId: s, amount: 10 }], fx.userId));
  },
  // Only a reconciled line can be reallocated: a bank of its own, reconciled on that one line.
  'reallocate a line': async (s) => {
    const bank = String(((await asUser(() => sql`INSERT INTO gl_accounts (company_id, account_code, account_name, account_type,
        account_subtype, normal_balance, is_active) VALUES (${fx.companyId}::UUID, ${`8${++seq}`}, ${`Bank ${seq} ${fx.tag}`},
        'asset', 'bank', 'debit', true) RETURNING id`)) as Row[])[0]!.id);
    const tx = await lineInTx();
    await asUser(() => sql`UPDATE bank_transactions SET bank_account_id = ${bank}::UUID WHERE id = ${tx}::UUID`);
    const { journalEntryId } = await asUser(() => allocateTransaction(fx.companyId, tx, expenseId, fx.userId, undefined, 'account'));
    await asUser(() => sql`UPDATE bank_transactions SET reviewed_at = NOW(), reviewed_by = ${fx.userId}::UUID WHERE id = ${tx}::UUID`);
    const rec = await asUser(() => startReconciliation(fx.companyId, bank, '2026-06-30', -10, fx.userId));
    await asUser(() => completeReconciliation(fx.companyId, rec.id, fx.userId));
    return () => asUser(() => reallocateReconciledTransaction(fx.companyId, tx, fx.userId, { kind: 'supplier', supplierId: s },
      { expectedJournalEntryId: journalEntryId }));
  },
  'a bank rule': async (s) => {
    const tx = await lineInTx();
    const pattern = (await asUser(() => description(tx))).split(' ')[0]!;
    await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, supplier_id, auto_create_entry, created_by)
      VALUES (${fx.companyId}::UUID, ${`rule ${pattern}`}, 'description', 'contains', ${pattern}, ${s}::UUID, true, ${fx.userId}::UUID)`);
    return async () => {
      const out = await asUser(() => applyRules(fx.companyId, fx.bankAccountId, fx.userId));
      await asUser(() => sql`DELETE FROM bank_categorisation_rules WHERE company_id = ${fx.companyId}::UUID AND rule_name = ${`rule ${pattern}`}`);
      expect(out.applied).toBe(1);
    };
  },
  // The batch posts in id order: the account line numbers its journal before the supplier line is reached.
  'bulk allocate (MCP)': async (s) => {
    const batch = await mixedBatch(s);
    return async () => expect(await batch()).toBe(2);
  },
};

/** An account line, then a supplier line, through the bulk tool; the result is how many posted. */
async function mixedBatch(supplierId: string, billId?: string): Promise<() => Promise<number>> {
  const id = (first: string) => `${first}${crypto.randomUUID().slice(1)}`;
  const [first, second] = [id('0'), id('f')];
  for (const tx of [first, second]) await asUser(() => seedBankTx(fx, { id: tx, date: '2026-06-15', amount: -10, description: `BULK${++seq}` }));
  return () => asUser(async () => {
    const res = await bulkAllocateBankTransactionsTool.handler({ idempotency_key: `pair-${++seq}`, allocations: [
      { transaction_id: first, alloc_type: 'account', contra_account_id: expenseId },
      { transaction_id: second, alloc_type: 'supplier', entity_id: supplierId, ...(billId ? { invoice_id: billId } : {}) }] }, mcp());
    const text = (res as { content: { text: string }[] }).content[0]!.text;
    return JSON.parse(text).posted as number;
  });
}

/** One request paying two suppliers. */
const MANY: Record<string, (supplierIds: string[]) => Promise<() => Promise<unknown>>> = {
  split: async (ids) => {
    const tx = await lineInTx();
    return () => asUser(() => splitAllocateTransaction(fx.companyId, tx,
      ids.map((contactId) => ({ contactType: 'supplier' as const, contactId, amount: 5 })), fx.userId));
  },
  rule: async (ids) => {
    const patterns: string[] = [];
    for (const id of ids) {
      const pattern = (await asUser(async () => description(await line()))).split(' ')[0]!;
      patterns.push(pattern);
      await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, supplier_id, auto_create_entry, created_by)
        VALUES (${fx.companyId}::UUID, ${`rule ${pattern}`}, 'description', 'contains', ${pattern}, ${id}::UUID, true, ${fx.userId}::UUID)`);
    }
    return async () => {
      await asUser(() => applyRules(fx.companyId, fx.bankAccountId, fx.userId));
      for (const p of patterns) await asUser(() => sql`DELETE FROM bank_categorisation_rules WHERE company_id = ${fx.companyId}::UUID AND rule_name = ${`rule ${p}`}`);
    };
  },
  bulk: async (ids) => {
    const txs = [await lineInTx(), await lineInTx()];
    return () => asUser(() => bulkAllocateBankTransactionsTool.handler({ idempotency_key: `many-${++seq}`,
      allocations: ids.map((entity_id, i) => ({ transaction_id: txs[i], alloc_type: 'supplier', entity_id })) }, mcp()));
  },
};

/** Lock something on another connection, start `run`, wait until it is stuck, look, then let it through. */
async function whileHeld<T>(lock: (q: (text: string, values?: unknown[]) => Promise<unknown>) => Promise<unknown>,
  run: () => Promise<unknown>, look: () => Promise<T>): Promise<T> {
  const holder = await fx.pool.connect();
  try {
    await holder.query('BEGIN');
    await lock((text, values) => holder.query(text, values));
    const running = run();
    running.catch(() => undefined);
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    await vi.waitFor(async () => expect((await fx.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1::INT = ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBeGreaterThan(0), { timeout: 4000 });
    const seen = await look();
    await holder.query('COMMIT');
    await running;
    return seen;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}
async function billIsFree(billId: string): Promise<boolean> {
  const client = await fx.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE NOWAIT', [billId]);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === '55P03') return false;
    throw err;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** A route run the way withAuth runs it: one transaction, committed below 500. `atAnswer` is read before it ends. */
async function route(path: string, body: Row, atAnswer: () => Promise<unknown> = async () => undefined) {
  const handler = ((await import(path)) as { default: (req: unknown, res: unknown) => Promise<unknown> }).default;
  const state = { status: 200, body: {} as Row, seen: undefined as unknown };
  const res = { status: (c: number) => { state.status = c; return res; }, json: (b: Row) => { state.body = b; return res; },
    setHeader: () => res, end: () => res };
  await asUser(async () => {
    await handler({ method: 'POST', query: {}, headers: {}, companyId: fx.companyId, user: { id: fx.userId }, body }, res);
    state.seen = await atAnswer();
    if (state.status >= 500) throw new Error('rolled back');
  }).catch((err: Error) => { if (err.message !== 'rolled back') throw err; });
  return state;
}
/** Hold one bill on another connection for as long as `run` takes. */
async function withBillHeld<T>(billId: string, run: () => Promise<T>): Promise<T> {
  const holder = await fx.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [billId]);
    return await run();
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}
const ledger = async () => (await sql`SELECT (SELECT count(*) FROM gl_journal_entries WHERE company_id = ${fx.companyId}::UUID) AS journals,
  (SELECT count(*) FROM bank_transactions WHERE company_id = ${fx.companyId}::UUID AND status <> 'imported') AS booked,
  (SELECT count(*) FROM bank_categorisation_rules WHERE company_id = ${fx.companyId}::UUID) AS rules`) as Row[];

describeIfDisposable('supplier payments from bank lines against supplier credit notes', () => {
  beforeAll(async () => {
    fx = await seedFixture('cnpairs', process.env.DATABASE_URL!);
    await seedFixtureMember(fx);
    expenseId = String(((await sql`
      INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, normal_balance, is_active)
      VALUES (${fx.companyId}::UUID, '5999', ${`Own ${fx.tag}`}, 'expense', 'debit', true) RETURNING id`) as Row[])[0]!.id);
  });
  // The posted documents stay in the throwaway cluster.
  afterAll(async () => { if (fx) { await dropFixtureMember(fx).catch(() => undefined); await fx.pool.end(); } });

  it.each(Object.keys(ROUTES))('%s waits for a held bill without holding the number key', async (name) => {
    const [s, other] = [await seedSupplier(fx, `held ${name}`), await seedSupplier(fx, `other ${name}`)];
    const [b, b2] = [await bill(s), await bill(other)];
    const run = await ROUTES[name]!(s, b);
    let probe: Promise<unknown> = Promise.resolve();
    const number = await whileHeld((q) => q('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [b]), run, async () => {
      probe = draft(other, b2);
      return Promise.race([probe.then(() => 'free'), new Promise((r) => setTimeout(() => r('held'), 2000))]);
    });
    await probe;
    expect(number).toBe('free');
  }, 30_000);

  it.each(Object.keys(ROUTES))('%s while notes on the same bill are drafted, posted and cancelled: all succeed', async (name) => {
    const failures: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      const s = await seedSupplier(fx, `round ${name} ${round}`);
      const b = await bill(s);
      const [saved, posted] = [await draft(s, b), await draft(s, b)];
      await post(posted.id);
      const run = await ROUTES[name]!(s, b);
      const out = await Promise.allSettled([run(), draft(s, b), draft(s, b), post(saved.id),
        asUser(() => cancelCreditNote(fx.companyId, posted.id, fx.userId))]);
      for (const o of out) if (o.status === 'rejected') failures.push((o.reason as Error).message);
    }
    expect(failures).toEqual([]);
  }, 90_000);

  // Two suppliers, the lowest bill id belonging to the higher supplier id: taken bill by bill in supplier order, another
  // bill is already held while the request waits for the lowest one.
  it.each(['split', 'rule', 'bulk'])('a %s over two suppliers takes all their bills in one id order', async (kind) => {
    const [a, z] = [await seedSupplier(fx, `${kind} one`), await seedSupplier(fx, `${kind} two`)].sort();
    const first = await bill(a!);
    let lowest = await bill(z!);
    while (lowest > first) lowest = await bill(z!);
    const run = await MANY[kind]!([a!, z!]);
    const free = await whileHeld((q) => q('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [lowest]), run, () => billIsFree(first));
    expect(free).toBe(true);
  }, 60_000);

  // One bill held past the wait: nothing of the batch is booked, nobody else fails, and the same batch then books once.
  it('a bulk batch with one bill held past the wait is refused whole, then books once', async () => {
    const supplier = await seedSupplier(fx, 'busy');
    const [free, busy] = [await bill(supplier), await bill(supplier)];
    const txs = [await lineInTx(), await lineInTx(), await lineInTx()];
    const run = () => asUser(() => bulkAllocateBankTransactionsTool.handler({ idempotency_key: `busy-${fx.tag}`, allocations: [
      { transaction_id: txs[0], alloc_type: 'account', contra_account_id: expenseId },
      { transaction_id: txs[1], alloc_type: 'supplier', entity_id: supplier, invoice_id: free },
      { transaction_id: txs[2], alloc_type: 'supplier', entity_id: supplier, invoice_id: busy }] }, mcp()));
    const books = async () => (await fx.pool.query(`SELECT (SELECT count(*) FROM gl_journal_entries WHERE company_id = $1) AS journals,
      (SELECT count(*) FROM bank_transactions WHERE company_id = $1 AND status <> 'imported') AS booked`, [fx.companyId])).rows[0];
    const before = await books();
    const holder = await fx.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [busy]);
      const refused = run();
      refused.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1000));
      const other = draft(supplier, free);
      await expect(refused).rejects.toThrow(/busy.*nothing was booked/i);
      await other;
      expect(await books()).toEqual(before);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    await run();
    expect(await books()).toEqual({ journals: String(Number(before.journals) + 3), booked: String(Number(before.booked) + 3) });
  }, 40_000);

  it('undoing several lines takes all their bills before the first reversal takes a number', async () => {
    const [a, z, other] = [await seedSupplier(fx, 'undo one'), await seedSupplier(fx, 'undo two'), await seedSupplier(fx, 'undo other')];
    const [, held, elsewhere] = [await bill(a), await bill(z), await bill(other)];
    const lines: { id: string; journalEntryId: string }[] = [];
    for (const supplier of [a, z]) {
      const id = await lineInTx();
      const out = await asUser(() => allocateTransaction(fx.companyId, id, '', fx.userId, undefined, 'supplier', supplier));
      lines.push({ id, journalEntryId: out.journalEntryId });
    }
    let probe: Promise<unknown> = Promise.resolve();
    const number = await whileHeld((q) => q('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [held]),
      () => asUser(() => reverseLinesJudged(fx.companyId, lines, (id) => reverseReconciledTransaction(fx.companyId, id, fx.userId))),
      async () => {
        probe = draft(other, elsewhere);
        return Promise.race([probe.then(() => 'free'), new Promise((r) => setTimeout(() => r('held'), 2000))]);
      });
    await probe;
    expect(number).toBe('free');
  }, 40_000);

  // A rule run skips only the lines of a supplier with a busy bill: no journal for them, the rest posts, the next run takes them.
  it('a rule run skips the lines of busy bills after one short wait, names them, and the next run posts them', async () => {
    const suppliers = [await seedSupplier(fx, 'sweep free'), await seedSupplier(fx, 'sweep busy 1'), await seedSupplier(fx, 'sweep busy 2'), await seedSupplier(fx, 'sweep busy 3')];
    const bills: string[] = [];
    const lines: string[] = [];
    const patterns: string[] = [];
    for (const supplier of suppliers) {
      bills.push(await bill(supplier));
      const tx = await lineInTx();
      lines.push(tx);
      const pattern = (await asUser(() => description(tx))).split(' ')[0]!;
      patterns.push(pattern);
      await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, supplier_id, auto_create_entry, created_by)
        VALUES (${fx.companyId}::UUID, ${`rule ${pattern}`}, 'description', 'contains', ${pattern}, ${supplier}::UUID, true, ${fx.userId}::UUID)`);
    }
    const before = await asUser(ledger);
    const holder = await fx.pool.connect();
    let out: Awaited<ReturnType<typeof applyRules>>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM supplier_invoices WHERE id = ANY($1::uuid[]) FOR UPDATE', [bills.slice(1)]);
      const started = Date.now();
      out = await asUser(() => applyRules(fx.companyId, fx.bankAccountId, fx.userId));
      expect(Date.now() - started).toBeLessThan(5000); // one wait for the set, not one per busy bill
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect(out).toMatchObject({ applied: 1, autoPostSkippedLocked: 3 });
    expect(out.autoPostBusyBillLines!.map((l) => l.bankTransactionId).sort()).toEqual(lines.slice(1).sort());
    expect(out.autoPostBusyBillLines![0]!.reason).toMatch(/next run/);
    expect(Number((await asUser(ledger))[0]!.journals)).toBe(Number(before[0]!.journals) + 1);
    const next = await asUser(() => applyRules(fx.companyId, fx.bankAccountId, fx.userId));
    expect(next).toMatchObject({ applied: 3, autoPostSkippedLocked: 0 });
    for (const p of patterns) await asUser(() => sql`DELETE FROM bank_categorisation_rules WHERE company_id = ${fx.companyId}::UUID AND rule_name = ${`rule ${p}`}`);
  }, 40_000);

  it('a bulk cancel answers per bill: the busy one as busy, the rest cancelled, no number held while it waits', async () => {
    const [supplier, other] = [await seedSupplier(fx, 'bulk cancel'), await seedSupplier(fx, 'bulk cancel other')];
    const [a, b, c, elsewhere] = [await bill(supplier), await bill(supplier), await bill(supplier), await bill(other)];
    const ordered = [a, b, c].sort();
    let probe: Promise<unknown> = Promise.resolve();
    const out = await withBillHeld(ordered[1]!, async () => {
      const running = route('../../pages/api/accounting/supplier-invoices-bulk-action', { action: 'cancel', invoiceIds: ordered });
      await new Promise((r) => setTimeout(r, 1500));
      probe = draft(other, elsewhere);
      expect(await Promise.race([probe.then(() => 'free'), new Promise((r) => setTimeout(() => r('held'), 2000))])).toBe('free');
      return running;
    });
    await probe;
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    const results = (out.body as { data: { results: { invoiceId: string; ok: boolean; error?: string }[] } }).data.results;
    expect(results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(results[1]!.error).toMatch(/busy/i);
  }, 40_000);

  it('a new note takes the bill journal accounts before the bill', async () => {
    const s = await seedSupplier(fx, 'accounts');
    const b = await bill(s);
    const free = await whileHeld((q) => q(`SELECT 1 FROM gl_accounts WHERE id IN (SELECT l.gl_account_id FROM gl_journal_lines l
      JOIN supplier_invoices si ON si.gl_journal_entry_id = l.journal_entry_id WHERE si.id = $1) FOR UPDATE`, [b]),
      () => draft(s, b), () => billIsFree(b));
    expect(free).toBe(true);
  }, 30_000);

  it('create and post asks for the bill\'s note key before it holds the bill, as posting a draft does', async () => {
    const s = await seedSupplier(fx, 'key');
    const b = await bill(s);
    const free = await whileHeld((q) => q('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`isaflow.credit_note_approve.invoice:${b}`]),
      () => asUser(() => createAndPostAsPreviewed(fx.companyId, fx.userId, note(s, b), undefined)), () => billIsFree(b));
    expect(free).toBe(true);
  }, 30_000);

  it('holds no bill of another company, even one a payment names', async () => {
    const s = await seedSupplier(fx, `co ${++seq}`);
    const b = await bill(s);
    expect(await asUser(async () => {
      await holdBillsForSupplierPayments(crypto.randomUUID(), [{ billId: b }]);
      return billIsFree(b);
    })).toBe(true);
    expect(await asUser(async () => {
      await holdBillsForSupplierPayments(fx.companyId, [{ billId: b }]);
      return billIsFree(b);
    })).toBe(false);
  });

  it('a line that applies nothing takes no bill and is not skipped for a busy one', async () => {
    const s = await seedSupplier(fx, `none ${++seq}`);
    const b = await bill(s);
    const [none, fifo] = [await lineInTx(), await lineInTx()];
    expect(await asUser(async () => {
      await preLockSupplierPayments(fx.companyId, [{ id: none, supplierId: s, autoApply: 'none' }]);
      return billIsFree(b);
    })).toBe(true);
    const skipped = await withBillHeld(b, () => asUser(() => preLockSweepSupplierPayments(fx.companyId,
      [{ id: none, supplierId: s, autoApply: 'none' }, { id: fifo, supplierId: s }])));
    expect([...skipped]).toEqual([fifo]);
  });

  it('a pending line takes no bill', async () => {
    const s = await seedSupplier(fx, `pending ${++seq}`);
    const b = await bill(s);
    const [tx, connection] = [crypto.randomUUID(), crypto.randomUUID()];
    await asUser(async () => {
      await sql`INSERT INTO bank_feed_connections (id, company_id, bank_account_id, provider, status, is_active)
        VALUES (${connection}::UUID, ${fx.companyId}::UUID, ${fx.bankAccountId}::UUID, 'test_provider', 'active', true)`;
      await sql`INSERT INTO bank_transactions (id, company_id, bank_account_id, transaction_date, amount, description,
          bank_feed_connection_id, provider_transaction_id, feed_state)
        VALUES (${tx}::UUID, ${fx.companyId}::UUID, ${fx.bankAccountId}::UUID, '2026-06-15', -10, ${`PENDING ${fx.tag}`},
          ${connection}::UUID, ${`p-${tx}`}, 'pending')`;
    });
    expect(await asUser(async () => {
      await preLockSupplierPayments(fx.companyId, [{ id: tx, supplierId: s }]);
      return billIsFree(b);
    })).toBe(true);
  });

  it.each([
    ['an allocation', preLockSupplierPayments],
    ['a rule run', preLockSweepSupplierPayments],
  ] as const)('%s waits for a bill that is released in time', async (_name, preLock) => {
    const s = await seedSupplier(fx, `wait ${++seq}`);
    const b = await bill(s);
    const tx = await lineInTx();
    const holder = await fx.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [b]);
      const released = new Promise((r) => setTimeout(r, 700)).then(() => holder.query('COMMIT'));
      const busy = await asUser(async () => {
        const out = await preLock(fx.companyId, [{ id: tx, supplierId: s }]);
        expect(await billIsFree(b)).toBe(false);
        return out;
      });
      await released;
      expect([...(busy ?? [])]).toEqual([]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  /** `count` suppliers, each with one bill, one line and one rule; bills in id order. */
  async function sweepSet(tag: string, count: number) {
    const made: { bill: string; line: string; pattern: string }[] = [];
    for (let i = 0; i < count; i += 1) {
      const supplier = await seedSupplier(fx, `${tag} ${++seq}`);
      const billId = await bill(supplier);
      const tx = await lineInTx();
      const pattern = (await asUser(() => description(tx))).split(' ')[0]!;
      await asUser(() => sql`INSERT INTO bank_categorisation_rules (company_id, rule_name, match_field, match_type, match_pattern, supplier_id, auto_create_entry, created_by)
        VALUES (${fx.companyId}::UUID, ${`rule ${pattern}`}, 'description', 'contains', ${pattern}, ${supplier}::UUID, true, ${fx.userId}::UUID)`);
      made.push({ bill: billId, line: tx, pattern });
    }
    return made.sort((a, b) => (a.bill < b.bill ? -1 : 1));
  }
  const sweep = () => asUser(() => applyRules(fx.companyId, fx.bankAccountId, fx.userId));
  const skippedLines = (out: Awaited<ReturnType<typeof applyRules>>) => (out.autoPostBusyBillLines ?? []).map((l) => l.bankTransactionId).sort();
  const paid = async (ids: string[]) => ((await asUser(() => sql`SELECT amount_paid FROM supplier_invoices WHERE id = ANY(${ids}::UUID[])`)) as Row[])
    .map((r) => Number(r.amount_paid));
  const dropRules = (made: { pattern: string }[]) => asUser(async () => {
    for (const m of made) await sql`DELETE FROM bank_categorisation_rules WHERE company_id = ${fx.companyId}::UUID AND rule_name = ${`rule ${m.pattern}`}`;
  });
  /** Another connection holding one bill until it is told to let go. */
  async function holding(billId: string) {
    const client = await fx.pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [billId]);
    return async () => { await client.query('ROLLBACK'); client.release(); };
  }

  it('with one busy bill and no other request, a rule run skips exactly that line', async () => {
    const made = await sweepSet('one busy', 3);
    const release = await holding(made[1]!.bill);
    const out = await sweep().finally(release);
    expect(out).toMatchObject({ applied: 2, autoPostSkippedLocked: 1 });
    expect(skippedLines(out)).toEqual([made[1]!.line]);
    await asUser(() => sql`UPDATE bank_transactions SET status = 'excluded' WHERE id = ${made[1]!.line}::UUID`);
    await dropRules(made);
  }, 40_000);

  it('the next rule run posts every skipped line once, whether its bill was busy or a peer took it late', async () => {
    const made = await sweepSet('both kinds', 3);
    // The lowest bill uses up the wait, so the highest, held by a peer when the run reaches it, is left too.
    const releases = [await holding(made[0]!.bill), await holding(made[2]!.bill)];
    const first = await sweep().finally(async () => { for (const r of releases) await r(); });
    expect(first).toMatchObject({ applied: 1, autoPostSkippedLocked: 2 });
    expect(skippedLines(first)).toEqual([made[0]!.line, made[2]!.line].sort());
    expect(await sweep()).toMatchObject({ applied: 2, autoPostSkippedLocked: 0 });
    expect(await sweep()).toMatchObject({ applied: 0 });
    expect(await paid(made.map((m) => m.bill))).toEqual([10, 10, 10]);
    await dropRules(made);
  }, 40_000);

  it('a rule run keeps a bill it has taken while it waits for a busy one, so a peer queued on it cannot take it away', async () => {
    const made = await sweepSet('keeps', 2);
    const [free, busy] = [made[0]!, made[1]!];
    const holder = await fx.pool.connect();
    const peer = await fx.pool.connect();
    const blockedBy = async (client: typeof holder) => {
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      return () => vi.waitFor(async () => expect((await fx.pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1::INT = ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBeGreaterThan(0), { timeout: 1500, interval: 20 });
    };
    let queued: Promise<unknown> = Promise.resolve();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [busy.bill]);
      const sweepWaits = await blockedBy(holder);
      const running = sweep();
      running.catch(() => undefined);
      await sweepWaits();
      await peer.query('BEGIN');
      // Keeps the bill, as a note or a payment does until it commits.
      queued = peer.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [free.bill]);
      queued.catch(() => undefined);
      const out = await running;
      expect(out).toMatchObject({ applied: 1, autoPostSkippedLocked: 1 });
      expect(skippedLines(out)).toEqual([busy.line]);
    } finally {
      await queued.catch(() => undefined);
      await peer.query('ROLLBACK').catch(() => undefined);
      peer.release();
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    await asUser(() => sql`UPDATE bank_transactions SET status = 'excluded' WHERE id = ${busy.line}::UUID`);
    await dropRules(made);
  }, 40_000);

  it.each([
    ['drafting a note on', async (s: string, b: string) => () => draft(s, b)],
    ['posting a note on', async (s: string, b: string) => { const saved = await draft(s, b); return () => post(saved!.id); }],
    ['paying', async (s: string) => { const tx = await asUser(() => seedBankTx(fx, { date: '2026-06-15', amount: -5, description: `OTHER${++seq}Z` }));
      return () => asUser(() => allocateTransaction(fx.companyId, tx, '', fx.userId, undefined, 'supplier', s)); }],
  ])('a user %s a bill a waiting rule run holds is made to wait, then succeeds', async (_name, prepare) => {
    const made = await sweepSet('held', 2);
    const [free, busy] = [made[0]!, made[1]!];
    const supplier = String(((await asUser(() => sql`SELECT supplier_id::TEXT AS id FROM supplier_invoices WHERE id = ${free.bill}::UUID`)) as Row[])[0]!.id);
    const act = await prepare(supplier, free.bill);
    const release = await holding(busy.bill);
    try {
      const running = sweep();
      running.catch(() => undefined);
      await vi.waitFor(async () => expect(await billIsFree(free.bill)).toBe(false), { timeout: 1500, interval: 20 });
      const started = Date.now();
      await act();
      const waited = Date.now() - started;
      process.stdout.write(`PEERWAIT ${_name} waited ${waited} ms and succeeded\n`);
      expect(waited).toBeGreaterThan(1000);
      expect(waited).toBeLessThan(5000);
      expect(skippedLines(await running)).toEqual([busy.line]);
    } finally {
      await release();
    }
    await asUser(() => sql`UPDATE bank_transactions SET status = 'excluded' WHERE id = ${busy.line}::UUID`);
    await dropRules(made);
  }, 40_000);
});
