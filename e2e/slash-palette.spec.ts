import { expect, test, type Page } from '@playwright/test';
import { clickNewSession } from './new-session';

async function createSessionViaUi(page: Page): Promise<void> {
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await clickNewSession(page);
  await createdResponse;
  // clickNewSession now returns at request dispatch, so wait until the shell
  // has actually adopted the created session before driving the composer,
  // and park the mouse away from the palette area so hover cannot move the
  // active option before keyboard navigation starts.
  await expect(page.locator('header p').first()).toHaveText('New session');
  await page.mouse.move(8, 8);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
});

test('slash palette filters, navigates, completes, and opens the styled help panel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createSessionViaUi(page);
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  const options = palette.getByRole('option');

  await composer.fill('/');
  await expect(palette).toBeVisible();
  await expect(options).toHaveCount(8);
  await expect(palette).toContainText('/mode <auto|default|plan>');
  await expect(palette).toContainText('Switch the permission mode');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');

  // Combobox wiring: the textarea controls the listbox and tracks the
  // active descendant, with focus staying in the textarea throughout.
  const listboxId = await palette.evaluate((el) => el.id);
  expect(listboxId).toBeTruthy();
  await expect(composer).toHaveAttribute('aria-controls', listboxId!);
  await expect(composer).toHaveAttribute('aria-autocomplete', 'list');
  await expect(composer).toHaveAttribute('aria-haspopup', 'listbox');
  const semantics = await composer.evaluate((el) => ({
    tag: el.tagName,
    role: el.getAttribute('role'),
  }));
  expect(semantics).toEqual({ tag: 'TEXTAREA', role: null });
  const optionIds = await options.evaluateAll((els) => els.map((el) => el.id));
  expect(optionIds.every((id) => id.length > 0)).toBe(true);
  expect(new Set(optionIds).size).toBe(optionIds.length);
  await expect(composer).toHaveAttribute('aria-activedescendant', optionIds[0]!);
  await expect(composer).toBeFocused();

  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveAttribute('aria-activedescendant', optionIds[1]!);
  await page.keyboard.press('ArrowUp');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveAttribute('aria-activedescendant', optionIds[0]!);
  await page.keyboard.press('ArrowUp');
  await expect(options.last()).toHaveAttribute('aria-selected', 'true');
  await expect(composer).toHaveAttribute('aria-activedescendant', optionIds[7]!);
  await expect(composer).toBeFocused();

  // Clicking another control dismisses the palette first, so the provider
  // dropdown opens fully visible and its options stay clickable.
  const providerTrigger = page.locator('button[aria-haspopup="listbox"][aria-label$="Provider"]');
  await providerTrigger.click();
  await expect(palette).toBeHidden();
  await expect(composer).not.toHaveAttribute('aria-activedescendant', /.+/);
  const providerListbox = page.getByRole('listbox');
  await expect(providerListbox).toBeVisible();
  await providerListbox.getByRole('option', { name: 'Anthropic', exact: true }).click();
  await expect(providerTrigger).toContainText('Anthropic');

  // Clicking anywhere else in the chat area dismisses it too.
  await composer.fill('/');
  await expect(palette).toBeVisible();
  await page.mouse.click(720, 300);
  await expect(palette).toBeHidden();

  // Clicking a no-arg suggestion completes it and keeps the palette closed
  // even after the selection-driven refocus settles.
  await composer.fill('/');
  await expect(palette).toBeVisible();
  // Reopening reuses the same mounted listbox id.
  await expect(composer).toHaveAttribute('aria-controls', listboxId!);
  await options.first().click();
  await expect(composer).toHaveValue('/help');
  await expect(palette).toBeHidden();
  await expect(composer).toBeFocused();
  await page.waitForTimeout(300);
  await expect(palette).toBeHidden();
  await expect(composer).not.toHaveAttribute('aria-activedescendant', /.+/);

  await composer.fill('/he');
  await expect(options).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(composer).toHaveValue('/help');
  await expect(palette).toBeHidden();
  await expect(composer).not.toHaveAttribute('aria-activedescendant', /.+/);
  // Popup semantics stay on the textarea even with the palette closed.
  await expect(composer).toHaveAttribute('aria-autocomplete', 'list');
  await expect(composer).toHaveAttribute('aria-haspopup', 'listbox');
  // aria-controls keeps referencing the listbox, which stays mounted hidden.
  await expect(composer).toHaveAttribute('aria-controls', listboxId!);
  const closedListbox = await page.evaluate((id) => {
    const el = document.getElementById(id);
    return el
      ? {
          role: el.getAttribute('role'),
          hidden: getComputedStyle(el).display === 'none' || el.closest('[hidden]') !== null,
        }
      : null;
  }, listboxId!);
  expect(closedListbox?.role).toBe('listbox');
  expect(closedListbox?.hidden).toBe(true);

  // The token is now exact, so Enter executes /help into the styled panel.
  await page.keyboard.press('Enter');
  const helpPanel = page.getByRole('dialog', { name: 'Slash commands' });
  await expect(helpPanel).toBeVisible();
  await expect(helpPanel).toContainText('/compact');
  await expect(helpPanel).toContainText('Summarize and drop older messages now to free context');
  // All eight rows fit without an initially clipped last row.
  const panelBox = await helpPanel.boundingBox();
  const initRow = helpPanel.getByRole('button', { name: /\/init/ });
  const initBox = await initRow.boundingBox();
  if (!panelBox || !initBox) throw new Error('help panel or init row has no box');
  expect(panelBox.height).toBeGreaterThan(256);
  expect(initBox.y + initBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height);
  const bodyText = await page.evaluate(() => document.body.innerText);
  expect(bodyText).not.toContain('/mode <auto|default|plan> ·');

  await page.keyboard.press('Escape');
  await expect(helpPanel).toBeHidden();

  await composer.fill('/help');
  await page.keyboard.press('Enter');
  await expect(helpPanel).toBeVisible();
  await page.getByRole('button', { name: 'Close slash commands' }).click();
  await expect(helpPanel).toBeHidden();

  await composer.fill('/help');
  await page.keyboard.press('Enter');
  await expect(helpPanel).toBeVisible();
  await page.mouse.click(200, 200);
  await expect(helpPanel).toBeHidden();

  // Selecting a no-arg command from the panel fills it without reopening
  // the suggestions palette behind the closing panel.
  await composer.fill('/help');
  await page.keyboard.press('Enter');
  await expect(helpPanel).toBeVisible();
  await helpPanel.getByRole('button', { name: /\/abort/ }).click();
  await expect(helpPanel).toBeHidden();
  await expect(composer).toHaveValue('/abort');
  await expect(palette).toBeHidden();
  await page.waitForTimeout(200);
  await expect(palette).toBeHidden();

  // Clicking a suggestion completes it without submitting; args commands
  // gain a trailing space for typing their arguments.
  await composer.fill('/m');
  await expect(options).toHaveCount(2);
  await palette.getByRole('option', { name: /\/model/ }).click();
  await expect(composer).toHaveValue('/model ');
  await expect(palette).toBeHidden();

  // While typing arguments the palette hides, and Enter still executes.
  const modeTrigger = page.locator(
    'button[aria-haspopup="listbox"][aria-label$="Permission mode"]',
  );
  await composer.fill('/mode plan');
  await expect(palette).toBeHidden();
  await composer.press('Enter');
  await expect(modeTrigger).toContainText('Plan');
  // The button label is optimistic; wait for the settled mode toast, which
  // only fires after the session PATCH and command callback complete, so a
  // late mode toast cannot replace the unknown-command toast below.
  await expect(page.getByText('Permission mode: plan')).toBeVisible();

  await composer.fill('/foo');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Unknown command /foo')).toBeVisible();

  await composer.fill('hello');
  await expect(palette).toBeHidden();
  await page.keyboard.press('Escape');
});

test('slash palette stays inside a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createSessionViaUi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const composer = page.locator('[data-testid="composer-input"]');
  await composer.fill('/he');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('option')).toHaveCount(1);
  const box = await palette.boundingBox();
  if (!box) throw new Error('palette has no bounding box');
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(overflow).toBeLessThanOrEqual(390);

  // The last row stays reachable by scrolling within the palette.
  await composer.fill('/');
  await expect(palette.getByRole('option')).toHaveCount(8);
  const initOption = palette.getByRole('option', { name: /\/init/ });
  await initOption.scrollIntoViewIfNeeded();
  await expect(initOption).toBeVisible();
  const initBox = await initOption.boundingBox();
  const paletteBox = await palette.boundingBox();
  if (!initBox || !paletteBox) throw new Error('narrow init row or palette has no box');
  expect(initBox.y).toBeGreaterThanOrEqual(paletteBox.y);
  expect(initBox.y + initBox.height).toBeLessThanOrEqual(paletteBox.y + paletteBox.height);
});

test('palette scrolls the active row into view at short heights; Shift+Tab navigates away', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createSessionViaUi(page);
  await page.setViewportSize({ width: 1440, height: 360 });
  const composer = page.locator('[data-testid="composer-input"]');
  const palette = page.getByRole('listbox', { name: 'Slash command suggestions' });
  await composer.fill('/');
  await expect(palette).toBeVisible();
  const scrollable = await palette.evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(scrollable).toBe(true);

  async function expectRowVisible(name: RegExp): Promise<void> {
    const row = palette.getByRole('option', { name });
    await expect(row).toHaveAttribute('aria-selected', 'true');
    const [paletteBox, rowBox] = await Promise.all([palette.boundingBox(), row.boundingBox()]);
    if (!paletteBox || !rowBox) throw new Error('palette or row has no box');
    expect(rowBox.y).toBeGreaterThanOrEqual(paletteBox.y);
    expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(paletteBox.y + paletteBox.height);
  }

  // Wrap upward to the last row: it must scroll into the visible window.
  await page.keyboard.press('ArrowUp');
  await expectRowVisible(/\/init/);

  // Walk back down past the fold: each newly active row becomes visible.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expectRowVisible(/\/model/);

  // Shift+Tab is normal backward focus navigation, not completion, and
  // leaving the composer dismisses the palette instead of stranding it.
  await page.setViewportSize({ width: 1440, height: 900 });
  await composer.fill('/he');
  await expect(palette).toBeVisible();
  const optionTabIndexes = await palette
    .getByRole('option')
    .evaluateAll((els) => els.map((el) => el.getAttribute('tabindex')));
  expect(optionTabIndexes.every((tabIndex) => tabIndex === '-1')).toBe(true);
  await composer.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(composer).toHaveValue('/he');
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () => document.activeElement?.getAttribute('data-testid') !== 'composer-input',
        ),
    )
    .toBe(true);
  await expect(palette).toBeHidden();
  await expect(composer).toHaveAttribute('aria-controls', /.+/);
  const focusState = await page.evaluate(() => ({
    inListbox:
      document.activeElement?.closest(
        '[role="listbox"][aria-label="Slash command suggestions"]',
      ) !== null,
    isOption: document.activeElement?.getAttribute('role') === 'option',
  }));
  expect(focusState.inListbox).toBe(false);
  expect(focusState.isOption).toBe(false);

  // Plain Tab still completes the partial command.
  await composer.focus();
  await page.keyboard.press('Tab');
  await expect(composer).toHaveValue('/help');
  // The textarea keeps its multiline semantics: Shift+Enter adds a newline
  // instead of completing or submitting.
  await page.keyboard.press('Shift+Enter');
  await expect(composer).toHaveValue('/help\n');

  // IME composing keydowns are never intercepted by the palette.
  await composer.fill('/he');
  await expect(palette).toBeVisible();
  const dispatchComposing = (key: string) =>
    page.evaluate((dispatchedKey) => {
      const el = document.querySelector('[data-testid="composer-input"]');
      if (!el) return null;
      const event = new KeyboardEvent('keydown', {
        key: dispatchedKey,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, 'isComposing', { value: true });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    }, key);
  const activeBefore = await composer.getAttribute('aria-activedescendant');
  expect(await dispatchComposing('ArrowDown')).toBe(false);
  expect(await composer.getAttribute('aria-activedescendant')).toBe(activeBefore);
  expect(await dispatchComposing('Escape')).toBe(false);
  await expect(palette).toBeVisible();
  expect(await dispatchComposing('Tab')).toBe(false);
  expect(await dispatchComposing('Enter')).toBe(false);
  await expect(composer).toHaveValue('/he');
  await expect(palette).toBeVisible();
});
