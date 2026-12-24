import type { Page } from '@playwright/test';

/**
 * Clicks New session, choosing scratch if the project picker opens. The
 * picker races create dispatch: whichever lands first decides, so a slow
 * projects fetch under parallel load cannot strand the picker over the test
 * that already moved on. Both waiters register before the click so a fast
 * create is never missed, and the helper returns once the POST request is
 * dispatched instead of waiting for a held response to complete. If neither
 * the picker nor a POST happens, it throws instead of silently passing.
 */
export async function clickNewSession(page: Page): Promise<void> {
  const start = page.getByRole('button', { name: 'Start session' });
  const pickerPromise = start
    .waitFor({ state: 'visible', timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  const createdPromise = page
    .waitForRequest(
      (request) => request.url().endsWith('/api/sessions') && request.method() === 'POST',
      { timeout: 20000 },
    )
    .then(() => 'created' as const)
    .catch(() => 'timeout' as const);
  await page.locator('button:has-text("New session")').first().click();
  const pickerShown = await Promise.race([pickerPromise, createdPromise]);
  if (pickerShown === true) {
    await page.getByRole('radio', { name: /No project/ }).click();
    await start.click();
    return;
  }
  const outcome = pickerShown === 'created' ? pickerShown : await createdPromise;
  if (outcome !== 'created') {
    throw new Error(
      'New session neither showed the project picker nor dispatched a create request.',
    );
  }
}

/**
 * Chooses an option in the sidebar project filter, a shared Select whose
 * trigger is a button and whose options render as listbox rows only while
 * open. Labels are the visible option text ("All projects", a project
 * name, or "Scratch / no project").
 */
export async function selectSidebarProjectFilter(page: Page, label: string): Promise<void> {
  await page.getByLabel(/Filter by project/).click();
  await page.getByRole('option', { name: label, exact: true }).click();
}
