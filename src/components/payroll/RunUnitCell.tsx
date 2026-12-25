/**
 * RunUnitCell — one employee's overtime hours, or travel km and the rate a km, on the pay-run review grid (wave 6 RI). Entered
 * on blur or Enter: whole or to two decimals, "7,5" read as 7.5; the server prices it and the echo under the cell is what it
 * stored. ONE RULE: approval opens only when what the boxes show is what is stored. Anything else holds it with a reason on the
 * row (`onHold`). A box shows the stored figure until something is typed in it; typed text stays until it is what is stored or
 * a save fails (both boxes go back), except when someone else changed the row: that is a figure arriving under typed text. A stored rate the row no longer has (km emptied or 0) stays in the box for the next km.
 * When a stored figure arrives under typed text that is not this cell's own save landing, both are shown and leaving a box
 * sends nothing: Save (or Enter) sends the typed figure, Discard puts the stored one back.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { formatCents } from '@/lib/money/formatMoney';
import { parseSaAmount } from '@/lib/money/saAmountParser';
import { formatCurrency } from '@/utils/formatters';
import { hoursAmountCents, travelRateCents } from '@/modules/accounting/services/payroll/payrollTravelRate';
import type { CellHold, CellJudge, RunInputs } from '@/components/payroll/useRunInputs';

type Kind = 'overtime' | 'travel';
/** A box's text as read, in hundredths or cents. `valid`, not `ok`: the client-responses gate reads `.ok` as an HTTP status. */
type Read = { valid: true; value: number | null } | { valid: false; reason: string };
/** Text typed in a box; a box with none shows the stored figure. */
interface Draft { km?: string; rate?: string }
/** Km in hundredths and the cents a km. */
interface Pair { km: number | null; centsPerKm: number | null }
const MAX: Record<Kind, number> = { overtime: 744, travel: 99_999.99 };
const NOUN: Record<Kind, string> = { overtime: 'hours', travel: 'km' };

function parseQuantity(text: string, kind: Kind): Read {
  const t = text.trim();
  if (t === '') return { valid: true, value: null };
  if (!/^\d{1,6}([.,]\d{1,2})?$/.test(t)) return { valid: false, reason: `Enter ${NOUN[kind]} as a number, like 7.5.` };
  const hundredths = Math.round(Number(t.replace(',', '.')) * 100);
  if (hundredths > Math.round(MAX[kind] * 100)) return { valid: false, reason: `At most ${MAX[kind]} ${NOUN[kind]}.` };
  return { valid: true, value: hundredths };
}

function parseRate(text: string): Read {
  if (text.trim() === '') return { valid: true, value: null };
  const r = parseSaAmount(text, { currency: 'ZAR' });
  if (!r.ok) return { valid: false, reason: r.reason };
  return r.cents < 0 ? { valid: false, reason: 'A negative amount is not allowed here.' } : { valid: true, value: r.cents };
}

const figure = (parsed: Read) => (parsed.valid ? parsed.value : undefined);

interface Row { quantity: number; amount: number }

/** What km (in hundredths) at a number of cents a km pays, in cents: the server's own rounding. */
const paysCents = (km: number, centsPerKm: number) => hoursAmountCents(km / 100, centsPerKm / 100);

/**
 * Whether the stored row is what this send wrote. The server keeps km and amount and no rate a km: both are compared to the
 * cent, and no rate is worked back from them (0.5 km at 4.55 is stored as 2.28, which over 0.5 km says 4.56).
 */
function wrote(sent: Pair, row: Row | undefined, travel: boolean): boolean {
  if (!row) return sent.km === null;
  if (sent.km !== Math.round(row.quantity * 100)) return false;
  return !travel || (sent.centsPerKm !== null && paysCents(sent.km, sent.centsPerKm) === Math.round(row.amount * 100));
}

/** What a row stores, as the boxes count it: the rate is the one sent when the row is this cell's own, else amount over km. */
function storedPair(row: Row | undefined, travel: boolean, sends: ReadonlyArray<Pair | null>): Pair {
  const km = row ? Math.round(row.quantity * 100) : null;
  if (!travel || !row || !km) return { km, centsPerKm: null };
  const own = [...sends].reverse().find((p) => p != null && wrote(p, row, travel));
  return { km, centsPerKm: own?.centsPerKm ?? travelRateCents(row.quantity, row.amount) };
}

/** The boxes' text: what was typed, else the figure in `from`. */
function boxes(draft: Draft, from: Pair, kind: Kind) {
  const kmText = draft.km ?? (from.km == null ? '' : String(from.km / 100));
  const rateText = draft.rate ?? (from.centsPerKm == null ? '' : formatCents(from.centsPerKm, { symbol: false }));
  return { kmText, rateText, km: parseQuantity(kmText, kind), rate: kind === 'travel' ? parseRate(rateText) : ({ valid: true, value: null } as const) };
}

type Boxes = ReturnType<typeof boxes>;
const differs = ({ km, rate }: Boxes, from: Pair, travel: boolean) => !km.valid || !rate.valid || km.value !== from.km
  || (travel && rate.value !== from.centsPerKm && (Boolean(km.value) || rate.value !== null));

/** The one rule: why boxes that are not `from` hold approval, or null. `base`: the rate the rate box shows untouched. */
function judgeBoxes(shown: Boxes, from: Pair, base: number | null, travel: boolean): CellHold | null {
  const { km, rate } = shown;
  if (!differs(shown, from, travel)) return null;
  if (!km.valid || !rate.valid) return 'refused';
  if (travel && km.value != null && rate.value === null) return 'rate';
  return travel && km.value == null && rate.value !== base ? 'km' : 'unsent';
}

interface Props {
  id: string;
  kind: Kind;
  /** The accessible name, e.g. "Overtime hours at 1.5x, Thandi Mokoena". */
  label: string;
  /** The stored quantity and the amount the server priced it at. */
  quantity: number | null;
  amount: number | null;
  /** This cell's row in an answer, and where the hook asks what the boxes hold when approval is pressed. */
  rowIn: (inputs: RunInputs) => Row | undefined;
  onJudge: (key: string, ask: CellJudge | null) => void;
  /** Overtime: the hourly rate it is priced at (null: it cannot be priced) and the multiplier. */
  hourlyRate?: number | null;
  multiplier?: number;
  /** Said under the rate, e.g. "Sunday only" for salaried staff at 2x. */
  note?: string;
  resetKey: number;
  /** Bumped when a save of this cell was refused because someone else changed the row: what was typed stays. */
  conflict: number;
  /** A save of this cell is running or queued. */
  saving: boolean;
  /** Travel: km recorded this tax year to this month (shown only; tax does not turn on distance). */
  kmThisTaxYear?: number | null;
  /** Hundredths of hours or km (null clears the row), and for travel the rate a km in cents. */
  onCommit: (hundredths: number | null, rateCents: number | null) => void;
  /** The hook's `hold`, and this cell's key there: what the boxes hold that is not sent. */
  holdKey: string;
  onHold: (key: string, why: CellHold | null) => void;
  /** A refusal over someone else's change is over: the figure was given up, or the other person stored it. */
  onSettled: (key: string) => void;
}

export function RunUnitCell({ id, kind, label, quantity, amount, hourlyRate, multiplier, note, resetKey, conflict, saving, kmThisTaxYear, onCommit, holdKey, onHold, onSettled, rowIn, onJudge }: Props) {
  const travel = kind === 'travel';
  const row = quantity != null && amount != null ? { quantity, amount } : undefined;
  const [draft, setDraft] = useState<Draft>({});
  // False from a keystroke until blur or Enter: the row is not told off while someone is typing.
  const [entered, setEntered] = useState(true);
  // What this cell's unanswered saves carried, the last one last: nothing typed differs while it is on its way there.
  const [mine, setMine] = useState<Pair[]>([]);
  const sent = mine.at(-1) ?? null;
  // What a save carried when it was refused over someone else's change.
  const [turned, setTurned] = useState<Pair | null>(null);
  // The stored figures the typed text was typed over.
  const [basis, setBasis] = useState<Pair | null>(null);
  // The last send of this cell's own that the stored row answered: its rate is the one the person typed.
  const [exact, setExact] = useState<Pair | null>(null);
  const stored = quantity == null ? null : Math.round(quantity * 100);
  const storedRate = storedPair(row, travel, [exact, ...mine]).centsPerKm;
  const [lastRate, setLastRate] = useState(storedRate);
  const [seen, setSeen] = useState({ stored, storedRate, resetKey, conflict, saving });
  const now: Pair = { km: stored, centsPerKm: storedRate };
  const landed = mine.some((p) => wrote(p, row, travel));
  if (seen.stored !== stored || seen.storedRate !== storedRate || seen.resetKey !== resetKey || seen.conflict !== conflict || seen.saving !== saving) {
    setSeen({ stored, storedRate, resetKey, conflict, saving });
    if (storedRate != null) setLastRate(storedRate);
    if (seen.resetKey !== resetKey) {
      setDraft({});
      setMine([]);
      setTurned(null);
      setEntered(true);
    } else if (seen.conflict !== conflict) {
      // Nothing was written: the text stays, and the arrival of the other figure under it shows both.
      setTurned(sent);
      setMine([]);
      setEntered(true);
    } else if (landed) {
      setBasis(now);
      setExact(now);
    }
    if (seen.resetKey === resetKey && seen.conflict === conflict && !saving) {
      // A box that now holds the stored figure, or what an answered save wrote, goes back to showing what is stored.
      setDraft((d) => {
        const next = { ...d };
        const km = d.km === undefined ? undefined : figure(parseQuantity(d.km, kind));
        const rate = d.rate === undefined ? undefined : figure(parseRate(d.rate));
        if (km !== undefined && km === stored) delete next.km;
        if (rate !== undefined && ((storedRate != null && rate === storedRate) || (sent && rate === sent.centsPerKm))) delete next.rate;
        return next;
      });
      if (sent && sent.centsPerKm != null && storedRate == null) setLastRate(sent.centsPerKm);
      setMine([]);
    }
  }
  const base = storedRate ?? lastRate;
  const shown = boxes(draft, { km: stored, centsPerKm: base }, kind);
  const { kmText, rateText, km, rate } = shown;
  // While a save is under way the boxes are held to what it carried, which is what will be stored, not to the old figure.
  const found = judgeBoxes(shown, saving && sent ? sent : { km: stored, centsPerKm: base }, base, travel);
  const why: CellHold | null = found && !entered ? 'typing' : found;
  // What the hook asks at the moment of approving: against the answer itself, which can be in before this cell has redrawn.
  const ask = useRef<CellJudge>(() => null);
  useLayoutEffect(() => {
    ask.current = (inputs) => {
      const at = storedPair(rowIn(inputs), travel, [exact, ...mine]);
      const from = { km: at.km, centsPerKm: at.centsPerKm ?? lastRate };
      return judgeBoxes(boxes(draft, from, kind), from, from.centsPerKm, travel);
    };
  });
  useEffect(() => {
    onJudge(holdKey, (inputs) => ask.current(inputs));
    return () => onJudge(holdKey, null);
  }, [holdKey, onJudge]);
  useEffect(() => {
    if (!why) return undefined;
    onHold(holdKey, why);
    return () => onHold(holdKey, null);
  }, [why, holdKey, onHold]);

  // A refusal over someone else's change is over once the boxes hold what is stored: discarded, or the other figure was the same.
  // The other person stored what this cell had sent: the refusal has nothing left to say.
  const sameAsTheirs = turned != null && !saving && wrote(turned, row, travel);
  useEffect(() => {
    if (sameAsTheirs) onSettled(holdKey);
  }, [sameAsTheirs, holdKey, onSettled]);

  const typed = draft.km !== undefined || draft.rate !== undefined;
  const arrived = typed && basis != null && (basis.km !== stored || basis.centsPerKm !== storedRate);
  const sendable = km.valid && (km.value == null ? stored != null : !travel || (rate.valid && rate.value !== null));

  const type = (box: keyof Draft, text: string) => {
    if (!typed) setBasis(now);
    setEntered(false);
    setDraft((d) => ({ ...d, [box]: text }));
  };
  /** `asked`: Save or Enter, not just leaving the box. */
  const enter = (asked: boolean) => {
    setEntered(true);
    // The stored figure typed back over one that arrived: the same as discarding.
    if (arrived && !saving && !differs(shown, { km: stored, centsPerKm: base }, travel)) return discard();
    if ((arrived && !asked) || !km.valid || (!rate.valid && km.value != null)) return;
    const to: Pair = saving && sent ? sent : { km: stored, centsPerKm: base };
    if (!differs(shown, to, travel)) {
      // "7,5" is rewritten as stored. An emptied rate on a row with no km stays emptied.
      if (!saving) setDraft((d) => (rate.valid && rate.value !== to.centsPerKm && travel ? (d.rate === undefined ? {} : { rate: d.rate }) : {}));
      return;
    }
    // Km go with their rate; emptied km clear the row, whatever the rate box holds.
    if (travel && km.value != null && (!rate.valid || rate.value === null)) return;
    if (km.value == null && to.km == null) return;
    const pair: Pair = { km: km.value, centsPerKm: rate.valid ? rate.value : null };
    setBasis(now);
    setMine((m) => [...m, pair]);
    onCommit(pair.km, pair.centsPerKm);
  };
  const enterKey = (e: React.KeyboardEvent) => { if (e.key === 'Enter') enter(true); };
  const leave = () => enter(false);
  const discard = () => {
    setDraft({});
    setEntered(true);
    onSettled(holdKey);
  };
  const figures = (quantityText: string, rateShown: string) => (travel ? `${quantityText} ${rateShown}` : quantityText);
  const yours = figures(kmText === '' ? `no ${NOUN[kind]}` : km.valid ? `${kmText} ${NOUN[kind]}` : `"${kmText}"`,
    rateText === '' ? 'and no rate' : `at ${rate.valid && rate.value != null ? formatCents(rate.value, { symbol: false }) : `"${rateText}"`} a km`)
    // What Save will pay: a rate someone else changed is under the typed km without their having typed it.
    + (travel && km.valid && km.value != null && rate.valid && rate.value != null ? `, which pays ${formatCents(paysCents(km.value, rate.value))}` : '');
  const theirs = stored == null ? 'nothing'
    : figures(`${stored / 100} ${NOUN[kind]}`, storedRate == null ? '' : `at ${formatCents(storedRate, { symbol: false })} a km`).trim();

  // A stored overtime row whose employee has since lost the hourly rate stays editable, so it can be cleared (empty the cell);
  // a new figure is refused by the server until the rate is set (post-merge review of #1580, L1).
  const helper = amount != null && quantity != null
    ? (kind === 'overtime' && hourlyRate == null ? `${formatCurrency(amount)} paid; no hourly rate: empty to remove, or set the rate to change it` : `${formatCurrency(amount)} paid`)
    : kind === 'overtime' ? (hourlyRate == null ? 'No hourly rate: set it on the employee page' : `${formatCurrency(hourlyRate)} an hour x ${multiplier}${note ? `. ${note}` : ''}`)
      : 'Enter km and the rate a km';
  return (
    <div className="w-40 min-w-40 space-y-1 [&_label]:sr-only">
      <Input id={id} label={label} type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
        value={kmText} placeholder="0" error={entered && !km.valid ? km.reason : why === 'km' ? 'Enter the km, or clear the rate' : undefined} helperText={helper} className="text-right tabular-nums"
        onChange={(e) => type('km', e.target.value)} onBlur={leave} onKeyDown={enterKey} />
      {travel && (
        <Input id={`${id}-rate`} label={`Rate a km, ${label}`} type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
          value={rateText} placeholder="Rate a km" className="text-right tabular-nums"
          error={entered && !rate.valid ? rate.reason : why === 'rate' ? 'Enter the rate a km' : undefined}
          helperText={rate.valid && rate.value != null ? `${formatCents(rate.value)} a km` : undefined}
          onChange={(e) => type('rate', e.target.value)} onBlur={leave} onKeyDown={enterKey} />
      )}
      {arrived && why && (
        <div role="status" className="space-y-1 text-xs text-[var(--ff-text-primary)] tabular-nums">
          <p>Yours: {yours}. Stored now: {theirs}.</p>
          <div className="flex gap-2">
            {sendable && <Button type="button" size="sm" variant="secondary" aria-label={`Save my figure, ${label}`} onClick={() => enter(true)}>Save</Button>}
            <Button type="button" size="sm" variant="secondary" aria-label={`Discard my figure, ${label}`} onClick={discard}>Discard</Button>
          </div>
        </div>
      )}
      {travel && kmThisTaxYear != null && (
        <p className="text-xs text-[var(--ff-text-secondary)] tabular-nums">{kmThisTaxYear.toLocaleString('en-ZA')} km this tax year</p>
      )}
    </div>
  );
}
