import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** Splits a computed box-shadow into layers on top-level commas only. */
function shadowLayers(shadow: string): string[] {
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < shadow.length; i += 1) {
    const ch = shadow[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      layers.push(shadow.slice(start, i));
      start = i + 1;
    }
  }
  layers.push(shadow.slice(start));
  return layers;
}

function layerAlpha(layer: string): number {
  const match = /(?:rgba?|hsla?|lab|lch|oklab|oklch|color)\(([^)]*)\)/.exec(layer);
  if (!match) return 0;
  const body = match[1]!;
  const slash = body.split('/');
  const alphaText = slash.length > 1 ? slash[1]!.trim() : body.split(',')[3]?.trim();
  return alphaText === undefined ? 1 : Number.parseFloat(alphaText);
}

/**
 * True when the layer painting the 2px ring is visible. Chromium
 * serializes transparent colors as rgba(..., 0), never the keyword, and
 * a computed shadow stacks several layers: an opaque 0px layer must not
 * hide a transparent 2px ring layer. Ring geometry is the fourth px
 * length (spread) of a layer.
 */
function hasVisibleShadowColor(shadow: string): boolean {
  for (const layer of shadowLayers(shadow)) {
    const lengths = layer.match(/-?[\d.]+px/g) ?? [];
    if (lengths.length >= 4 && lengths[3] === '2px' && layerAlpha(layer) > 0) return true;
  }
  return false;
}

test('ring alpha helper judges the 2px layer, not any layer', () => {
  // Opaque 0px layer plus transparent 2px ring: invisible, must fail.
  expect(
    hasVisibleShadowColor('rgb(0, 0, 0) 0px 0px 0px 0px, rgba(0, 0, 0, 0) 0px 0px 0px 2px'),
  ).toBe(false);
  // Real computed shape: transparent filler layers, lab ring at 0.4 alpha.
  expect(
    hasVisibleShadowColor(
      'rgba(0, 0, 0, 0) 0px 0px 0px 0px, lab(90.1743 -30.9943 70.1478 / 0.4) 0px 0px 0px 2px',
    ),
  ).toBe(true);
  expect(hasVisibleShadowColor('none')).toBe(false);
});

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test('sidebar search wrapper shows a visible focus ring', async ({ page }) => {
  const search = page.getByLabel('Search sessions');
  const wrapper = search.locator('..');
  const before = await wrapper.evaluate((el) => getComputedStyle(el).boxShadow);
  await search.focus();
  await expect(search).toBeFocused();
  const after = await wrapper.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(after).not.toBe('none');
  expect(after).not.toBe(before);
  expect(after).toContain('2px');
  expect(hasVisibleShadowColor(after)).toBe(true);
});

test('providers API key wrapper shows a visible focus ring', async ({ page }) => {
  await page.locator('button:has-text("Settings")').first().click();
  const input = page.locator('input[aria-label$="API key"]').first();
  await expect(input).toBeVisible({ timeout: 15_000 });
  const wrapper = input.locator('..');
  const before = await wrapper.evaluate((el) => getComputedStyle(el).boxShadow);
  await input.focus();
  await expect(input).toBeFocused();
  const after = await wrapper.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(after).not.toBe('none');
  expect(after).not.toBe(before);
  expect(after).toContain('2px');
  expect(hasVisibleShadowColor(after)).toBe(true);
});

test('sidebar project filter shows a visible focus ring', async ({ page }) => {
  const filter = page.getByLabel('Filter by project');
  await expect(filter).toBeVisible();
  await page.getByLabel('Search sessions').focus();
  await page.keyboard.press('Tab');
  await expect(filter).toBeFocused();
  const after = await filter.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(after).not.toBe('none');
  expect(after).toContain('2px');
  expect(hasVisibleShadowColor(after)).toBe(true);
});

test('no axe violations on the shell with visible focus styles', async ({ page }) => {
  await expect(page.locator('[data-testid="composer-input"]')).toBeVisible();
  await expect(page.locator('main')).toBeVisible();
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});
