import { test, expect } from '@playwright/test';

/**
 * Run-transparency surfaces, exercised against the real server and store:
 * the context meter near the composer, per-tool timing rollups in the run
 * panel, and the expandable card for a persisted compaction summary. Session
 * state is created through the public import API so everything rendered comes
 * from the database, which is also what makes the reload assertion honest.
 */

test.describe('run transparency', () => {
  test('context meter, per-tool timings and compaction summary come from the store', async ({
    page,
    request,
  }) => {
    const imported = await request.post('/api/sessions/import', {
      data: {
        format: 'forge-session',
        version: 1,
        session: { title: 'Transparency checks', model: 'qwen-3.8-27b', providerId: 'cerebras' },
        messages: [
          {
            role: 'user',
            content:
              '<context-summary>\nEarlier work: fixed the e2e accent flake and shipped the doctor command.\n</context-summary>',
          },
          {
            role: 'assistant',
            content: 'Continuing from the summary.',
            toolCalls: [
              {
                tool: 'bash',
                args: { command: 'bun run verify' },
                status: 'success',
                result: 'All checks passed.',
                data: null,
                durationMs: 1250,
              },
              {
                tool: 'read_file',
                args: { path: 'notes.txt' },
                status: 'error',
                result: 'Tool error: file not found.',
                data: null,
                durationMs: 30,
              },
            ],
          },
        ],
        todos: [],
      },
    });
    expect(imported.ok()).toBeTruthy();

    await page.goto('/');
    // Open the imported session explicitly instead of relying on auto-select,
    // since parallel workers create their own sessions in the shared database.
    await page.getByText('Transparency checks').first().click();
    await expect(page.getByText('Continuing from the summary.')).toBeVisible();

    // The persisted compaction renders as an expandable card.
    await expect(page.getByText('Compacted context')).toBeVisible();
    await page.getByText('Compacted context').click();
    await expect(page.getByText('shipped the doctor command')).toBeVisible();

    // Context meter near the composer: size estimate plus the documented
    // Qwen3.8 27B window (128k).
    await expect(page.getByText(/ctx ~\d/)).toBeVisible();
    await expect(page.getByText(/128\.0k limit · \d+%/)).toBeVisible();

    // Per-tool rollup in the run panel: counts, failures and total time.
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.getByText('per-tool timings')).toBeVisible();
    await expect(page.getByText('tokens')).toBeVisible();
    await expect(page.getByText('not reported')).toBeVisible();

    // Cost honesty: this session has no reported usage, so the estimated
    // cost card shows '-' instead of an invented $0.00.
    await expect(page.getByText('est. cost')).toBeVisible();
    await expect(page.getByText('$0.00')).toHaveCount(0);

    // Everything above reads from the store: after a full reload the same
    // rows are still there.
    await page.reload();
    await page.getByText('Transparency checks').first().click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.getByText('per-tool timings')).toBeVisible();
    await expect(page.getByText('Compacted context')).toBeVisible();
    await expect(page.getByText(/ctx ~\d/)).toBeVisible();
  });
});
