/** Shared by the suites of 1065's approver rule: a document of every enforceable type, and the approval calls on it. */
import { expect } from 'vitest';
import type { Pool } from 'pg';
import approvalRequests from '../../pages/api/accounting/approval-requests';
import { callRoute, plantBill } from './r035-approval.helpers';
import { dataOf, enforce, postableCompany } from './r035-pr2.helpers';
import { enforceType, noteCompany, plantNote, type NoteType } from './r035-pr3.helpers';
import { enforceInvoices, invoiceCompany, plantInvoice } from './r035-pr4.helpers';
import { enforcePay, payCompany, plantBatch, plantPayment } from './r035-pr5.helpers';
import { enforceJournals, journalCompany, plantJournal } from './r035-pr6.helpers';
import { asRole, decideFn, outcome } from './r035-n1.helpers';

export type Members = [string, string][];
type Plant = (members: Members, maker: string) => Promise<{ c: string; id: string }>;

/** Per type: a company of `members` with the type enforced (by `enforcer`), and a document of it made by `maker`. */
export function documentPlanters(pool: Pool, companies: string[], enforcer: () => string): Record<string, Plant> {
  const note = (type: NoteType): Plant => async (members, maker) => {
    const c = await noteCompany(pool, members, companies);
    await enforceType(pool, c, type, enforcer());
    return { c, id: (await plantNote(pool, c, maker, type)).id };
  };
  const pay = (type: 'supplier_payment' | 'payment_batch', plant: typeof plantPayment | typeof plantBatch): Plant => async (members, maker) => {
    const { company: c, bank } = await payCompany(pool, members, companies);
    await enforcePay(pool, c, type, enforcer());
    return { c, id: (await plant(pool, c, maker, bank)).id };
  };
  return {
    supplier_invoice: async (members, maker) => {
      const c = await postableCompany(pool, members, companies);
      await enforce(pool, c, enforcer());
      return { c, id: (await plantBill(pool, c, maker)).id };
    },
    customer_credit_note: note('customer'),
    supplier_credit_note: note('supplier'),
    customer_invoice: async (members, maker) => {
      const c = await invoiceCompany(pool, members, companies);
      await enforceInvoices(pool, c, enforcer());
      return { c, id: (await plantInvoice(pool, c, maker)).id };
    },
    manual_journal: async (members, maker) => {
      const f = await journalCompany(pool, members, companies);
      await enforceJournals(pool, f.c, enforcer());
      return { c: f.c, id: await plantJournal(pool, f, maker) };
    },
    supplier_payment: pay('supplier_payment', plantPayment),
    payment_batch: pay('payment_batch', plantBatch),
  };
}

export type Raised = { id: string; digest: string };

export function approvals(pool: Pool, tokens: Record<string, string>) {
  const post = (user: string, c: string, body: Record<string, unknown>) =>
    callRoute(approvalRequests, tokens[user]!, c, 'POST', body, '/api/accounting/approval-requests');
  return {
    post,
    raise: async (by: string, c: string, type: string, id: string): Promise<Raised> => {
      const res = await post(by, c, { action: 'request', documentType: type, documentId: id });
      expect(res.state.statusCode, JSON.stringify(res.state.body)).toBe(200);
      const request = dataOf<{ id: string; documentDigest: string }>(res);
      return { id: request.id, digest: request.documentDigest };
    },
    approve: (by: string, c: string, r: Raised) => post(by, c, { action: 'approve', requestId: r.id, expectedDigest: r.digest }),
    /** The previous release's decideRequestRow: approval_request_decide as app_user, the decider lowered; rolled back. */
    decideSql: (by: string, c: string, r: Raised, decision: string) =>
      outcome(asRole(pool, 'app_user', c, { sub: by }, async (cl) => decideFn(cl, c, r.id, decision, by.toLowerCase(), r.digest))),
  };
}
