// golden:dev-only
/**
 * Golden path (z32): the bank transactions page shows the list, not its chrome (WP4b layout).
 *
 * Dev only (it measures layout, and needs the Demo company's New tab to hold more than a screen of lines). Read-only.
 *  - At 1920x1080 at least 12 rows, and at 1366x768 at least 8, are fully on screen and not covered by anything (the
 *    point at each row's bottom edge belongs to that row: a sticky footer over the last rows does not count them). The
 *    header's getBoundingClientRect().top and the count are printed, so a regression shows by how much.
 *  - At 1366 the Actions column is on screen with the grid scrolled fully left (no sideways scroll to reach Accept), and
 *    a New row's Accept and "More actions" targets are at least 24px.
 * The shell's announcement banner, when there is one, is measured with the page: the targets hold with it showing.
 *  - With a row ticked, the selection bar is still on screen (and uncovered) once the list is scrolled to its last row.
 *  - A row menu opened near the bottom of the screen opens upward with every item (Exclude last) on screen.
 *  - With the CC1 / CC2 / BU columns on at 1366, the description keeps at least 190px and each of those columns at most
 *    100px (#1658): the dimension dropdowns are narrow boxes, so the description is not squeezed.
 *  - With those columns on at 1280 the grid needs no sideways scroll (#1658), in the full view of an ordinary account and
 *    the compact view of a grouped one. Demo has no grouped account: the open one is filed under a group in the account
 *    list the page receives, nothing is written.
 *  - A status tile is a toggle: pressing it filters the list to that bucket (the list request carries the filter, the
 *    URL keeps it), pressing it again drops the filter.
 * EVIDENCE_DIR=<dir> saves a screenshot at each size.
 */
import { expect, test, type Page } from '@playwright/test';
import { guardDevTarget } from '../helpers/devTarget';
import { fetchRoute } from './helpers/connectionEvidence';

guardDevTarget(test);

const BANK = '/accounting/bank-transactions';
const ROWS = '[data-testid="bank-tx-table"] tbody tr';
const EVIDENCE_DIR = process.env.EVIDENCE_DIR;

async function openList(page: Page, path = BANK): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('bank-tx-stats-strip')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(ROWS).first()).toBeVisible({ timeout: 60_000 });
}

/** Rows wholly inside the viewport whose bottom edge is not under another element (a sticky bar, a toast). */
async function measure(page: Page): Promise<{ headerTop: number; visible: number; loaded: number }> {
  return page.evaluate((sel) => {
    const head = document.querySelector('[data-testid="bank-tx-table"] thead')!;
    const rows = [...document.querySelectorAll<HTMLElement>(sel)];
    const visible = rows.filter((r) => {
      const b = r.getBoundingClientRect();
      if (b.top < 0 || b.bottom > window.innerHeight) return false;
      const hit = document.elementFromPoint(b.left + Math.min(40, b.width / 2), b.bottom - 2);
      return hit !== null && r.contains(hit);
    }).length;
    return { headerTop: Math.round(head.getBoundingClientRect().top), visible, loaded: rows.length };
  }, ROWS);
}

for (const { width, height, min } of [{ width: 1920, height: 1080, min: 12 }, { width: 1366, height: 768, min: 8 }]) {
  test(`bank transactions: at least ${min} rows on screen at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openList(page);
    const m = await measure(page);
    test.info().annotations.push({ type: 'layout', description: `${width}x${height}: header top ${m.headerTop}px, ${m.visible} rows visible of ${m.loaded}` });
    expect(m.loaded, 'Demo needs more new lines than a screen holds').toBeGreaterThanOrEqual(min);
    expect(m.visible, `rows on screen at ${width}x${height} (header top ${m.headerTop}px)`).toBeGreaterThanOrEqual(min);
    if (width === 1366) {
      const actions = await page.evaluate(() => {
        const th = [...document.querySelectorAll('[data-testid="bank-tx-table"] thead th')].at(-1)!;
        const scroller = document.querySelector('[data-testid="bank-tx-table"]')!.closest('.overflow-x-auto') ?? document.documentElement;
        scroller.scrollLeft = 0;
        const r = th.getBoundingClientRect(), s = scroller.getBoundingClientRect();
        return { text: th.textContent?.trim(), right: Math.round(r.right), limit: Math.round(Math.min(window.innerWidth, s.right)) };
      });
      expect(actions.text).toBe('Actions');
      expect(actions.right, 'the Actions column is reachable without scrolling sideways').toBeLessThanOrEqual(actions.limit);
      const row = page.locator(ROWS).filter({ has: page.getByRole('button', { name: /^Accept, / }) }).first();
      for (const target of [row.getByRole('button', { name: /^Accept, / }), row.getByRole('button', { name: /^More actions, / })]) {
        const box = (await target.boundingBox())!;
        expect(Math.min(box.width, box.height), 'a row target is at least 24px').toBeGreaterThanOrEqual(24);
      }
    }
    if (EVIDENCE_DIR) await page.screenshot({ path: `${EVIDENCE_DIR}/bank-tx-layout-${width}.png` });
  });
}

test('bank transactions: with cost centre and business unit columns on, the description is not squeezed at 1366', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.addInitScript(() => { localStorage.setItem('isaflow_bank_showCC', 'true'); localStorage.setItem('isaflow_bank_showBU', 'true'); });
  await openList(page);
  const head = page.locator('[data-testid="bank-tx-table"] thead');
  const width = async (name: string) => (await head.getByRole('columnheader', { name, exact: true }).boundingBox())!.width;
  await expect(head.getByRole('columnheader', { name: 'BU', exact: true })).toBeVisible();
  expect(await width('Description'), 'description column').toBeGreaterThanOrEqual(190);
  for (const name of ['CC1', 'CC2', 'BU']) expect(await width(name), `${name} column`).toBeLessThanOrEqual(100);
});

/** Serves the account list with this account in a group, so the page opens it as a grouped account. */
async function fileUnderGroup(page: Page, accountId: string): Promise<void> {
  await page.route('**/api/accounting/bank-account-summaries*', async (route) => {
    const response = await fetchRoute(route);
    const json = await response.json();
    json.data.accounts = json.data.accounts.map((a: { id: string }) => (a.id === accountId ? { ...a, groupId: 'z32-group', groupName: 'Paycards' } : a));
    await route.fulfill({ response, json });
  });
}

for (const grouped of [false, true]) {
  test(`bank transactions: with cost centre and business unit columns on, no sideways scroll at 1280, ${grouped ? 'grouped' : 'ordinary'} account`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => { localStorage.setItem('isaflow_bank_showCC', 'true'); localStorage.setItem('isaflow_bank_showBU', 'true'); });
    await openList(page);
    if (grouped) {
      await expect.poll(() => new URL(page.url()).searchParams.get('account_id')).not.toBeNull();
      const accountId = new URL(page.url()).searchParams.get('account_id')!;
      await fileUnderGroup(page, accountId);
      await openList(page, `${BANK}?account_id=${accountId}`);
    }
    await expect(page.getByRole('button', { name: 'Compact view' })).toHaveAttribute('aria-pressed', String(grouped));
    await expect(page.getByRole('combobox', { name: /^Business unit, / }).first()).toBeVisible();
    const sideways = await page.getByTestId('bank-tx-table').evaluate((table) => {
      const scroller = table.closest('.overflow-x-auto')!;
      return scroller.scrollWidth - scroller.clientWidth;
    });
    expect(sideways, 'sideways scroll of the grid, px').toBeLessThanOrEqual(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' }); // a list refresh still in flight must not fail the test
  });
}

test('bank transactions: ticking a row moves nothing, and the selection bar stays on screen at the last row', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openList(page);
  const headTop = () => page.evaluate(() => Math.round(document.querySelector('[data-testid="bank-tx-table"] thead')!.getBoundingClientRect().top));
  const before = await headTop();
  await page.locator(`${ROWS} input[type="checkbox"]:enabled`).first().check();
  const bar = page.getByTestId('bank-tx-selection-bar');
  await expect(bar).toBeVisible();
  // Ticking a row moves nothing: the bar takes the page actions' place in the same row (no wrap at 1366).
  expect(await headTop(), 'the table did not move when a row was ticked').toBe(before);
  await page.locator(ROWS).last().scrollIntoViewIfNeeded();
  await expect(page.locator(ROWS).first()).not.toBeInViewport();
  await expect(bar).toBeInViewport({ ratio: 1 });
  // Nothing covers it: the point at its middle is the bar's own.
  expect(await bar.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit !== null && el.contains(hit);
  })).toBe(true);
});

test('bank transactions: a row menu near the bottom of the screen opens upward, every item on screen', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openList(page);
  const triggers = page.locator(ROWS).getByRole('button', { name: /^More actions, / });
  // The lowest trigger wholly on screen.
  const n = await triggers.count();
  let last = -1;
  for (let i = 0; i < n; i++) {
    const b = await triggers.nth(i).boundingBox();
    if (b && b.y + b.height <= 768) last = i;
  }
  expect(last, 'a row menu is on screen').toBeGreaterThanOrEqual(0);
  await triggers.nth(last).click();
  const menu = page.getByRole('menu');
  await expect(menu).toHaveAttribute('data-side', 'up');
  await expect(menu.getByRole('menuitem', { name: 'Exclude', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
});

test('bank transactions: a status tile filters the list and a second press clears it', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await openList(page);
  // The first status tile with lines in it (Demo always has some to code).
  let bucket = '';
  for (const b of ['unallocated', 'suggested', 'allocated']) {
    if (Number(await page.getByTestId(`tile-${b}`).getAttribute('data-count')) > 0) { bucket = b; break; }
  }
  expect(bucket, 'the account has lines in some status bucket').not.toBe('');
  const tile = page.getByTestId(`tile-${bucket}`);
  await expect(tile).toHaveAttribute('aria-pressed', 'false');

  const filtered = page.waitForResponse((r) => r.url().includes('/api/accounting/bank-transactions?') && r.url().includes(`allocation_filter=${bucket}`));
  await tile.click();
  expect((await filtered).ok()).toBe(true);
  await expect(tile).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => new URL(page.url()).searchParams.get('alloc')).toBe(bucket);
  await expect(page.getByTestId('active-filters')).toContainText(`Allocation: ${bucket}`);

  const cleared = page.waitForResponse((r) => r.url().includes('/api/accounting/bank-transactions?') && !r.url().includes('allocation_filter='));
  await tile.click();
  expect((await cleared).ok()).toBe(true);
  await expect(tile).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => new URL(page.url()).searchParams.get('alloc')).toBeNull();
});
