import type { PermissionMode } from '@/lib/types';
import type { AppConfig as ClientAppConfig } from './types';
import { INIT_PROMPT, type ParsedSlash } from './slash';
import { formatCompactChars } from './transcript';

export interface CompactResponse {
  ok: boolean;
  reason: string;
  droppedMessages: number;
  droppedToolCalls: number;
  charsBefore: number;
  /** Persisted-history size, or null when no session history is available. */
  charsAfter: number | null;
  /** Whether `charsAfter` exceeds `maxChars`; null mirrors `charsAfter`. */
  overBudget: boolean | null;
  maxChars: number;
  summary: string | null;
  summarySource: 'model' | 'fallback' | null;
  /** Failure detail on `error` results; the production route sends these as HTTP 500 instead. */
  error?: string;
}

export interface SlashCommandContext {
  sessionId: string | null;
  running: boolean;
  model: string;
  providers: ClientAppConfig['providers'];
  sendMessage: (content: string) => Promise<void>;
  stop: () => Promise<void>;
  changeMode: (
    mode: PermissionMode,
  ) => Promise<
    { ok: true; mode: PermissionMode } | { ok: false; mode: PermissionMode; error: string }
  >;
  setModel: (model: string) => void;
  setProvider: (providerId: string, model: string) => void;
  resync: () => Promise<void>;
  refreshWorkspace: () => void;
  showToast: (message: string) => void;
  showSlashHelp: () => void;
  compactSession: (sessionId: string) => Promise<CompactResponse>;
  /**
   * Expands a custom command server-side for this session and returns the
   * prompt to send. Absent means custom commands cannot run in this shell.
   */
  expandCustomCommand?: (name: string, args: string) => Promise<string>;
}

/**
 * Runs one parsed slash command. Pure UI actions stay here; /compact and
 * /init delegate back to the shell through the context callbacks.
 */
export async function executeSlashCommand(
  parsed: ParsedSlash,
  ctx: SlashCommandContext,
): Promise<void> {
  if (parsed.kind === 'unknown') {
    ctx.showToast(`Unknown command /${parsed.name}. Type /help for the list.`);
    return;
  }
  if (parsed.kind === 'custom') {
    // Custom commands expand server-side (the template never ships to the
    // client) and the expanded prompt rides the normal send path, so
    // draft/restore and steering semantics match a typed message.
    if (!ctx.sessionId) {
      ctx.showToast('Create a session before using custom commands.');
      return;
    }
    if (!ctx.expandCustomCommand) {
      ctx.showToast(`Custom command /${parsed.command.name} is unavailable.`);
      return;
    }
    try {
      const prompt = await ctx.expandCustomCommand(parsed.command.name, parsed.args);
      await ctx.sendMessage(prompt);
    } catch (error) {
      ctx.showToast(
        error instanceof Error ? error.message : `Custom command /${parsed.command.name} failed.`,
      );
    }
    return;
  }
  const { command, args } = parsed;
  switch (command.name) {
    case 'help':
      ctx.showSlashHelp();
      break;
    case 'abort':
      if (ctx.running) await ctx.stop();
      else ctx.showToast('No run is active.');
      break;
    case 'export': {
      if (!ctx.sessionId) {
        ctx.showToast('Create a session before exporting.');
        break;
      }
      const anchor = document.createElement('a');
      anchor.href = `/api/sessions/${ctx.sessionId}/export`;
      anchor.download = '';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      break;
    }
    case 'mode': {
      const next = args.trim().toLowerCase();
      if (next !== 'auto' && next !== 'default' && next !== 'plan') {
        ctx.showToast('Usage: /mode auto | default | plan');
        break;
      }
      if (ctx.running) {
        ctx.showToast('Stop the running agent before switching modes.');
        break;
      }
      const result = await ctx.changeMode(next);
      // The mode hook already showed the error toast on failure; only a
      // settled server-effective mode earns the success line.
      if (result.ok) ctx.showToast(`Permission mode: ${result.mode}`);
      break;
    }
    case 'model': {
      const next = args.trim();
      if (!next) {
        ctx.showToast(`Usage: /model <model-id> (current: ${ctx.model})`);
        break;
      }
      if (ctx.running) {
        ctx.showToast('Stop the running agent before switching models.');
        break;
      }
      ctx.setModel(next);
      ctx.showToast(`Model: ${next}`);
      break;
    }
    case 'provider': {
      const provider = ctx.providers.find((item) => item.id === args.trim());
      if (!provider) {
        const known = ctx.providers.map((item) => item.id).join(', ');
        ctx.showToast(`Usage: /provider <provider-id> (known: ${known || 'none'})`);
        break;
      }
      if (ctx.running) {
        ctx.showToast('Stop the running agent before switching providers.');
        break;
      }
      ctx.setProvider(provider.id, provider.defaultModel);
      ctx.showToast(`Provider: ${provider.label}`);
      break;
    }
    case 'compact': {
      if (!ctx.sessionId) {
        ctx.showToast('Create a session before compacting.');
        break;
      }
      if (ctx.running) {
        ctx.showToast('Stop the running agent before compacting.');
        break;
      }
      try {
        const result = await ctx.compactSession(ctx.sessionId);
        if (!result.ok) {
          const base =
            result.reason === 'nothing-to-drop'
              ? result.overBudget
                ? 'Too few older messages to compact manually.'
                : 'History is short; nothing to compact yet.'
              : result.reason === 'running'
                ? result.charsAfter === null
                  ? 'A run is already active for this session; nothing was compacted.'
                  : 'A run claimed this session while summarizing; nothing was compacted.'
                : result.reason === 'missing-session'
                  ? 'That session no longer exists; nothing was compacted.'
                  : result.reason === 'changed'
                    ? 'History changed while summarizing; nothing was compacted. Try again.'
                    : result.reason === 'error'
                      ? result.error
                        ? `Compaction failed: ${result.error}`
                        : 'Compaction failed.'
                      : 'Nothing to compact.';
          const warnsOverBudget =
            result.overBudget === true &&
            result.charsAfter !== null &&
            (result.reason === 'nothing-to-drop' ||
              result.reason === 'changed' ||
              result.reason === 'running');
          ctx.showToast(
            warnsOverBudget
              ? `${base} History remains over the ${result.maxChars}-character budget (${result.charsAfter} chars in history).${result.reason === 'nothing-to-drop' ? ' Sending another prompt may let automatic compaction summarize older messages then.' : ''}`
              : base,
          );
          break;
        }
        if (result.summarySource === 'fallback') {
          const base =
            'Compaction used a fallback note: the summarizer failed or produced no usable summary text, so older messages were replaced with a generic note.';
          ctx.showToast(
            result.overBudget === true && result.charsAfter !== null
              ? `${base} History is still over the ${result.maxChars}-character budget (${result.charsAfter} chars in history).`
              : base,
          );
        } else if (result.overBudget === true && result.charsAfter !== null) {
          ctx.showToast(
            `Compacted, but history is still over the ${result.maxChars}-character budget (${result.charsAfter} chars in history).`,
          );
        } else {
          const freed = result.charsBefore - (result.charsAfter ?? result.charsBefore);
          ctx.showToast(
            freed < 0
              ? `Compacted: dropped ${result.droppedMessages} messages and ${result.droppedToolCalls} tool results, but history grew by ${formatCompactChars(-freed)}.`
              : `Compacted: dropped ${result.droppedMessages} messages and ${result.droppedToolCalls} tool results, ${formatCompactChars(freed)} of context freed.`,
          );
        }
        await ctx.resync();
        ctx.refreshWorkspace();
      } catch (error) {
        ctx.showToast(error instanceof Error ? error.message : 'Compaction failed.');
      }
      break;
    }
    case 'init': {
      if (!ctx.sessionId) {
        ctx.showToast('Create a session first; /init writes into its workspace.');
        break;
      }
      if (ctx.running) {
        ctx.showToast('Stop the running agent first.');
        break;
      }
      await ctx.sendMessage(INIT_PROMPT);
      break;
    }
    default:
      ctx.showToast('This command is not implemented.');
  }
}
