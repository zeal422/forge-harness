import { test, expect, type Page } from '@playwright/test';
import { mockSettingsServer } from './settings-mock';

async function openSettings(page: Page): Promise<Page> {
  await page.goto('/');
  await expect(page.getByText('FORGE').first()).toBeVisible();
  await page.locator('button:has-text("Settings")').first().click();
  return page;
}

function settingsDialog(page: Page) {
  return page.getByRole('dialog', { name: /Settings/ });
}

test('copilot device flow shows the user code and polls to connected', async ({ page }) => {
  let polls = 0;
  let releaseConnected = false;
  await mockSettingsServer(page, {
    handle: async ({ route, pathname, method }) => {
      if (pathname === '/api/providers/github-copilot/oauth/start' && method === 'POST') {
        await route.fulfill({
          status: 200,
          body: JSON.stringify({
            kind: 'device',
            state: 'device-state-1',
            userCode: '1234-ABCD',
            verificationUri: 'https://github.com/login/device',
            intervalMs: 50,
            expiresInMs: 900000,
          }),
        });
        return true;
      }
      if (pathname === '/api/providers/github-copilot/oauth/poll' && method === 'POST') {
        polls += 1;
        await route.fulfill({
          status: 200,
          body: JSON.stringify(
            polls >= 2 && releaseConnected
              ? { status: 'connected' }
              : { status: 'pending', intervalMs: 50 },
          ),
        });
        return true;
      }
      return false;
    },
  });
  await openSettings(page);
  const dialog = settingsDialog(page);
  await dialog.getByLabel('Search providers').fill('Copilot');
  await dialog
    .getByRole('button', { name: /GitHub Copilot/ })
    .first()
    .click();
  await dialog.getByLabel('Connect GitHub Copilot with OAuth').click();
  await expect(dialog.getByText('1234-ABCD')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'https://github.com/login/device' })).toBeVisible();
  // Only now may the mock complete: the banner checks above stay race-free
  // even if polling runs ahead of the assertions.
  releaseConnected = true;
  await expect(dialog.getByText('Connected.')).toBeVisible();
  expect(polls).toBeGreaterThanOrEqual(2);
});
