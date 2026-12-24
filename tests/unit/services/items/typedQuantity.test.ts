/** A quantity typed by hand (typedQuantity.ts), pure: how the number to clear is read, and that the refusal names every number to write down. */
import { describe, expect, it } from 'vitest';
import { quantityText, typedQuantityMessage } from '@/modules/accounting/services/items/typedQuantity';

describe('quantityText', () => {
  it('gives the decimal the database gives', () => {
    for (const [raw, text] of [[25, '25'], [2.5, '2.5'], [-1.5, '-1.5'], [0, '0'], [-0, '0'], ['25.0000', '25'], [' 007.10 ', '7.1'], ['-0.0', '0'], ['0.0001', '0.0001'], ['100', '100'], ['123456789012345.6789', '123456789012345.6789'], ['NaN', 'NaN']] as const) {
      expect(quantityText(raw), String(raw)).toBe(text);
    }
  });

  it('is null for anything else, so nothing odd is read as a number', () => {
    for (const raw of [true, false, null, undefined, '', ' ', '25 units', '1e3', '0x10', '1,5', '.5', '5.', 0.00001, 1e21, Number.NaN, Infinity, [25], {}, '1.23456']) expect(quantityText(raw), String(raw)).toBeNull();
  });
});

describe('typedQuantityMessage', () => {
  const at = (code: string, quantity: string, opening = '0') => ({ code, quantity, opening });

  it('a quantity with no opening quantity: names the item, the number to write down and the call that clears it', () => {
    const text = typedQuantityMessage([at('FIB', '25')]);
    expect(text).toMatch(/^Item FIB shows a quantity of 25 that was entered on the item, with no stock movements behind it\. Tracked stock does not count it yet\./);
    for (const part of ['write 25 down', 'entered again when opening stock can be counted', 'clear_typed_quantity: 25', 'clear_typed_quantity (25)']) expect(text).toContain(part);
    expect(text).not.toContain('opening quantity');
  });

  it('an opening quantity comes first, and the item is still named', () => {
    const text = typedQuantityMessage([at('FIB', '25', '25')]);
    expect(text).toMatch(/^This item has an opening quantity of 25\. It is not counted yet\. Item FIB shows a quantity of 25 /);
    expect(text).toContain('clear_typed_quantity: 25');
    expect(text).not.toContain('not the opening quantity');
  });

  it('when the two differ both are shown, and the one on hand is the one to clear', () => {
    const text = typedQuantityMessage([at('FIB', '18', '25')]);
    expect(text).toMatch(/^This item has an opening quantity of 25\. It is not counted yet\. Item FIB shows a quantity of 18 /);
    expect(text).toContain('clear 18, the quantity on hand, not the opening quantity');
    expect(text).toContain('clear_typed_quantity: 18');
    expect(text).not.toContain('clear_typed_quantity: 25');
  });

  it('several: each opening quantity with its item, then every item and quantity on hand, however many', () => {
    expect(typedQuantityMessage([at('A', '25', '25'), at('B', '3')])).toMatch(/^Item A has an opening quantity of 25\. It is not counted yet\. Items A \(25\), B \(3\) show /);
    expect(typedQuantityMessage([at('A', '25', '25'), at('B', '3', '4')])).toMatch(/^Item A has an opening quantity of 25\. Item B has an opening quantity of 4\. They are not counted yet\. Items A \(25\), B \(3\) show /);
    const many = Array.from({ length: 12 }, (_, i) => at(`I${i}`, String(i + 1)));
    for (const i of many) expect(typedQuantityMessage(many)).toContain(`${i.code} (${i.quantity})`);
  });

  it('never ends in a full stop: the goods receipt refusal adds its own ending', () => {
    for (const list of [[at('A', '1')], [at('A', '1', '2')], [at('A', '1', '1'), at('B', '2')]]) expect(typedQuantityMessage(list)).toMatch(/[^.]$/);
  });
});
