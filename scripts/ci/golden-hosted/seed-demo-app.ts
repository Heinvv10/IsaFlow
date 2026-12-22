/**
 * seed-demo-app — fills the hosted Golden Paths Demo company with the master
 * data and transactions the suite's read-only specs expect, THROUGH THE APP:
 * the routes a user's clicks reach, so every gate, trigger, numbering rule and
 * posting path runs and the subledgers and the GL stay in step. Nothing is
 * written to a table directly. up.sh + seed-demo.sql made the company; this
 * runs against the booted dev server, logged in as the run's E2E admin.
 *
 *   BASE_URL=http://localhost:<port> E2E_ADMIN_EMAIL=.. E2E_ADMIN_PASSWORD=.. \
 *     bun scripts/ci/golden-hosted/seed-demo-app.ts
 *
 * Why this much: velo's Demo holds years of data and several specs measure
 * volume (x-contrast-sweep floors: 500 texts on ap-aging, 150 on
 * supplier-invoices; p-type-money's income statement; n-a11y's bank list;
 * payroll needs an employee with pay). The volume mirrors what a fresh
 * company needs to clear those floors, not what velo holds.
 *
 *   8 suppliers, 80 supplier invoices created and approved, 10 posted
 *   journals (one a month), 200 bank statement rows imported as one CSV,
 *   4 customers, 12 approved customer invoices, the 0GP-Golden-Supplier, 1 employee on a basic salary,
 *   1 Sage migration session.
 */
import { randomUUID } from 'node:crypto';
import { CUSTOMER_INVOICES, FIXTURE_SUPPLIER, seedCustomerInvoices, seedFixtureSupplier } from './seed-golden-fixtures';
import { MARK, NOTHING, missing, type Progress } from './seedMarkers';

export interface SeedCounts { suppliers: number; invoices: number; journals: number; bankRows: number; customers: number }
const COUNTS: SeedCounts = { suppliers: 8, invoices: 80, journals: 10, bankRows: 200, customers: 4 };

const pad = (n: number): string => String(n).padStart(2, '0');

/** The last 10 complete calendar months before `now` (UTC), 'YYYY-MM', oldest first. */
export function seedMonths(now: Date): string[] {
  const here = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const months: string[] = [];
  for (let back = 10; back >= 1; back--) {
    const at = here - back;
    months.push(`${Math.floor(at / 12)}-${pad((at % 12) + 1)}`);
  }
  return months;
}

/** Item i (1-based) on day 3..20 of one of `months`, round robin. */
export const seedDate = (months: string[], i: number): string => `${months[(i - 1) % months.length]}-${pad(3 + ((i * 7) % 18))}`;

const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

interface Envelope { success?: boolean; data?: unknown }

function parseEnvelope(text: string): Envelope | null {
  try {
    return JSON.parse(text) as Envelope;
  } catch {
    return null; // not JSON: the caller reports the status and the text
  }
}

/** A logged-in client of the dev server: cookie jar, CSRF double-submit, {success,data} unwrapping. */
export class Client {
  private readonly jar = new Map<string, string>();
  /** `timeoutMs` > 0 bounds every request (a hung app must not hold a run for ever); 0, the hosted CI default, leaves it to Playwright's own limits. */
  constructor(private readonly base: string, private readonly timeoutMs = 0) {}

  private signal(): AbortSignal | undefined { return this.timeoutMs > 0 ? AbortSignal.timeout(this.timeoutMs) : undefined; }

  private absorb(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(';')[0] ?? '';
      const i = kv.indexOf('=');
      if (i > 0) this.jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
  }

  private cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async login(email: string, password: string): Promise<void> {
    const res = await fetch(`${this.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: this.signal(),
    });
    this.absorb(res);
    if (res.status !== 200) throw new Error(`seed login failed: ${res.status}`);
    // The middleware issues the CSRF cookie on any routed request.
    this.absorb(await fetch(`${this.base}/accounting`, { headers: { cookie: this.cookie() }, redirect: 'manual', signal: this.signal() }));
    if (!this.jar.get('isaflow_csrf')) throw new Error('seed: no isaflow_csrf cookie after login');
  }

  async call<T = unknown>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { cookie: this.cookie(), 'content-type': 'application/json', 'x-csrf-token': this.jar.get('isaflow_csrf') ?? '' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: this.signal(),
    });
    const text = await res.text();
    const json = parseEnvelope(text);
    if (res.status < 200 || res.status >= 300 || json?.success === false) {
      throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    return (json?.data ?? json) as T;
  }

  get<T = unknown>(path: string): Promise<T> { return this.call<T>('GET', path); }
  post<T = unknown>(path: string, body?: unknown): Promise<T> { return this.call<T>('POST', path, body); }
  put<T = unknown>(path: string, body?: unknown): Promise<T> { return this.call<T>('PUT', path, body); }
}

function say(msg: string): void {
  process.stdout.write(`[golden-seed] ${msg}\n`);
}

/** Customers 1..counts.customers that `have` does not hold, made; @returns the ids of all of them, in index order. */
export async function seedCustomers(api: Client, counts: SeedCounts = COUNTS, have: Progress = NOTHING): Promise<string[]> {
  const ids = new Map(have.ids);
  for (const k of missing(counts.customers, have)) {
    const made = await api.post<{ id: string }>('/api/accounting/customers', { name: MARK.customer.build(k), email: `demo-customer-${k}@example.test` });
    ids.set(k, made.id);
  }
  return Array.from({ length: counts.customers }, (_, i) => ids.get(i + 1)!);
}

/** What exists of the employee on a basic salary: an earlier run may have stopped between any two of its three writes. */
export interface EmployeeState { componentId: string | null; employeeId: string | null; attached: boolean }

export async function seedEmployee(api: Client, have: EmployeeState = { componentId: null, employeeId: null, attached: false }): Promise<void> {
  const componentId = have.componentId
    ?? (await api.post<{ id: string }>('/api/payroll/components', { name: EMPLOYEE.component, sarsSourceCode: '3601', componentType: 'earning' })).id;
  const employeeId = have.employeeId ?? (await api.post<{ id: string }>('/api/payroll/employees', {
    firstName: 'Thandi', lastName: 'Nkosi', employeeNumber: EMPLOYEE.number, employmentType: 'permanent', startDate: '2025-03-01',
    idNumber: '9001015800086', taxNumber: '1234567890', dateOfBirth: '1990-01-01',
  })).id;
  if (!have.attached) await api.post(`/api/payroll/employees/${employeeId}/components`, { componentId, amount: 25000, effectiveFrom: '2025-03-01' });
}

/** The employee's component name and number: written here, found by the queries that look for them. */
export const EMPLOYEE = { component: 'Basic Salary', number: 'E001' } as const;

export async function seedPeople(api: Client, counts: SeedCounts = COUNTS): Promise<string[]> {
  const customerIds = await seedCustomers(api, counts);
  await seedEmployee(api);
  say(`${counts.customers} customers, 1 employee`);
  return customerIds;
}

/**
 * Months the golden e2e specs own, never given a seeded pay run: 2027-02 is PAYROLL_SANDBOX_MONTH
 * (tests/e2e/golden-paths/_api.ts), which h-payroll-run.spec.ts fails on when it already holds an approved run. The
 * close-agent specs choose the first open 2027-2029 period that is not that month, which is 2027-01 while January is open;
 * reserving it is the conservative choice. Keep this in step with those specs:
 * the unit test in tests/unit/ci/goldenHostedSeed.test.ts fails when PAYROLL_SANDBOX_MONTH leaves this list.
 */
export const RESERVED_PAYROLL_MONTHS: readonly string[] = ['2027-01', '2027-02'];

/**
 * One approved pay run for the newest past month, outside RESERVED_PAYROLL_MONTHS, whose tax year is loaded (create,
 * calculate, approve with the sole-approver clearance: the seed's admin is the company's only member). It gives the EMP201 something to sum, so the
 * z17 EMP201 drill has data on GitHub's hosted Demo, as dev's Demo has. Best effort, never fatal to the seed: a month
 * calculate refuses (tax tables not loaded for its year) is skipped for an older one. Once a month has calculated it is
 * the one: an approval failure is logged loudly and the seed stops there, so no older month gets a second run and the
 * calculated run is not left to look like a fallback. If no month calculates this logs and the seed carries on, and the
 * z17 EMP201 test then fails by name in CI.
 */
export async function seedPayRun(api: Client, months: string[]): Promise<void> {
  for (const ym of [...months].reverse()) {
    if (RESERVED_PAYROLL_MONTHS.includes(ym)) continue;
    const [year, month] = ym.split('-').map(Number) as [number, number];
    let runId: string;
    try {
      const run = await api.post<{ id: string }>('/api/payroll/runs', { month, year });
      runId = run.id;
      await api.post(`/api/payroll/runs/${runId}/calculate`);
    } catch (err) {
      say(`pay run for ${ym} not seeded: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      continue;
    }
    try {
      const request = await api.post<{ id: string; documentDigest: string }>('/api/accounting/approval-requests', {
        action: 'request', documentType: 'pay_run', documentId: runId,
      });
      await api.post('/api/accounting/approval-requests', { action: 'approve', requestId: request.id, expectedDigest: request.documentDigest });
      const plan = await api.get<{ planHash: string }>(`/api/payroll/runs/${runId}/journal-plan`);
      await api.post(`/api/payroll/runs/${runId}/approve`, { expectedPlanHash: plan.planHash });
      say(`1 approved pay run (${ym})`);
    } catch (err) {
      say(`WARNING: the ${ym} pay run calculated but could not be approved (${err instanceof Error ? err.message.slice(0, 200) : String(err)}); `
        + 'it is left calculated and no other month is tried. The z17 EMP201 drill test will fail in CI.');
    }
    return;
  }
  say('WARNING: no pay run seeded; the z17 EMP201 drill test will fail in CI');
}

/** What a stopped seed left of the suppliers and their approved invoices (the whole lot when nothing has run). */
export interface PurchasesProgress { suppliers: Progress; invoices: Progress }

export async function seedSuppliersAndInvoices(
  api: Client, months: string[], counts: SeedCounts = COUNTS, have: PurchasesProgress = { suppliers: NOTHING, invoices: NOTHING },
): Promise<void> {
  const supplierIds = new Map(have.suppliers.ids);
  for (const k of missing(counts.suppliers, have.suppliers)) {
    const made = await api.post<{ id: string }>('/api/accounting/suppliers-list', {
      name: MARK.supplier.build(k), email: `demo-supplier-${k}@example.test`, payment_terms: 30,
    });
    supplierIds.set(k, made.id);
  }
  const suppliers = Array.from({ length: counts.suppliers }, (_, k) => supplierIds.get(k + 1)!);
  for (let i = 1; i <= counts.invoices; i++) {
    if (have.invoices.done.has(i)) continue;
    let id = have.invoices.ids.get(i);
    if (id === undefined) {
      const date = seedDate(months, i);
      id = (await api.post<{ id: string }>('/api/accounting/supplier-invoices', {
        invoiceNumber: MARK.apInvoice.build(i),
        supplierId: suppliers[i % suppliers.length],
        invoiceDate: date,
        dueDate: addDays(date, [14, 30, 45][i % 3]!),
        taxRate: 15,
        items: [
          { description: `Demo AP line ${i}a`, quantity: 1 + (i % 3), unitPrice: 100 + ((i * 37) % 900) },
          ...(i % 2 === 0 ? [{ description: `Demo AP line ${i}b`, quantity: 1, unitPrice: 50 + ((i * 11) % 200) }] : []),
        ],
      })).id;
    }
    await api.post('/api/accounting/supplier-invoices-action', { action: 'approve', invoiceId: id });
  }
  say(`${counts.suppliers} suppliers, ${counts.invoices} approved supplier invoices`);
}

/** Journals 1..counts.journals: a draft that exists is posted, never made again; one that is absent is made, then posted. */
export async function seedJournals(api: Client, months: string[], counts: SeedCounts = COUNTS, have: Progress = NOTHING): Promise<void> {
  const accounts = await api.get<Array<{ id: string; isSystemAccount?: boolean }>>('/api/accounting/chart-of-accounts?subtype=default_revenue');
  const revenue = accounts.find((a) => a.isSystemAccount === true);
  const bank = (await api.get<Array<{ id: string }>>('/api/accounting/bank-accounts'))[0];
  if (!revenue || !bank) throw new Error('seed: the company needs a default revenue account and a bank account');
  for (let m = 1; m <= counts.journals; m++) {
    if (have.done.has(m)) continue;
    let id = have.ids.get(m);
    if (id === undefined) {
      const description = MARK.journal.build(m);
      const amount = 1000 + m * 250;
      id = (await api.post<{ id: string }>('/api/accounting/journal-entries', {
        entryDate: `${months[(m - 1) % months.length]}-15`,
        description,
        lines: [
          { glAccountId: bank.id, debit: amount, credit: 0, description: `${description} dr` },
          { glAccountId: revenue.id, debit: 0, credit: amount, description: `${description} cr` },
        ],
      })).id;
    }
    await api.post('/api/accounting/journal-entries-action', { id, action: 'post' });
  }
  say(`${counts.journals} posted journals`);
}

/** Whether statement row i is a deposit (every third row): the description the row carries says so, and a query finds it by index. */
export const bankRowIsCredit = (i: number): boolean => i % 3 === 0;

/** Statement rows 1..counts.bankRows that `done` does not hold, imported as one CSV (none: nothing is sent). */
export async function seedBankRows(
  api: Client, months: string[], today: string, counts: SeedCounts = COUNTS, done: ReadonlySet<number> = new Set(),
): Promise<void> {
  const bank = (await api.get<Array<{ id: string }>>('/api/accounting/bank-accounts'))[0];
  if (!bank) throw new Error('seed: the company needs a bank account');
  let balance = 10000;
  const lines = ['Date,Description,Amount,Balance,Reference'];
  let sent = 0;
  for (let i = 1; i <= counts.bankRows; i++) {
    const amount = bankRowIsCredit(i) ? 400 + i : -(25 + ((i * 13) % 300));
    if (done.has(i)) continue;
    balance += amount; // over the lines sent, so the balances in the file always join
    const date = seedDate(months, i).replace(/-/g, '/');
    lines.push(`${date},${MARK.bank.build(i, bankRowIsCredit(i))},${amount.toFixed(2)},${balance.toFixed(2)},DEMO-BNK-${i}`);
    sent++;
  }
  if (sent > 0) {
    await api.post('/api/accounting/bank-transactions-bulk-commit', {
      bankAccountId: bank.id, bulkImportId: randomUUID(), bulkSequence: 1, filename: 'demo-statement.csv', fileType: 'csv',
      statementDate: today, csvContent: lines.join('\n'), bankFormat: 'fnb', applyBankRules: false,
    });
  }
  say(`${counts.bankRows} bank rows imported`);
}

/**
 * The admin is a long-standing user, as velo's golden user is. Two things differ for a user this run just made, and
 * both get in the specs' way:
 *   - the setup guide pulses (an `animate-pulse` badge that settle() waits out forever) for a user first seen in the
 *     last 3 days while any task is open, and this run's company has open tasks: back-date the first-seen preference
 *     (what the app itself records on a first visit) by 30 days;
 *   - the first-visit tour (AccountingTour) puts a full-screen overlay over /accounting that intercepts clicks:
 *     record it as completed, as finishing it does.
 */
async function seedLongStandingUser(api: Client, now: Date): Promise<void> {
  const firstSeen = new Date(now.getTime() - 30 * 86400000).toISOString();
  await api.put('/api/auth/preferences', {
    preferences: { 'setup-guide-first-seen': firstSeen, onboarding_tour_completed: 'true' },
  });
  say('admin marked as a long-standing user (setup guide first seen 30 days ago, tour completed)');
}

async function main(): Promise<void> {
  const base = process.env.BASE_URL;
  const email = process.env.E2E_ADMIN_EMAIL;
  const password = process.env.E2E_ADMIN_PASSWORD;
  if (!base || !email || !password) throw new Error('BASE_URL, E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD must be set');
  const api = new Client(base);
  await api.login(email, password);
  const now = new Date();
  const months = seedMonths(now);
  await seedLongStandingUser(api, now);
  const customerIds = await seedPeople(api);
  await seedPayRun(api, months);
  await seedSuppliersAndInvoices(api, months);
  await seedCustomerInvoices(api, (i) => seedDate(months, i), customerIds);
  await seedFixtureSupplier(api);
  say(`${CUSTOMER_INVOICES} approved customer invoices, ${FIXTURE_SUPPLIER}`);
  await seedJournals(api, months);
  await seedBankRows(api, months, now.toISOString().slice(0, 10));
  await api.post('/api/accounting/migration/session', { sourceSystem: 'sage_cloud' });
  say('migration session created');
}

if ((import.meta as { main?: boolean }).main) {
  main().then(() => process.exit(0), (err: unknown) => {
    process.stderr.write(`[golden-seed] FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
