// Wave 7 OCP (W34, W36): the owner cash position reads PAID EVIDENCE first (a run marked paid, either Mark paid path,
// else a confirmed salary bank file) and keeps the payday inference only for a run with neither, labelled.
import { describe, expect, it } from 'vitest';
import { pickPayrollRun, shapePayrollAffordability, type PayrollRunRow } from '@/modules/bureau/services/ownerCashPositionService';

const run = (over: Partial<PayrollRunRow> = {}): PayrollRunRow => ({
  id: 'run', period_month: 6, period_year: 2026, status: 'approved',
  total_net: '10000', total_paye: '2000', total_uif: '200', total_sdl: '100', total_eti: '0', final: true,
  ...over,
});
const STATUTORY = 2300;

// Review of 18323738, major 1: marked paid is not "gone" before its payment date or the file's action date.
describe('a paid run whose payment date is still ahead has not paid yet', () => {
  const big = (over: Partial<PayrollRunRow>) => run({ status: 'paid', period_month: 11, period_year: 2026, total_net: '180000', total_paye: '0', total_uif: '0', total_sdl: '0', ...over });
  it('marked paid on 20 Nov with a file whose action date is 25 Nov: on 22 Nov the R180 000 is still owed and cash R50 000 is short', () => {
    const r = big({ pay_date: '2026-11-25', paid_on: '2026-11-20', bank_paid_on: '2026-11-25' });
    const got = pickPayrollRun([r], 50_000, '2026-11-22');
    expect(got).toMatchObject({ totalRequired: 180_000, canPay: false, shortfall: 130_000 });
    expect(got!.paidBasis).toBeUndefined();
    expect(pickPayrollRun([r], 50_000, '2026-11-25')).toMatchObject({ paidBasis: 'recorded', totalRequired: 0, canPay: true });
  });
  it('a paid_on after asAt is not paid either; paid_on on asAt is', () => {
    const r = big({ pay_date: '2026-11-25', paid_on: '2026-11-24' });
    expect(pickPayrollRun([r], 0, '2026-11-23')).toMatchObject({ totalRequired: 180_000 });
    expect(pickPayrollRun([r], 0, '2026-11-24')).toMatchObject({ paidBasis: 'recorded' });
  });
  it('a reopened run (no longer paid) is judged on its own evidence: a stale paid_on is ignored', () => {
    const reopened = run({ status: 'calculated', final: false, pay_date: '2026-06-25', paid_on: '2026-06-24', disbursed: false });
    const got = pickPayrollRun([reopened], 0, '2026-06-28');
    expect(got).toMatchObject({ totalRequired: STATUTORY + 10_000 });
    expect(got!.paidBasis).toBeUndefined();
  });
});

describe('a paid run is shown as paid, not estimated (grill F2, :102)', () => {
  it('shapePayrollAffordability labels status paid as paid', () => {
    expect(shapePayrollAffordability(run({ status: 'paid' }), 0)!.status).toBe('paid');
    expect(shapePayrollAffordability(run({ status: 'approved' }), 0)!.status).toBe('approved');
    expect(shapePayrollAffordability(run({ status: 'calculated' }), 0)!.status).toBe('estimated');
  });
  it('a paid run that owes statutory amounts reports status paid, its basis and its payment date', () => {
    const paid = run({ status: 'paid', pay_date: '2026-06-25', paid_on: '2026-06-24' });
    expect(pickPayrollRun([paid], 1000, '2026-06-28')).toMatchObject({
      status: 'paid', paidBasis: 'recorded', paidOn: '2026-06-24', totalRequired: STATUTORY, canPay: false, shortfall: 1300,
    });
  });
});

describe('evidence, in order: marked paid, confirmed bank file, then the labelled inference', () => {
  it('typed-reference paid run, pay date still ahead: net pay has left, only statutory is owed', () => {
    const paid = run({ status: 'paid', pay_date: '2026-06-30', paid_on: '2026-06-20' });
    expect(pickPayrollRun([paid], 0, '2026-06-21')).toMatchObject({ paidBasis: 'recorded', totalRequired: STATUTORY });
  });
  it('legacy paid row with no payment date (the Demo reseed) is still paid, basis recorded', () => {
    const paid = run({ status: 'paid', pay_date: '2026-06-25', paid_on: null });
    expect(pickPayrollRun([paid], 0, '2026-06-28')).toMatchObject({ paidBasis: 'recorded', paidOn: null, totalRequired: STATUTORY });
  });
  it('two-run month: the paid regular run owes statutory only, the approved bonus due later owes all of it', () => {
    const regular = run({ id: 'regular', status: 'paid', pay_date: '2026-06-25', paid_on: '2026-06-25' });
    const bonus = run({ id: 'bonus', total_net: '5000', total_paye: '700', total_uif: '0', total_sdl: '0', pay_date: '2026-06-30' });
    const got = pickPayrollRun([regular, bonus], 10_000, '2026-06-28');
    expect(got).toMatchObject({ runId: 'bonus', runsCounted: 2, totalRequired: STATUTORY + 5700, canPay: true });
    expect(got!.paidBasis).toBeUndefined();
    // Ten times the amounts: the paid run's R23 000 statutory alone is short of R10 000 cash, so it is the one reported.
    const big = (x: PayrollRunRow): PayrollRunRow => ({ ...x, total_net: String(Number(x.total_net) * 10), total_paye: String(Number(x.total_paye) * 10),
      total_uif: String(Number(x.total_uif) * 10), total_sdl: String(Number(x.total_sdl) * 10) });
    expect(pickPayrollRun([big(regular), big(bonus)], 10_000, '2026-06-28')).toMatchObject({ runId: 'regular', totalRequired: STATUTORY * 10, canPay: false, shortfall: 13_000 });
  });
  // #1679 L1: a regular run reopened after payday. The bank file the bank accepted is the evidence; no approval-overlap needed.
  it('L1: reopened after payday with a confirmed bank file: paid on the file\'s action date, basis bank_file', () => {
    const reopened = run({ status: 'calculated', final: false, pay_date: '2026-06-25', bank_paid_on: '2026-06-25' });
    expect(pickPayrollRun([reopened], 0, '2026-06-28')).toMatchObject({ paidBasis: 'bank_file', paidOn: '2026-06-25', totalRequired: STATUTORY });
  });
  it('L1: the same reopened run with no file and no approval over payday still needs its net pay', () => {
    const reopened = run({ status: 'calculated', final: false, pay_date: '2026-06-25', disbursed: false });
    const got = pickPayrollRun([reopened], 0, '2026-06-28');
    expect(got).toMatchObject({ totalRequired: STATUTORY + 10_000 });
    expect(got!.paidBasis).toBeUndefined();
  });
  // #1679 L2: an off-cycle run approved and reopened on payday.
  it('L2: off-cycle approved and reopened on payday, no evidence: the inference holds, labelled inferred', () => {
    const bonus = run({ id: 'bonus', status: 'calculated', final: false, pay_date: '2026-06-20', disbursed: true, total_gross: '12000', paid_gross: '12000' });
    expect(pickPayrollRun([bonus], 0, '2026-06-21')).toMatchObject({ paidBasis: 'inferred', paidOn: '2026-06-20', totalRequired: STATUTORY });
  });
  it('L2: the same run with a confirmed file is bank_file, never inferred', () => {
    const bonus = run({ id: 'bonus', status: 'calculated', final: false, pay_date: '2026-06-20', disbursed: true, bank_paid_on: '2026-06-20', total_gross: '12000', paid_gross: '12000' });
    expect(pickPayrollRun([bonus], 0, '2026-06-21')).toMatchObject({ paidBasis: 'bank_file', paidOn: '2026-06-20' });
  });
  it('a final run past its pay date with no evidence is inferred, and says so', () => {
    expect(pickPayrollRun([run({ pay_date: '2026-06-25' })], 0, '2026-06-28')).toMatchObject({ paidBasis: 'inferred', paidOn: '2026-06-25' });
  });
  it('evidence order: marked paid beats a bank file beats the inference', () => {
    const all = run({ status: 'paid', pay_date: '2026-06-25', paid_on: '2026-06-24', bank_paid_on: '2026-06-25', disbursed: true });
    expect(pickPayrollRun([all], 0, '2026-06-28')).toMatchObject({ paidBasis: 'recorded', paidOn: '2026-06-24' });
    expect(pickPayrollRun([{ ...all, status: 'approved', paid_on: null }], 0, '2026-06-28')).toMatchObject({ paidBasis: 'bank_file' });
  });
  it('a confirmed file whose action date is still ahead has not paid yet: the net pay is owed', () => {
    const scheduled = run({ pay_date: '2026-06-30', bank_paid_on: '2026-06-30' });
    const got = pickPayrollRun([scheduled], 0, '2026-06-28');
    expect(got).toMatchObject({ totalRequired: STATUTORY + 10_000 });
    expect(got!.paidBasis).toBeUndefined();
  });
  // Review of 6aacb8ec, major 1: the pay date has passed but the confirmed file's action date has not; the payday inference
  // must not take over and say the net pay left while R10 000 is still to leave the account.
  it('action date after the pay date, asAt between them: net pay still owed, no paid basis (not inferred early)', () => {
    const scheduled = run({ pay_date: '2026-06-25', bank_paid_on: '2026-06-27' });
    const got = pickPayrollRun([scheduled], 0, '2026-06-26');
    expect(got).toMatchObject({ totalRequired: STATUTORY + 10_000 });
    expect(got!.paidBasis).toBeUndefined();
    expect(pickPayrollRun([scheduled], 0, '2026-06-27')).toMatchObject({ paidBasis: 'bank_file', paidOn: '2026-06-27', totalRequired: STATUTORY });
  });
});

// Review O1/O2 of a4486fab49: a garnishee creditor is paid from the same salary file, so it is cash the run needs;
// a confirmed file of an earlier approval covers only what it paid.
describe('garnishee creditors and a re-approved run are cash the run still needs', () => {
  const big = run({ total_net: '125603.09', total_paye: '73219.79', total_uif: '354.24', total_sdl: '2000', pay_date: '2026-06-30', garnishee: '10000' });
  it('O1: R10 000 of garnishees on top of net + PAYE + UIF + SDL: the R6 177.12 shortfall is shown', () => {
    expect(pickPayrollRun([{ ...big, garnishee: '0' }], 205_000, '2026-06-28')).toMatchObject({ totalRequired: 201_177.12, canPay: true });
    expect(pickPayrollRun([big], 205_000, '2026-06-28')).toMatchObject({ totalRequired: 211_177.12, canPay: false, shortfall: 6177.12, garnisheeOwed: 10_000 });
  });
  const paid = (over: Partial<PayrollRunRow> = {}) => run({ status: 'paid', pay_date: '2026-06-25', paid_on: '2026-06-24', garnishee: '10000', ...over });
  it('a run marked paid by a typed reference leaves the garnishee payable open: still owed', () => {
    expect(pickPayrollRun([paid()], 0, '2026-06-28')).toMatchObject({ totalRequired: STATUTORY + 10_000, garnisheeOwed: 10_000 });
  });
  it('a paid run whose confirmed file paid the creditors owes no garnishee; a part-paid one the rest', () => {
    expect(pickPayrollRun([paid({ bank_file_id: 'f', creditor_short: 0 })], 0, '2026-06-28')).toMatchObject({ totalRequired: STATUTORY });
    expect(pickPayrollRun([paid({ bank_file_id: 'f', creditor_short: 4000 })], 0, '2026-06-28')).toMatchObject({ totalRequired: STATUTORY + 4000, garnisheeOwed: 4000 });
  });
  // Review of 6aacb8ec, major 2: nothing clears a garnishee whose payment is not known, so it is not counted for ever.
  it('inferred paid (manual EFT payer): the garnishee is taken as paid with the net pay, before and after the EMP201 date', () => {
    const inferred = run({ pay_date: '2026-05-25', garnishee: '3000', period_month: 5 });
    for (const asAt of ['2026-05-28', '2026-06-10']) {
      const got = pickPayrollRun([inferred], 0, asAt);
      expect(got!.paidBasis).toBe('inferred');
      expect(got!.garnisheeOwed).toBeUndefined();
    }
    expect(pickPayrollRun([inferred], 0, '2026-06-10')!.totalRequired).toBe(0);
  });
  it('typed-reference Mark paid: the garnishee counts until the EMP201 date, then stops', () => {
    const typed = run({ status: 'paid', period_month: 5, pay_date: '2026-05-25', paid_on: '2026-05-25', garnishee: '3000' });
    expect(pickPayrollRun([typed], 0, '2026-05-28')).toMatchObject({ garnisheeOwed: 3000 });
    const after = pickPayrollRun([typed], 0, '2026-06-10');
    expect(after!.garnisheeOwed).toBeUndefined();
    expect(after!.totalRequired).toBe(0);
  });
  // Reader-shaped rows (nextPayrollSection): a confirmed file with NO creditor lines has creditor_short = null (it paid no
  // creditor, so what it left unpaid is unknown); a file WITH lines has a number (0 = all paid).
  it('a confirmed file with no creditor lines (creditor_short null): the garnishee counts until the EMP201 date, then stops', () => {
    const noLines = run({ period_month: 5, pay_date: '2026-05-25', bank_paid_on: '2026-05-25', bank_file_id: 'f', creditor_short: null, employee_owed: 0, garnishee: '3000' });
    expect(pickPayrollRun([noLines], 0, '2026-05-28')).toMatchObject({ paidBasis: 'bank_file', garnisheeOwed: 3000 });
    expect(pickPayrollRun([noLines], 0, '2026-06-10')!.garnisheeOwed).toBeUndefined();
  });
  it('a file with creditor lines keeps its shortfall past the EMP201 date (the payable is open until paid)', () => {
    const part = run({ period_month: 5, pay_date: '2026-05-25', bank_paid_on: '2026-05-25', bank_file_id: 'f', creditor_short: 1000, employee_owed: 0, garnishee: '3000' });
    expect(pickPayrollRun([part], 0, '2026-06-10')).toMatchObject({ garnisheeOwed: 1000, totalRequired: 1000 });
    expect(pickPayrollRun([{ ...part, creditor_short: 0 }], 0, '2026-06-10')!.garnisheeOwed).toBeUndefined();
  });
  it('what a re-approved run\'s file left unpaid to employees counts until the EMP201 date, then stops (paid by manual EFT, nothing clears it)', () => {
    const owed = run({ period_month: 5, pay_date: '2026-05-25', bank_paid_on: '2026-05-25', bank_file_id: 'f', creditor_short: null, employee_owed: 5000 });
    expect(pickPayrollRun([owed], 0, '2026-05-28')).toMatchObject({ totalRequired: STATUTORY + 5000 });
    expect(pickPayrollRun([owed], 0, '2026-06-10')!.totalRequired).toBe(0);
  });
  it('O2: a confirmed file of an earlier approval, the run approved again higher: what the file left unpaid is owed', () => {
    const reapproved = run({ pay_date: '2026-06-25', bank_paid_on: '2026-06-25', bank_file_id: 'f', employee_owed: '5000' });
    expect(pickPayrollRun([reapproved], 0, '2026-06-28')).toMatchObject({ paidBasis: 'bank_file', totalRequired: STATUTORY + 5000 });
  });
});
