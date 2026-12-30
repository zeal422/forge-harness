import { describe, expect, it, vi } from 'vitest';
import type { ConfigProviderSummary } from '@/lib/client/types';
import {
  executeSlashCommand,
  type CompactResponse,
  type SlashCommandContext,
} from '@/lib/client/slash-commands';
import { INIT_PROMPT, type ParsedSlash, type SlashCommand } from '@/lib/client/slash';

const provider: ConfigProviderSummary = {
  id: 'openai',
  label: 'OpenAI',
  models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol mini' }],
  defaultModel: 'gpt-6.2-sol',
  authMethods: ['api-key'],
  requiresAuth: true,
  configured: true,
  oauthAvailable: false,
};

function command(name: SlashCommand['name'], args = ''): ParsedSlash {
  return {
    kind: 'command',
    command: { name, description: '', ...(name === 'mode' ? { args: '<auto|default|plan>' } : {}) },
    args,
  };
}

function context(overrides: Partial<SlashCommandContext> = {}) {
  const calls = {
    sendMessage: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    changeMode: vi.fn(async (next: 'auto' | 'default' | 'plan') => ({
      ok: true as const,
      mode: next,
    })),
    setModel: vi.fn(),
    setProvider: vi.fn(),
    resync: vi.fn(async () => undefined),
    refreshWorkspace: vi.fn(),
    showToast: vi.fn(),
    showSlashHelp: vi.fn(),
    compactSession: vi.fn(async (): Promise<CompactResponse> => ({
      ok: true,
      reason: 'compacted',
      droppedMessages: 3,
      droppedToolCalls: 2,
      charsBefore: 5000,
      charsAfter: 1000,
      overBudget: false,
      maxChars: 160_000,
      summary: 'summary',
      summarySource: 'model' as const,
    })),
  };
  const ctx: SlashCommandContext = {
    sessionId: 's1',
    running: false,
    model: 'current-model',
    providers: [provider],
    ...calls,
    ...overrides,
  };
  return { ctx, calls };
}

describe('executeSlashCommand fallback arms', () => {
  it('lists no known providers when the catalog is empty', async () => {
    const { ctx, calls } = context({ providers: [] });
    await executeSlashCommand(command('provider'), ctx);
    expect(calls.showToast).toHaveBeenCalledWith('Usage: /provider <provider-id> (known: none)');
  });

  it('shows the generic compaction failure toast for non-Error throws', async () => {
    const { ctx, calls } = context({
      compactSession: vi.fn(async () => {
        throw 'boom-string';
      }),
    });
    await executeSlashCommand(command('compact'), ctx);
    expect(calls.showToast).toHaveBeenCalledWith('Compaction failed.');
  });
});

describe('executeSlashCommand', () => {
  it('reports unknown commands', async () => {
    const { ctx, calls } = context();
    await executeSlashCommand({ kind: 'unknown', name: 'nope' }, ctx);
    expect(calls.showToast).toHaveBeenCalledWith('Unknown command /nope. Type /help for the list.');
  });

  it('opens the help panel and aborts only when a run is active', async () => {
    const help = context();
    await executeSlashCommand(command('help'), help.ctx);
    expect(help.calls.showSlashHelp).toHaveBeenCalledOnce();
    expect(help.calls.showToast).not.toHaveBeenCalled();

    const active = context({ running: true });
    await executeSlashCommand(command('abort'), active.ctx);
    expect(active.calls.stop).toHaveBeenCalledOnce();

    const idle = context();
    await executeSlashCommand(command('abort'), idle.ctx);
    expect(idle.calls.stop).not.toHaveBeenCalled();
    expect(idle.calls.showToast).toHaveBeenCalledWith('No run is active.');
  });

  it('downloads the transcript export', async () => {
    const anchor = {
      href: '',
      download: '',
      click: vi.fn(),
      remove: vi.fn(),
    };
    const body = { appendChild: vi.fn() };
    vi.stubGlobal('document', {
      createElement: () => anchor,
      body,
    });
    try {
      const noSession = context({ sessionId: null });
      await executeSlashCommand(command('export'), noSession.ctx);
      expect(noSession.calls.showToast).toHaveBeenCalledWith('Create a session before exporting.');

      const withSession = context();
      await executeSlashCommand(command('export'), withSession.ctx);
      expect(anchor.href).toBe('/api/sessions/s1/export');
      expect(anchor.click).toHaveBeenCalledOnce();
      expect(body.appendChild).toHaveBeenCalledWith(anchor);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('validates and applies permission modes through async persistence', async () => {
    const invalid = context();
    await executeSlashCommand(command('mode', 'yolo'), invalid.ctx);
    expect(invalid.calls.changeMode).not.toHaveBeenCalled();

    const running = context({ running: true });
    await executeSlashCommand(command('mode', 'auto'), running.ctx);
    expect(running.calls.changeMode).not.toHaveBeenCalled();

    const valid = context();
    await executeSlashCommand(command('mode', 'Plan'), valid.ctx);
    expect(valid.calls.changeMode).toHaveBeenCalledWith('plan');
    expect(valid.calls.showToast).toHaveBeenCalledWith('Permission mode: plan');
  });

  it('shows the server-effective mode after coercion and nothing on failure', async () => {
    const coerced = context({
      changeMode: vi.fn(async () => ({ ok: true as const, mode: 'auto' as const })),
    });
    await executeSlashCommand(command('mode', 'plan'), coerced.ctx);
    expect(coerced.calls.showToast).toHaveBeenCalledWith('Permission mode: auto');

    const failed = context({
      changeMode: vi.fn(async () => ({
        ok: false as const,
        mode: 'default' as const,
        error: 'nope',
      })),
    });
    await executeSlashCommand(command('mode', 'plan'), failed.ctx);
    expect(failed.calls.showToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Permission mode'),
    );
  });

  it('switches models only when given a model and no run is active', async () => {
    const empty = context();
    await executeSlashCommand(command('model', ''), empty.ctx);
    expect(empty.calls.setModel).not.toHaveBeenCalled();
    expect(empty.calls.showToast).toHaveBeenCalledWith(expect.stringContaining('Usage: /model'));

    const running = context({ running: true });
    await executeSlashCommand(command('model', 'next'), running.ctx);
    expect(running.calls.setModel).not.toHaveBeenCalled();

    const valid = context();
    await executeSlashCommand(command('model', 'next'), valid.ctx);
    expect(valid.calls.setModel).toHaveBeenCalledWith('next');
  });

  it('switches providers and their default model', async () => {
    const unknown = context();
    await executeSlashCommand(command('provider', 'nope'), unknown.ctx);
    expect(unknown.calls.setProvider).not.toHaveBeenCalled();
    expect(unknown.calls.showToast).toHaveBeenCalledWith(expect.stringContaining('known: openai'));

    const running = context({ running: true });
    await executeSlashCommand(command('provider', 'openai'), running.ctx);
    expect(running.calls.setProvider).not.toHaveBeenCalled();

    const valid = context();
    await executeSlashCommand(command('provider', 'openai'), valid.ctx);
    expect(valid.calls.setProvider).toHaveBeenCalledWith('openai', 'gpt-6.2-sol');
  });

  it('compacts history and reports the freed context', async () => {
    const noSession = context({ sessionId: null });
    await executeSlashCommand(command('compact'), noSession.ctx);
    expect(noSession.calls.compactSession).not.toHaveBeenCalled();

    const running = context({ running: true });
    await executeSlashCommand(command('compact'), running.ctx);
    expect(running.calls.compactSession).not.toHaveBeenCalled();

    const ok = context();
    await executeSlashCommand(command('compact'), ok.ctx);
    expect(ok.calls.compactSession).toHaveBeenCalledWith('s1');
    expect(ok.calls.resync).toHaveBeenCalledOnce();
    expect(ok.calls.refreshWorkspace).toHaveBeenCalledOnce();
    expect(ok.calls.showToast).toHaveBeenCalledWith(expect.stringContaining('3 messages'));
  });

  it('handles empty and failed compactions', async () => {
    const nothing = context({
      compactSession: vi.fn(async () => ({
        ok: false,
        reason: 'nothing-to-drop',
        droppedMessages: 0,
        droppedToolCalls: 0,
        charsBefore: 0,
        charsAfter: 0,
        overBudget: false,
        maxChars: 160_000,
        summary: null,
        summarySource: null,
      })),
    });
    await executeSlashCommand(command('compact'), nothing.ctx);
    expect(nothing.calls.showToast).toHaveBeenCalledWith(
      'History is short; nothing to compact yet.',
    );

    const other = context({
      compactSession: vi.fn(async () => ({
        ok: false,
        reason: 'model-refused',
        droppedMessages: 0,
        droppedToolCalls: 0,
        charsBefore: 0,
        charsAfter: 0,
        overBudget: false,
        maxChars: 160_000,
        summary: null,
        summarySource: null,
      })),
    });
    await executeSlashCommand(command('compact'), other.ctx);
    expect(other.calls.showToast).toHaveBeenCalledWith('Nothing to compact.');

    const failed = context({
      compactSession: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    await executeSlashCommand(command('compact'), failed.ctx);
    expect(failed.calls.showToast).toHaveBeenCalledWith('boom');
  });

  it('shows the error detail on an error-reason result without a budget warning', async () => {
    const failed = context({
      compactSession: vi.fn(async () => ({
        ok: false,
        reason: 'error',
        error: 'provider down',
        droppedMessages: 0,
        droppedToolCalls: 0,
        charsBefore: 200_000,
        charsAfter: 220_008,
        overBudget: true,
        maxChars: 160_000,
        summary: null,
        summarySource: null,
      })),
    });
    await executeSlashCommand(command('compact'), failed.ctx);
    expect(failed.calls.showToast).toHaveBeenCalledWith('Compaction failed: provider down');
    expect(failed.calls.resync).not.toHaveBeenCalled();
  });

  it('warns with the exact fallback text and still resyncs when the summarizer fell back', async () => {
    const fallback = context({
      compactSession: vi.fn(async () => ({
        ok: true,
        reason: 'compacted',
        droppedMessages: 3,
        droppedToolCalls: 1,
        charsBefore: 5000,
        charsAfter: 1000,
        overBudget: false,
        maxChars: 160_000,
        summary:
          'Older context omitted (3 messages, ~4k chars). Ask the user if earlier details are needed.',
        summarySource: 'fallback' as const,
      })),
    });
    await executeSlashCommand(command('compact'), fallback.ctx);
    expect(fallback.calls.showToast).toHaveBeenCalledTimes(1);
    expect(fallback.calls.showToast).toHaveBeenCalledWith(
      'Compaction used a fallback note: the summarizer failed or produced no usable summary text, so older messages were replaced with a generic note.',
    );
    expect(fallback.calls.resync).toHaveBeenCalledOnce();
    expect(fallback.calls.refreshWorkspace).toHaveBeenCalledOnce();
  });

  it('combines the fallback warning with the over-budget suffix', async () => {
    const fallback = context({
      compactSession: vi.fn(async () => ({
        ok: true,
        reason: 'compacted',
        droppedMessages: 3,
        droppedToolCalls: 1,
        charsBefore: 300_000,
        charsAfter: 220_008,
        overBudget: true,
        maxChars: 160_000,
        summary:
          'Older context omitted (3 messages, ~4k chars). Ask the user if earlier details are needed.',
        summarySource: 'fallback' as const,
      })),
    });
    await executeSlashCommand(command('compact'), fallback.ctx);
    expect(fallback.calls.showToast).toHaveBeenCalledWith(
      'Compaction used a fallback note: the summarizer failed or produced no usable summary text, so older messages were replaced with a generic note. History is still over the 160000-character budget (220008 chars in history).',
    );
  });

  it('warns on over-budget success while still resyncing and refreshing', async () => {
    const over = context({
      compactSession: vi.fn(async () => ({
        ok: true,
        reason: 'compacted',
        droppedMessages: 3,
        droppedToolCalls: 1,
        charsBefore: 300_000,
        charsAfter: 220_008,
        overBudget: true,
        maxChars: 160_000,
        summary: 'summary',
        summarySource: 'model' as const,
      })),
    });
    await executeSlashCommand(command('compact'), over.ctx);
    expect(over.calls.showToast).toHaveBeenCalledTimes(1);
    expect(over.calls.showToast).toHaveBeenCalledWith(
      'Compacted, but history is still over the 160000-character budget (220008 chars in history).',
    );
    expect(over.calls.resync).toHaveBeenCalledOnce();
    expect(over.calls.refreshWorkspace).toHaveBeenCalledOnce();
  });

  it('reports growth instead of negative freed chars on a growing compaction', async () => {
    const grown = context({
      compactSession: vi.fn(async () => ({
        ok: true,
        reason: 'compacted',
        droppedMessages: 1,
        droppedToolCalls: 0,
        charsBefore: 1000,
        charsAfter: 1500,
        overBudget: false,
        maxChars: 160_000,
        summary: 'summary',
        summarySource: 'model' as const,
      })),
    });
    await executeSlashCommand(command('compact'), grown.ctx);
    expect(grown.calls.showToast).toHaveBeenCalledWith(
      'Compacted: dropped 1 messages and 0 tool results, but history grew by 500 chars.',
    );
    expect(grown.calls.resync).toHaveBeenCalledOnce();
  });

  it('appends refusal warnings for nothing-to-drop, changed, and transaction running', async () => {
    const cases = [
      {
        reason: 'nothing-to-drop',
        base: 'Too few older messages to compact manually.',
      },
      {
        reason: 'changed',
        base: 'History changed while summarizing; nothing was compacted. Try again.',
      },
      {
        reason: 'running',
        base: 'A run claimed this session while summarizing; nothing was compacted.',
      },
    ];
    for (const { reason, base } of cases) {
      const refused = context({
        compactSession: vi.fn(async () => ({
          ok: false,
          reason,
          droppedMessages: 0,
          droppedToolCalls: 0,
          charsBefore: 200_000,
          charsAfter: 220_008,
          overBudget: true,
          maxChars: 160_000,
          summary: null,
          summarySource: null,
        })),
      });
      await executeSlashCommand(command('compact'), refused.ctx);
      expect(refused.calls.showToast).toHaveBeenCalledWith(
        `${base} History remains over the 160000-character budget (220008 chars in history).${reason === 'nothing-to-drop' ? ' Sending another prompt may let automatic compaction summarize older messages then.' : ''}`,
      );
      expect(refused.calls.resync).not.toHaveBeenCalled();
    }
  });

  it('suppresses budget warnings on error and missing-session refusals', async () => {
    for (const reason of ['error', 'missing-session']) {
      const refused = context({
        compactSession: vi.fn(async () => ({
          ok: false,
          reason,
          droppedMessages: 0,
          droppedToolCalls: 0,
          charsBefore: 200_000,
          charsAfter: 220_008,
          overBudget: true,
          maxChars: 160_000,
          summary: null,
          summarySource: null,
        })),
      });
      await executeSlashCommand(command('compact'), refused.ctx);
      const toast = refused.calls.showToast.mock.calls[0]?.[0] as string;
      expect(toast).not.toContain('chars in history');
      expect(refused.calls.resync).not.toHaveBeenCalled();
    }
    const missing = context({
      compactSession: vi.fn(async () => ({
        ok: false,
        reason: 'missing-session',
        droppedMessages: 0,
        droppedToolCalls: 0,
        charsBefore: 0,
        charsAfter: null,
        overBudget: null,
        maxChars: 160_000,
        summary: null,
        summarySource: null,
      })),
    });
    await executeSlashCommand(command('compact'), missing.ctx);
    expect(missing.calls.showToast).toHaveBeenCalledWith(
      'That session no longer exists; nothing was compacted.',
    );
  });

  it('uses the early running wording without a budget warning', async () => {
    const compactSession = vi.fn(async () => ({
      ok: false,
      reason: 'running',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore: 0,
      charsAfter: null,
      overBudget: null,
      maxChars: 160_000,
      summary: null,
      summarySource: null,
    }));
    const early = context({ compactSession });
    await executeSlashCommand(command('compact'), early.ctx);
    expect(early.calls.showToast).toHaveBeenCalledWith(
      'A run is already active for this session; nothing was compacted.',
    );
    expect(early.calls.resync).not.toHaveBeenCalled();
    expect(compactSession).toHaveBeenCalledWith('s1');
  });

  it('sends the /init prompt only for an idle session', async () => {
    const noSession = context({ sessionId: null });
    await executeSlashCommand(command('init'), noSession.ctx);
    expect(noSession.calls.sendMessage).not.toHaveBeenCalled();

    const running = context({ running: true });
    await executeSlashCommand(command('init'), running.ctx);
    expect(running.calls.sendMessage).not.toHaveBeenCalled();

    const valid = context();
    await executeSlashCommand(command('init'), valid.ctx);
    expect(valid.calls.sendMessage).toHaveBeenCalledWith(INIT_PROMPT);
  });

  it('expands a custom command and sends the prompt through the normal path', async () => {
    const expandCustomCommand = vi.fn(async (name: string, args: string) =>
      name === 'deploy' ? `Deploy ${args} now.` : '',
    );
    const { ctx, calls } = context({ expandCustomCommand });
    const parsed: ParsedSlash = {
      kind: 'custom',
      command: { name: 'deploy', description: 'Deploy it', custom: true },
      args: 'staging',
    };
    await executeSlashCommand(parsed, ctx);
    expect(expandCustomCommand).toHaveBeenCalledWith('deploy', 'staging');
    expect(calls.sendMessage).toHaveBeenCalledWith('Deploy staging now.');
    expect(calls.showToast).not.toHaveBeenCalled();
  });

  it('still sends a custom expansion while a run is active (steering semantics)', async () => {
    const expandCustomCommand = vi.fn(async () => 'Steer text');
    const { ctx, calls } = context({ running: true, expandCustomCommand });
    const parsed: ParsedSlash = {
      kind: 'custom',
      command: { name: 'deploy', description: 'Deploy it', custom: true },
      args: '',
    };
    await executeSlashCommand(parsed, ctx);
    expect(calls.sendMessage).toHaveBeenCalledWith('Steer text');
  });

  it('toasts cleanly when a custom command cannot expand or has no session', async () => {
    const parsed: ParsedSlash = {
      kind: 'custom',
      command: { name: 'deploy', description: 'Deploy it', custom: true },
      args: '',
    };

    const noSession = context({
      sessionId: null,
      expandCustomCommand: vi.fn(async () => 'x'),
    });
    await executeSlashCommand(parsed, noSession.ctx);
    expect(noSession.calls.showToast).toHaveBeenCalledWith(
      'Create a session before using custom commands.',
    );
    expect(noSession.calls.sendMessage).not.toHaveBeenCalled();

    const noExpander = context();
    await executeSlashCommand(parsed, noExpander.ctx);
    expect(noExpander.calls.showToast).toHaveBeenCalledWith(
      'Custom command /deploy is unavailable.',
    );

    const failing = context({
      expandCustomCommand: vi.fn(async () => {
        throw new Error('Unknown custom command /deploy. It may have been removed.');
      }),
    });
    await executeSlashCommand(parsed, failing.ctx);
    expect(failing.calls.showToast).toHaveBeenCalledWith(
      'Unknown custom command /deploy. It may have been removed.',
    );
    expect(failing.calls.sendMessage).not.toHaveBeenCalled();

    const opaque = context({
      expandCustomCommand: vi.fn(async () => {
        throw 'boom-string';
      }),
    });
    await executeSlashCommand(parsed, opaque.ctx);
    expect(opaque.calls.showToast).toHaveBeenCalledWith('Custom command /deploy failed.');
  });

  it('reports commands that are not implemented', async () => {
    const { ctx, calls } = context();
    const bogus = {
      kind: 'command',
      command: { name: 'teleport', description: '' },
      args: '',
    } as unknown as ParsedSlash;
    await executeSlashCommand(bogus, ctx);
    expect(calls.showToast).toHaveBeenCalledWith('This command is not implemented.');
  });
});
