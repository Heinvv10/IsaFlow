/** A comma after a leading 0 is a decimal comma: a pasted "0,500" is a half. */
import { afterEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AmountInput } from '@/components/ui/AmountInput';
import { normaliseAmountText } from '@/components/ui/amountInputText';

afterEach(cleanup);

const field = () => screen.getByLabelText('amt') as HTMLInputElement;
const paste = (text: string) => fireEvent.change(field(), { target: { value: text } });
/** Each key goes at the end of what the field shows, as at a keyboard. */
const type = (keys: string) => { for (const ch of keys) paste(field().value + ch); };

/** `last` is the last number handed to the parent; null when the field never handed one over. */
function Harness({ decimals }: { decimals?: number }) {
  const [text, setText] = useState('');
  const [last, setLast] = useState<number | null>(null);
  return (<>
    <AmountInput aria-label="amt" value={text} decimals={decimals} onValueChange={(n, t) => { setLast(n); setText(t); }} />
    <output data-testid="last">{String(last)}</output>
  </>);
}
const outcome = () => ({ shown: field().value, last: screen.getByTestId('last').textContent, valid: field().validity.valid });

describe('normaliseAmountText: a comma after a leading 0', () => {
  it.each([
    // text, decimals, expected
    ['0,500', 3, '0.500'], ['0,004', 3, '0.004'], ['0,125', 3, '0.125'], ['00,500', 3, '00.500'], ['012,345', 3, '012.345'],
    ['0,500', 4, '0.500'], ['0,500', 6, '0.500'],
    ['0,500', 2, '0.50'], ['00,500', 2, '00.50'], ['R 0,500', 2, '0.50'], ['0,5000', 2, '0.50'],
    // A digit that is not 0 is never dropped: these keep three decimals, so a two-decimal field refuses them.
    ['0,004', 2, '0.004'], ['0,125', 2, '0.125'], ['0,000', 2, '0.000'],
    // Neither thousands nor one decimal comma: the second comma stays and the field refuses it.
    ['0,500,000', 2, '0.500,000'],
    // Both separators: a zero tail is dropped and the rest reads as above; any other tail is left for the field to refuse.
    ['0,500.00', 2, '0.50'], ['0.500,00', 2, '0.50'], ['0,500.00', 3, '0.500'], ['0,125.00', 2, '0.125'],
    ['0.500,25', 2, '0.500,25'], ['0,500.25', 2, '0,500.25'], ['0.500,25', 6, '0.500,25'], ['0,500,000.00', 2, '0,500,000.00'],
  ])('"%s" at %i decimals -> "%s"', (raw, decimals, expected) => {
    expect(normaliseAmountText(raw, decimals)).toBe(expected);
  });
});

describe('normaliseAmountText: forms that read as they did before', () => {
  it.each([
    ['1,234', 2, '1234'], ['12,345', 2, '12345'], ['123,456', 2, '123456'], ['100,000', 2, '100000'], ['1,234,567', 2, '1234567'],
    ['1,234', 3, '1,234'], ['12,345', 3, '12,345'], ['100,000', 3, '100,000'], ['1,234,567', 3, '1234567'], // a lone group is ambiguous at 3
    ['12,5', 2, '12.5'], ['1,5', 3, '1.5'], ['0,5', 2, '0.5'], ['0,50', 2, '0.50'], ['1234,567', 2, '1234.567'], [',5', 2, '.5'],
    ['R 1 234,56', 2, '1234.56'], ['1,234.50', 2, '1234.50'], ['1.234,56', 2, '1234.56'], ['1.234,50', 2, '1234.50'], ['1,234,567.00', 2, '1234567.00'],
    ['1.500', 2, '1.500'], ['12.340', 2, '12.340'], ['0.125', 2, '0.125'], ['0.000', 2, '0.000'], ['0.500', 3, '0.500'],
    ['0', 2, '0'], ['0.', 2, '0.'], ['.', 2, '.'], ['', 2, ''], ['100', 2, '100'], ['0500', 2, '0500'],
  ])('"%s" at %i decimals -> "%s"', (raw, decimals, expected) => {
    expect(normaliseAmountText(raw, decimals)).toBe(expected);
  });
});

describe('AmountInput: pasting', () => {
  it.each([
    // text, decimals (undefined = the default two), shown, number
    ['0,500', undefined, '0.50', '0.5'], ['00,500', undefined, '00.50', '0.5'], ['0,500.00', undefined, '0.50', '0.5'],
    ['1,234.50', undefined, '1234.50', '1234.5'], ['1.234,50', undefined, '1234.50', '1234.5'],
    ['1,234', undefined, '1234', '1234'], ['12,345', undefined, '12345', '12345'], ['1,234,567', undefined, '1234567', '1234567'],
    ['0,500', 3, '0.500', '0.5'], ['0,004', 3, '0.004', '0.004'], ['0,125', 3, '0.125', '0.125'], ['00,500', 3, '00.500', '0.5'],
    ['1,234,567', 3, '1234567', '1234567'],
  ])('"%s" (decimals %s) shows %s and hands over %s', (raw, decimals, shown, last) => {
    render(<Harness decimals={decimals} />);
    paste(raw);
    expect(outcome()).toEqual({ shown, last, valid: true });
  });

  it.each([
    ['0,004', undefined], ['0,125', undefined], ['0,500,000', undefined], ['0.500,25', undefined], ['0,500.25', undefined], ['0.500,25', 6], ['1,234', 3], ['12,345', 3],
  ])('"%s" (decimals %s) is refused and hands nothing over', (raw, decimals) => {
    render(<Harness decimals={decimals} />);
    paste(raw);
    expect(outcome()).toEqual({ shown: '', last: 'null', valid: false });
  });
});

describe('AmountInput: typing "0,500" key by key ends where the paste does', () => {
  it.each([
    [undefined, ['0', '0.', '0.5', '0.50', '0.50']],
    [3, ['0', '0.', '0.5', '0.50', '0.500']],
  ])('decimals %s', (decimals, steps) => {
    render(<Harness decimals={decimals} />);
    const shown = [...'0,500'].map(ch => { type(ch); return field().value; });
    expect(shown).toEqual(steps);
    const typed = outcome();
    cleanup();
    render(<Harness decimals={decimals} />);
    paste('0,500');
    expect(typed).toEqual(outcome());
    expect(typed).toEqual({ shown: steps[4], last: '0.5', valid: true });
  });

  it('a second separator typed after 0.50 is refused and 0.50 stays', () => {
    render(<Harness />);
    type('0,50,');
    expect(outcome()).toEqual({ shown: '0.50', last: '0.5', valid: false });
  });

  it('a third decimal that is not 0 is still refused while typing, and the two-decimal text stays', () => {
    render(<Harness />);
    type('0,125');
    expect(outcome()).toEqual({ shown: '0.12', last: '0.12', valid: false });
  });
});
