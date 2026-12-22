/**
 * A draft edit REPLACES every line (supplier bill, customer invoice, quote). Item links (migration 1005) must survive that
 * the way the create paths set them (src: items/itemEditLines.ts):
 *  - a line that names an item the stored line did not carry is CHECKED (this company's, active) and, with no account of
 *    its own, takes the item's default account (purchases for a bill, sales for an invoice / quote);
 *  - a line sent WITHOUT item_id inherits the item of an identical stored line (description, quantity, unit price; each
 *    stored line used once) and is NOT re-checked: an item deactivated since must not refuse every save of the draft;
 *  - item_id null clears the link; a changed line loses its link.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

import { sql } from '@/lib/neon';
import { ItemLineRefusal } from '@/modules/accounting/services/items/itemLineDefaults';
import { resolveEditLineItems } from '@/modules/accounting/services/items/itemEditLines';

const COMPANY = '22222222-2222-4222-8222-222222222222';
const ITEM_A = '33333333-3333-4333-8333-333333333333';
const ITEM_B = '44444444-4444-4444-8444-444444444444';
const ACC_S = '55555555-5555-4555-8555-555555555555';
const ACC_P = '66666666-6666-4666-8666-666666666666';
const OWN = '77777777-7777-4777-8777-777777777777';
const label = (i: number) => `lines[${i}]`;
const sqlMock = vi.mocked(sql) as unknown as ReturnType<typeof vi.fn>;

function db(items: Array<Record<string, unknown>>) {
  sqlMock.mockReset();
  sqlMock.mockImplementation(async (strings: ReadonlyArray<string>, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('FROM items')) return items;
    if (text.includes('FROM gl_accounts')) return (values[1] as string[]).map((id) => ({ id, is_active: true }));
    return [];
  });
}
const item = (id: string, over: Record<string, unknown> = {}) => ({ id, is_active: true, sales_account_id: ACC_S, purchases_account_id: ACC_P, ...over });
const stored = (itemId: string | null, description = 'Fibre', quantity = 2, unitPrice = 10) => ({ itemId, description, quantity, unitPrice });
const line = (over: Record<string, unknown> = {}) => ({ description: 'Fibre', quantity: 2, unitPrice: 10, ...over });
const itemReads = () => sqlMock.mock.calls.filter((c: unknown[]) => (c[0] as string[]).join('?').includes('FROM items')).length;

beforeEach(() => db([item(ITEM_A), item(ITEM_B)]));

describe('resolveEditLineItems', () => {
  it('a line that names a NEW item takes its default account (sales / purchases) and is checked', async () => {
    const [s] = await resolveEditLineItems(COMPANY, 'sales', [line({ itemId: ITEM_A })], [], label);
    expect(s).toMatchObject({ itemId: ITEM_A, glAccountId: ACC_S });
    const [p] = await resolveEditLineItems(COMPANY, 'purchase', [line({ itemId: ITEM_A })], [], label);
    expect(p).toMatchObject({ itemId: ITEM_A, glAccountId: ACC_P });
  });

  it('a line whose price rounds to another stored cent (R1.005 -> R1.01) is not the stored R1.00 line: no item inherited', async () => {
    const [changed, same] = await resolveEditLineItems(COMPANY, 'sales', [line({ unitPrice: 1.005 }), line({ unitPrice: 1.004 })],
      [stored(ITEM_A, 'Fibre', 2, 1), stored(ITEM_B, 'Fibre', 2, 1)], label);
    expect(changed!.itemId ?? null).toBeNull();
    expect(same).toMatchObject({ itemId: ITEM_A });
  });

  it('the quantity is keyed as the caller stores it: 1.005 is the stored 1.01 on a two-place line, not on a bill\'s four-place line', async () => {
    const two = await resolveEditLineItems(COMPANY, 'sales', [line({ quantity: 1.005, unitPrice: 1 })], [stored(ITEM_A, 'Fibre', 1.01, 1)], label);
    expect(two[0]).toMatchObject({ itemId: ITEM_A });
    const four = await resolveEditLineItems(COMPANY, 'purchase', [line({ quantity: 1.005, unitPrice: 1 })], [stored(ITEM_A, 'Fibre', 1.01, 1)], label, { quantityPlaces: 4 });
    expect(four[0]!.itemId ?? null).toBeNull();
  });

  it('the account the line names itself wins', async () => {
    const [l] = await resolveEditLineItems(COMPANY, 'sales', [line({ itemId: ITEM_A, glAccountId: OWN })], [], label);
    expect(l!.glAccountId).toBe(OWN);
  });

  it('a line sent without item_id inherits the item of an identical stored line, and is NOT re-checked', async () => {
    db([item(ITEM_A, { is_active: false })]); // deactivated since: a re-save of the unchanged draft must still work
    const out = await resolveEditLineItems(COMPANY, 'sales', [line()], [stored(ITEM_A)], label);
    expect(out[0]).toMatchObject({ itemId: ITEM_A });
    expect(out[0]!.glAccountId).toBeUndefined();
    expect(itemReads()).toBe(0);
  });

  it('each stored line is used once: two identical sent lines, one stored link -> one inherits', async () => {
    const out = await resolveEditLineItems(COMPANY, 'sales', [line(), line()], [stored(ITEM_A)], label);
    expect(out.map((l) => l.itemId)).toEqual([ITEM_A, undefined]);
  });

  it('a changed line (price, quantity or description) loses the link; a null item_id clears it', async () => {
    const out = await resolveEditLineItems(COMPANY, 'sales',
      [line({ unitPrice: 11 }), line({ quantity: 3 }), line({ description: 'Other' }), line({ itemId: null })],
      [stored(ITEM_A), stored(ITEM_A), stored(ITEM_A), stored(ITEM_A)], label);
    expect(out.map((l) => l.itemId)).toEqual([undefined, undefined, undefined, null]);
  });

  it('re-sending the item the identical stored line already carries is not re-checked either', async () => {
    db([item(ITEM_A, { is_active: false })]);
    const out = await resolveEditLineItems(COMPANY, 'purchase', [line({ itemId: ITEM_A.toUpperCase() })], [stored(ITEM_A)], label);
    expect(out[0]!.itemId?.toLowerCase()).toBe(ITEM_A);
    expect(itemReads()).toBe(0);
  });

  it('refuses an inactive item, another company\'s item (read is company-scoped) and a changed-to item', async () => {
    db([item(ITEM_B, { is_active: false })]);
    await expect(resolveEditLineItems(COMPANY, 'sales', [line({ itemId: ITEM_B })], [stored(ITEM_A)], label)).rejects.toThrow(/lines\[0\]\.item_id is an inactive item/);
    db([]);
    await expect(resolveEditLineItems(COMPANY, 'sales', [line({ itemId: ITEM_B })], [], label)).rejects.toThrow(ItemLineRefusal);
    expect(sqlMock.mock.calls[0]!.slice(1)).toContain(COMPANY);
  });

  it('numbers compare as the columns hold them (quantity 4 places, price 2)', async () => {
    const out = await resolveEditLineItems(COMPANY, 'sales', [line({ quantity: '2.0000', unitPrice: 10.004 })], [stored(ITEM_A, 'Fibre', 2, 10)], label);
    expect(out[0]!.itemId).toBe(ITEM_A);
  });
});

describe('item VAT on an edit', () => {
  it('a NEW item line with no rate takes the item\'s rate; an inherited line, and a line with a rate, keep theirs', async () => {
    db([item(ITEM_B, { vat_on_purchases: 'zero' })]);
    const out = await resolveEditLineItems(COMPANY, 'purchase',
      [line({ itemId: ITEM_B }), line({ itemId: ITEM_B, taxRate: 15, description: 'b' }), line({ description: 'c' })],
      [stored(ITEM_A, 'c')], label, { deriveTax: true });
    expect(out[0]).toMatchObject({ itemId: ITEM_B, taxRate: 0, vatClassification: 'zero_rated' });
    expect(out[1]).toMatchObject({ taxRate: 15 });
    expect(out[2]).toMatchObject({ itemId: ITEM_A });
    expect(out[2]!.taxRate).toBeUndefined();
  });
});

describe('an empty item_id on a draft edit', () => {
  it('is no item: it clears like null instead of being cast to a uuid', async () => {
    const out = await resolveEditLineItems(COMPANY, 'purchase', [line({ itemId: '' })], [stored(ITEM_A)], label);
    expect(out[0]!.itemId).toBeNull();
  });
});

describe('review round 2: VAT on lines nobody changed, and a non-string item_id', () => {
  const exempt = (over: Record<string, unknown> & { id: string }) => item(over.id, { vat_on_purchases: 'exempt', vat_on_sales: 'exempt', ...over });

  it('a RESENT line (no item_id, no rate) inherits the item and takes the item\'s VAT, as at create: it stays 0, not the document\'s 15', async () => {
    db([exempt({ id: ITEM_A })]);
    const out = await resolveEditLineItems(COMPANY, 'purchase', [line()], [stored(ITEM_A)], label, { deriveTax: true });
    expect(out[0]).toMatchObject({ itemId: ITEM_A, taxRate: 0, vatClassification: 'exempt' });
  });

  it('the same for a line that re-sends the item it already had, and for an item deactivated since (no active check)', async () => {
    db([exempt({ id: ITEM_A, is_active: false })]);
    const out = await resolveEditLineItems(COMPANY, 'purchase', [line({ itemId: ITEM_A })], [stored(ITEM_A)], label, { deriveTax: true });
    expect(out[0]).toMatchObject({ itemId: ITEM_A, taxRate: 0 });
  });

  it('an explicit rate wins, nothing is derived without deriveTax, and a line with no item reads nothing', async () => {
    db([exempt({ id: ITEM_A })]);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ taxRate: 15 })], [stored(ITEM_A)], label, { deriveTax: true }))[0]!.taxRate).toBe(15);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line()], [stored(ITEM_A)], label))[0]!.taxRate).toBeUndefined();
    sqlMock.mockClear();
    await resolveEditLineItems(COMPANY, 'purchase', [line({ description: 'other' })], [stored(null)], label, { deriveTax: true });
    expect(itemReads()).toBe(0);
  });

  it('a resent line whose item is standard-rated takes 15, but 0 on an account whose input tax is denied (the unattended VAT guard, as at create)', async () => {
    const accounts = (denied: boolean) => {
      db([item(ITEM_A, { vat_on_purchases: 'standard' })]);
      const base = sqlMock.getMockImplementation()!;
      sqlMock.mockImplementation(async (strings: ReadonlyArray<string>, ...values: unknown[]) => (strings.join('?').includes('FROM gl_accounts')
        ? (values[1] as string[]).map((id) => ({ id, is_active: true, account_name: 'Meals', vat_input_denied: denied }))
        : base(strings, ...values)));
    };
    accounts(false);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN })], [stored(ITEM_A)], label, { deriveTax: true }))[0]!.taxRate).toBe(15);
    accounts(true);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN })], [stored(ITEM_A)], label, { deriveTax: true }))[0]!.taxRate).toBe(0);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN, taxRate: 15 })], [stored(ITEM_A)], label, { deriveTax: true }))[0]!.taxRate).toBe(15);
    expect((await resolveEditLineItems(COMPANY, 'sales', [line({ glAccountId: OWN })], [stored(ITEM_A, 'Fibre')], label, { deriveTax: true }))[0]!.taxRate).toBeUndefined();
  });

  it('a kept line whose stored line carries a rate keeps THAT rate, not the item\'s: a bill written at 0% stays at 0% on a resend', async () => {
    db([item(ITEM_A, { vat_on_purchases: 'standard' })]);
    const at = (taxRate: number | null) => [{ ...stored(ITEM_A), taxRate }];
    // sent without item_id (inherited) and sent with the item it already had
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN })], at(0), label, { deriveTax: true }))[0]).toMatchObject({ itemId: ITEM_A, taxRate: 0 });
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN, itemId: ITEM_A })], at(0), label, { deriveTax: true }))[0]!.taxRate).toBe(0);
    expect(itemReads()).toBe(0); // nothing is derived, so the item is not read
    // a rate on the sent line still wins; a stored line with no rate falls back to the item's VAT
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN, taxRate: 15 })], at(0), label, { deriveTax: true }))[0]!.taxRate).toBe(15);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN })], at(null), label, { deriveTax: true }))[0]!.taxRate).toBe(15);
    // a line naming a NEW item is not a kept line: it takes its own item's VAT
    db([item(ITEM_A, { vat_on_purchases: 'standard' }), item(ITEM_B, { vat_on_purchases: 'standard' })]);
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line({ glAccountId: OWN, itemId: ITEM_B })], at(0), label, { deriveTax: true }))[0]!.taxRate).toBe(15);
    // without deriveTax the line is left for the document's rate
    expect((await resolveEditLineItems(COMPANY, 'purchase', [line()], at(0), label))[0]!.taxRate).toBeUndefined();
  });

  it('the item read for the derivation is company-scoped', async () => {
    db([exempt({ id: ITEM_A })]);
    await resolveEditLineItems(COMPANY, 'purchase', [line()], [stored(ITEM_A)], label, { deriveTax: true });
    const call = sqlMock.mock.calls.find((c: unknown[]) => (c[0] as string[]).join('?').includes('FROM items'))!;
    expect(call.slice(1)).toContain(COMPANY);
    expect((call[0] as string[]).join('?')).toMatch(/company_id = \?::UUID/);
  });

  it('refuses a non-string, non-null item_id (123, true, {}) with the create path\'s "must be a UUID"', async () => {
    for (const bad of [123, true, {}, ['x']]) {
      await expect(resolveEditLineItems(COMPANY, 'purchase', [line(), line({ itemId: bad as never })], [], label)).rejects.toThrow('lines[1].item_id must be a UUID');
    }
  });
});
