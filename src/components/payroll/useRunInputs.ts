/**
 * useRunInputs — the review grid's server state (master plan wave 3, R).
 *
 * Commits run one at a time, in the order they were made: the server answers
 * each with the whole run, so a slower earlier answer landing last would put
 * old figures over newer ones. Each PUT says what the grid showed when the user acted,
 * not when the queue gets to it: an answer in between can bring a colleague's
 * change, which the edit must be refused over, not sent as expected. The one
 * exception is the user's own saves still in the queue: what each of them wrote,
 * and only that, is taken from its answer.
 * A 4xx wrote nothing; anything else may have, so every failure re-reads the
 * run and its amounts and that one cell shows what is stored. Other cells keep
 * what is typed in them, and the grid stays up if the re-read fails too. Edits
 * of that cell already queued are dropped: sent with the re-read amount they
 * would pass the check that just stopped the one before them.
 *
 * `drained` waits for the queue. `settled` waits too, then says what must stop
 * the approval preview: a cell that shows something other than what is stored
 * (`hold`), refused text, a failed re-read, or a failed save nobody has been told
 * about yet. A failure is reported once: the cell is back on the stored amount and
 * the row says why, so a second press goes ahead on figures that are on screen.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiErrorMessage, apiJson, ApiRequestError } from '@/lib/apiFetch';
import type { ResponseFor } from '@/lib/apiRoutes';
import { log } from '@/lib/logger';
import { travelRateCents } from '@/modules/accounting/services/payroll/payrollTravelRate';
import type { RunDetail } from '@/components/payroll/useRunDetail';

type State = ResponseFor<'/api/payroll/runs/{}/inputs'>;
export type RunInputs = State['inputs'];
export type RunInputComponent = RunInputs['components'][number];

export interface RowSave {
  state: 'saving' | 'saved' | 'error';
  savedAt?: number;
  message?: string;
}

/**
 * Why a cell holds approval, because what it shows is not what is stored: text it could not read; km with no rate a km; a rate
 * with no km; a figure not sent; or one still being typed.
 */
export type CellHold = 'refused' | 'rate' | 'km' | 'unsent' | 'typing';

const SAVE_FAILED = 'Could not save this amount - try again';
export const HELD_REFUSED = 'An amount in the grid could not be read. Correct or clear it before you approve.';
export const HELD_FAILED = 'A save failed: see the row. The grid shows what is stored. Review & approve again to go on without it.';
export const HELD_STALE = 'This run could not be re-read after a failed save. Reload the page before you approve.';
export const HELD_RATE = 'A travel row has km and no rate a km. Enter the rate, or empty the km, before you approve.';
export const HELD_KM = 'A travel row has a rate a km and no km. Enter the km, or clear the rate, before you approve.';
export const HELD_TYPED = 'You typed while a figure was being saved. Check the grid, then press Review & approve again.';
export const HELD_UNSENT = 'A figure in the grid is not saved. Press Enter in its box, or put the stored figure back, before you approve.';

export const hoursKey = (employeeId: string) => `${employeeId}:hours`;
export const unitsKey = (employeeId: string, kind: string, multiplier: number | null) => `${employeeId}:${kind}${multiplier ?? ''}`;
export const holidayKey = (employeeId: string, date: string) => `${employeeId}:holiday:${date}`;
export const cellKey = (employeeId: string, componentId: string) => `${employeeId}:${componentId}`;
const amountAt = (inputs: RunInputs | null, key: string) => inputs?.amounts.find((a) => cellKey(a.employeeId, a.componentId) === key);
const shownRate = (quantity: number, amount: number) => {
  const cents = travelRateCents(quantity, amount);
  return cents == null ? null : cents / 100;
};
/** What a cell holds now that is not stored, asked at the moment of approving: its current text against the stored answer. */
export type CellJudge = (stored: RunInputs) => CellHold | null;
/** What one save wrote, taken from its answer into what a later click saw. */
type Take = (seen: RunInputs, answer: RunInputs) => RunInputs;
const swap = <T,>(seen: T[], answer: T[], wrote: (row: T) => boolean): T[] => [...seen.filter((r) => !wrote(r)), ...answer.filter(wrote)];
const takeAmount = (key: string): Take => (seen, answer) => ({ ...seen, amounts: swap(seen.amounts, answer.amounts, (a) => cellKey(a.employeeId, a.componentId) === key) });

export function useRunInputs(runId: string, active: boolean, onRun: (run: RunDetail) => void) {
  const [inputs, setInputs] = useState<RunInputs | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saves, setSaves] = useState<Record<string, RowSave>>({});
  // Bumped for one cell after its commit fails: that cell drops its text for the stored amount.
  const [resets, setResets] = useState<Record<string, number>>({});
  // Bumped instead for an overtime or travel cell whose row someone else changed: its text stays, beside what is stored now.
  const [conflicts, setConflicts] = useState<Record<string, number>>({});
  const kept = useRef(new Set<string>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const currentRun = useRef(runId);
  const known = useRef<RunInputs | null>(null);
  const refused = useRef(new Set<string>());
  const failed = useRef(new Set<string>());
  const stale = useRef(false);
  const judges = useRef(new Map<string, CellJudge>());
  const typed = useRef(0);
  const holds = useRef(new Map<string, CellHold>());
  const [holding, setHolding] = useState<Record<string, CellHold>>({});
  // Per cell: bumped when a commit fails, so what was queued behind it can tell.
  const lapsed = useRef(new Map<string, { turn: number; message: string }>());
  // The commits not yet finished, each with what it writes and, once answered, the answer.
  const unanswered = useRef(new Set<{ key: string; take: Take; answer?: RunInputs }>());

  const adopt = useCallback((next: RunInputs | null) => {
    // MoneyField drops refused text for a different amount from the server, and a conflict has no field at all.
    for (const key of refused.current) {
      const now = amountAt(next, key);
      if (now?.conflict || (now?.amount != null && now.amount !== amountAt(known.current, key)?.amount)) refused.current.delete(key);
    }
    known.current = next;
    setInputs(next);
  }, []);

  const reload = useCallback(async (withRun: boolean) => {
    try {
      const state = await apiJson(`/api/payroll/runs/${runId}/inputs`, undefined, 'Could not load the amounts');
      if (currentRun.current !== runId) return;
      adopt(state.inputs);
      if (withRun) onRun(state.run);
      stale.current = false;
      setLoadError(false);
    } catch (err) {
      log.error('Failed to load pay-run inputs', { error: err }, 'payroll-ui');
      if (currentRun.current !== runId) return;
      stale.current = withRun;
      setLoadError(true);
    }
  }, [runId, adopt, onRun]);

  useEffect(() => {
    currentRun.current = runId;
    adopt(null);
    setLoadError(false);
    setSaves({});
    setResets({});
    setConflicts({});
    kept.current.clear();
    refused.current.clear();
    failed.current.clear();
    lapsed.current.clear();
    unanswered.current.clear();
    stale.current = false;
    if (active && runId) void reload(false);
  }, [active, runId, reload, adopt]);

  /** One cell's commit, queued behind the others: `body` is told what the grid showed at this moment; `take` is what it writes. */
  const send = useCallback((key: string, take: Take, body: (seen: RunInputs | null) => Record<string, unknown>, keepsText = false) => {
    const shown = known.current;
    const ahead = [...unanswered.current];
    const mine: { key: string; take: Take; answer?: RunInputs } = { key, take };
    unanswered.current.add(mine);
    refused.current.delete(key);
    setSaves((s) => ({ ...s, [key]: { state: 'saving' } }));
    const turn = lapsed.current.get(key)?.turn ?? 0;
    queue.current = queue.current.then(async () => {
      const lapse = lapsed.current.get(key);
      if (lapse && lapse.turn !== turn) {
        failed.current.add(key);
        setSaves((s) => ({ ...s, [key]: { state: 'error', message: lapse.message } }));
        return;
      }
      try {
        const sent = JSON.stringify(body(shown && ahead.reduce((seen, own) => (own.answer ? own.take(seen, own.answer) : seen), shown)));
        const state = await apiJson(`/api/payroll/runs/${runId}/inputs`, { method: 'PUT', body: sent }, SAVE_FAILED);
        if (currentRun.current !== runId) return;
        mine.answer = state.inputs;
        adopt(state.inputs);
        onRun(state.run);
        failed.current.delete(key);
        stale.current = false;
        setLoadError(false);
        // A later save of this cell still queued: the cell is not saved yet.
        const later = [...unanswered.current].some((o) => o !== mine && o.key === key);
        setSaves((s) => ({ ...s, [key]: { state: later ? 'saving' : 'saved', savedAt: Date.now() } }));
      } catch (err) {
        if (currentRun.current !== runId) return;
        const message = apiErrorMessage(err, SAVE_FAILED);
        failed.current.add(key);
        const conflict = keepsText && err instanceof ApiRequestError && err.status === 409;
        kept.current[conflict ? 'add' : 'delete'](key);
        setSaves((s) => ({ ...s, [key]: { state: 'error', message } }));
        // In the same redraw as the error, so the cell never takes this save for one that simply ended.
        if (conflict) setConflicts((c) => ({ ...c, [key]: (c[key] ?? 0) + 1 }));
        await reload(true);
        lapsed.current.set(key, { turn: turn + 1, message });
        refused.current.delete(key);
        if (!conflict) setResets((r) => ({ ...r, [key]: (r[key] ?? 0) + 1 }));
      }
    }).finally(() => { unanswered.current.delete(mine); });
  }, [runId, onRun, reload, adopt]);

  const commit = useCallback((employeeId: string, componentId: string, cents: number) => {
    const key = cellKey(employeeId, componentId);
    send(key, takeAmount(key), (seen) => ({ employeeId, componentId, amount: cents / 100, expectedAmount: amountAt(seen, key)?.amount ?? 0 }));
  }, [send]);

  /**
   * Hours or days (HD): the server prices them from the employee's rate. The cell expects the quantity it last showed (null: none),
   * and names the plain amount it replaces, if it showed one. `hundredths` null clears the row; 0 is an entered nil.
   */
  const commitHours = useCallback((employeeId: string, hundredths: number | null) => {
    const take: Take = (seen, answer) => {
      const basic = answer.hours.employees.find((e) => e.employeeId === employeeId)?.componentId;
      return basic ? takeAmount(cellKey(employeeId, basic))(seen, answer) : seen;
    };
    send(hoursKey(employeeId), take, (seen) => {
      const basic = seen?.hours.employees.find((e) => e.employeeId === employeeId)?.componentId;
      const held = basic ? amountAt(seen, cellKey(employeeId, basic)) : undefined;
      return {
        employeeId, quantity: hundredths == null ? null : hundredths / 100, expectedQuantity: held?.quantity ?? null,
        ...(held && held.quantity == null && held.amount != null ? { expectedAmount: held.amount } : {}),
      };
    });
  }, [send]);

  /**
   * RI: overtime hours at a multiplier, or travel km at a rate a km (cents); priced on the server. The cell expects the quantity
   * it last showed (null: none). `hundredths` null clears the row.
   */
  const commitUnits = useCallback((employeeId: string, kind: 'overtime' | 'travel', multiplier: number | null, hundredths: number | null, rateCents: number | null) => {
    const own = (r: RunInputs['units']['rows'][number]) => r.employeeId === employeeId && r.kind === kind && r.multiplier === multiplier;
    const take: Take = (seen, answer) => ({ ...seen, units: { ...seen.units, rows: swap(seen.units.rows, answer.units.rows, own) } });
    send(unitsKey(employeeId, kind, multiplier), take, (seen) => {
      const held = seen?.units.rows.find((r) => r.employeeId === employeeId && r.kind === kind && r.multiplier === multiplier);
      return { employeeId, units: {
        kind, multiplier, quantity: hundredths == null ? null : hundredths / 100, ratePerKm: rateCents == null ? null : rateCents / 100,
        expectedQuantity: held?.quantity ?? null,
        // The rate shown too: the km alone do not show that someone else changed the rate.
        ...(kind === 'travel' ? { expectedRatePerKm: held ? shownRate(held.quantity, held.amount) : null } : {}),
      } };
    }, true);
  }, [send]);

  /**
   * A salaried employee's work on a public holiday: the server works out what is owed. It is told what the grid last showed
   * for that date (null: nothing). `hoursWorked` null removes the row.
   */
  const commitHoliday = useCallback((employeeId: string, date: string, hoursWorked: number | null, ordinaryDay: boolean) => {
    const own = (r: RunInputs['holiday']['rows'][number]) => r.employeeId === employeeId && r.date === date;
    const take: Take = (seen, answer) => ({ ...seen, holiday: { ...seen.holiday, rows: swap(seen.holiday.rows, answer.holiday.rows, own) } });
    send(holidayKey(employeeId, date), take, (seen) => {
      const held = seen?.holiday.rows.find((r) => r.employeeId === employeeId && r.date === date);
      return { employeeId, holiday: { date, hoursWorked, ordinaryDay, expected: held ? { hoursWorked: held.hoursWorked, ordinaryDay: held.ordinaryDay } : null } };
    });
  }, [send]);

  /** The cell holds text MoneyField refused: nothing was sent, and what is on screen is not what is stored. */
  const refuse = useCallback((employeeId: string, componentId: string) => {
    refused.current.add(cellKey(employeeId, componentId));
  }, []);

  /** What an hours, overtime or travel cell shows as held now (null: nothing, or the cell is gone). */
  const hold = useCallback((key: string, why: CellHold | null) => {
    if (why) holds.current.set(key, why);
    else holds.current.delete(key);
    setHolding((h) => {
      if ((h[key] ?? null) === why) return h;
      const { [key]: _gone, ...rest } = h;
      return why ? { ...rest, [key]: why } : rest;
    });
  }, []);

  const judge = useCallback((key: string, ask: CellJudge | null) => {
    if (ask) judges.current.set(key, ask);
    else judges.current.delete(key);
  }, []);

  /** Something in the grid was typed in. */
  const touched = useCallback(() => { typed.current += 1; }, []);

  /** The column moved off this component: its cells, and any refused text in them, are gone. */
  const forgetRefused = useCallback((componentId: string) => {
    for (const key of refused.current) if (key.endsWith(`:${componentId}`)) refused.current.delete(key);
  }, []);

  const drained = useCallback(async () => {
    let tail: Promise<void>;
    do {
      tail = queue.current;
      await tail;
    } while (tail !== queue.current);
  }, []);

  const settled = useCallback(async (): Promise<string | null> => {
    const at = typed.current;
    await drained();
    // Typed in since the press: what was approved is no longer what was looked at.
    if (typed.current !== at) return HELD_TYPED;
    // Asked of the cells, not read off the last redraw, which may not have happened yet. A failed cell goes back to what is
    // stored, unless its typed text is being kept.
    const stored = known.current;
    // An hours cell has nothing to be asked: what it last showed as held stands.
    const judged = stored ? [...judges.current].filter(([key]) => !failed.current.has(key) || kept.current.has(key)).map(([, ask]) => ask(stored)) : [];
    const shown = [...holds.current].filter(([key]) => !judges.current.has(key)).map(([, why]) => why);
    const whys = [...judged, ...shown].filter((w) => w !== null);
    if (refused.current.size > 0 || whys.includes('refused')) return HELD_REFUSED;
    if (stale.current) return HELD_STALE;
    if (whys.includes('rate')) return HELD_RATE;
    if (whys.includes('km')) return HELD_KM;
    if (whys.length > 0) return HELD_UNSENT;
    if (failed.current.size > 0) {
      failed.current.clear();
      return HELD_FAILED;
    }
    return null;
  }, [drained]);

  return { inputs, loadError, saves, resets, conflicts, commit, commitHours, commitUnits, commitHoliday, refuse, hold, holding, judge, touched, forgetRefused, drained, settled };
}
