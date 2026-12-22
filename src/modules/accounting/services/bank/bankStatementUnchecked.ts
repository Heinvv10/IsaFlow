/**
 * A file whose amounts could not be checked against balances (`parseResult.unchecked`): its totals, which the bulk
 * preview shows, and what the MCP import asks before it writes. Pure: no DB.
 */
import { toCents } from './bankStatementBalances';

export interface FileTotals { newLines: number; totalIn: number; totalOut: number }

const ALL_STORED = 'All lines in this file are already imported';

/** `rows`: the lines the import would store, those the account does not hold yet. */
export function fileTotals(rows: ReadonlyArray<{ amount: number }>): FileTotals {
  let inCents = 0;
  let outCents = 0;
  for (const { amount } of rows) {
    const cents = toCents(amount) ?? 0;
    if (cents > 0) inCents += cents;
    else outCents -= cents;
  }
  return { newLines: rows.length, totalIn: inCents / 100, totalOut: outCents / 100 };
}

/** What an agent does before it confirms. `alreadyImported`: the file's lines the totals leave out. */
export const agentNextStep = ({ newLines }: FileTotals, alreadyImported: number) => {
  if (newLines === 0) return `${ALL_STORED}, so there is nothing to confirm.`;
  const lines = newLines === 1 ? 'line' : 'lines';
  const compare = alreadyImported > 0
    ? `These totals cover the new ${lines} only: ask them, before you import, to compare them with the ${lines} on their statement not imported yet.`
    : 'Then ask them, before you import, to compare these totals with their statement.';
  return `Show the user the number of new lines, the total in and the total out. ${compare}`
    + ' Only if they confirm, send the call with confirm_unchecked: true.';
};

export const agentRefusal = (totals: FileTotals, alreadyImported: number) =>
  'The amounts could not be checked against balances, so nothing was imported. '
  + (totals.newLines === 0 ? `${ALL_STORED}.`
    : `The file has ${totals.newLines} new ${totals.newLines === 1 ? 'line' : 'lines'}, ${totals.totalIn.toFixed(2)} in`
      + ` and ${totals.totalOut.toFixed(2)} out. ${agentNextStep(totals, alreadyImported)}`);
