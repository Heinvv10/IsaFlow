/**
 * Migration 1064 gives customer sales orders the per-line VAT columns 1024 gave quotes: the vat_type CHECK is the
 * ledger's VatType list both ways (a converted order line's type must be one the invoice column admits), vat_type pairs
 * with tax_amount, and amounts_are is bounded. customer_sales_order_items.tax_amount already existed (migration 247,
 * DEFAULT 0, never written by any code): its default is dropped and its legacy zeros cleared to NULL BEFORE the pair
 * CHECK is validated, or every legacy row would fail it. The migration cannot import the union, so this reads its text.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { VAT_TYPES } from '@/modules/accounting/services/shared/vatTypes';

const migration = readFileSync(path.join(process.cwd(), 'scripts/migrations/sql/1064_customer_sales_order_line_vat.sql'), 'utf8');

function checkList(): string[] {
  const m = /ADD CONSTRAINT customer_sales_order_items_vat_type_check\s+CHECK \(vat_type IS NULL OR vat_type IN \(([^)]*)\)\)/
    .exec(migration);
  expect(m, 'the vat_type CHECK was not found in 1064').not.toBeNull();
  return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

describe('migration 1064: per-line VAT on customer sales orders', () => {
  it('the vat_type CHECK lists exactly the VatType union, each once', () => {
    expect([...checkList()].sort()).toEqual([...VAT_TYPES].sort());
    expect(new Set(checkList()).size).toBe(checkList().length);
  });

  it('pairs vat_type with tax_amount and bounds amounts_are, each added NOT VALID then validated', () => {
    expect(migration).toMatch(/customer_sales_order_items_vat_type_tax_amount_pair\s+CHECK \(\(vat_type IS NULL\) = \(tax_amount IS NULL\)\) NOT VALID/);
    expect(migration).toMatch(/customer_sales_orders_amounts_are_check\s+CHECK \(amounts_are IS NULL OR amounts_are IN \('exclusive', 'inclusive'\)\) NOT VALID/);
    for (const c of ['customer_sales_order_items_vat_type_check', 'customer_sales_order_items_vat_type_tax_amount_pair', 'customer_sales_orders_amounts_are_check']) {
      expect(migration).toMatch(new RegExp(`VALIDATE CONSTRAINT ${c};`));
    }
  });

  it('adds nullable columns with no default (old code keeps writing NULL)', () => {
    expect(migration).toContain('customer_sales_order_items ADD COLUMN IF NOT EXISTS vat_type TEXT NULL');
    expect(migration).toContain('customer_sales_orders ADD COLUMN IF NOT EXISTS amounts_are TEXT NULL');
  });

  it('drops tax_amount\'s DEFAULT 0 and clears the legacy zeros before the pair CHECK is validated', () => {
    const drop = migration.indexOf('ALTER COLUMN tax_amount DROP DEFAULT');
    const clear = migration.search(/UPDATE public\.customer_sales_order_items SET tax_amount = NULL\s+WHERE vat_type IS NULL AND tax_amount IS NOT NULL;/);
    const validate = migration.indexOf('VALIDATE CONSTRAINT customer_sales_order_items_vat_type_tax_amount_pair');
    expect(drop).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(drop);
    expect(validate).toBeGreaterThan(clear);
  });

  it('leaves unit_price as it is: numeric(15,2), as wide as a quote line\'s, so a quote converts at its price', () => {
    expect(migration).not.toMatch(/ALTER COLUMN unit_price/i);
  });
});
