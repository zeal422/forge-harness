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
  models: [{ id: 'gpt-4o-mini', label: 'GPT-4o mini' }],
  defaultModel: 'gpt-4o-mini',
  authMethods: ['api-key'],
  requiresAuth: true,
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
    setMode: vi.fn(),
    setModel: vi.fn(),
    setProvider: vi.fn(),
    resync: vi.fn(async () => undefined),
    refreshWorkspace: vi.fn(),
    showToast: vi.fn(),
    compactSession: vi.fn(async (): Promise<CompactResponse> => ({
      ok: true,
      reason: 'compacted',
      droppedMessages: 3,
      droppedToolCalls: 2,
      charsBefore: 5000,
      charsAfter: 1000,
      summary: 'summary',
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

  it('shows help and aborts only when a run is active', async () => {
    const help = context();
    await executeSlashCommand(command('help'), help.ctx);
    expect(help.calls.showToast).toHaveBeenCalledWith(expect.stringContaining('/help'));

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

  it('validates and applies permission modes', async () => {
    const invalid = context();
    await executeSlashCommand(command('mode', 'yolo'), invalid.ctx);
    expect(invalid.calls.setMode).not.toHaveBeenCalled();

    const running = context({ running: true });
    await executeSlashCommand(command('mode', 'auto'), running.ctx);
    expect(running.calls.setMode).not.toHaveBeenCalled();

    const valid = context();
    await executeSlashCommand(command('mode', 'Plan'), valid.ctx);
    expect(valid.calls.setMode).toHaveBeenCalledWith('plan');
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
    expect(valid.calls.setProvider).toHaveBeenCalledWith('openai', 'gpt-4o-mini');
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
        summary: null,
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
        summary: null,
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
