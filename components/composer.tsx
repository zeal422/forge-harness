'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type SetStateAction,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import { ArrowUp, CornerDownRight, ImagePlus, Square, X } from 'lucide-react';
import type { PermissionMode } from '@/lib/types';
import type { ConfigProviderSummary } from '@/lib/client/types';
import { parseSlashCommand, type SlashCommand } from '@/lib/client/slash';
import { cx } from '@/lib/utils';
import { Select } from './ui/select';
import { ContextMeter } from './context-meter';
import { useComposerRestore } from './use-composer-restore';
import { useComposerImages } from './use-composer-images';
import { ALLOWED_IMAGE_TYPES, MAX_IMAGES, type ComposerImage } from './composer-images';
export type { ComposerImage } from './composer-images';
import { Kbd } from './ui';
import { MODE_LABELS, MODE_TOOLTIPS } from './permission-modes';
import { useSlashPalette } from './use-slash-palette';
const MODE_HINTS: Record<PermissionMode, string> = {
  auto: 'Auto: tools run without approval',
  default: 'Default: writes and shell need approval',
  plan: 'Plan: read-only research',
};
const noop = () => {};
export interface ComposerProps {
  value: string;
  onChange: Dispatch<SetStateAction<string>>;
  /** Session this composer belongs to; scopes drafts and attachments. */
  sessionId?: string | null;
  /** Attachments for the current session scope, owned by the shell. */
  images: ComposerImage[];
  onImagesChange: Dispatch<SetStateAction<ComposerImage[]>>;
  /** Writes a failed payload into its originating session's scope. */
  restoreToSessionScope?: (sessionId: string, content: string, images: ComposerImage[]) => number;
  /** Receives persistence verdicts for sends switched away from mid-flight. */
  restoreVerdictRef?: {
    current: ((sessionId: string, persisted: boolean, submissionId?: string) => boolean) | null;
  };
  /** Drops a deleted session's pending restore records. */
  purgeRestoreRef?: { current: ((sessionId: string) => void) | null };
  /** Submission owning the current run state, for verdict settlement. */
  verdictSubmissionId?: string | null;
  /** Dropped-image warning recorded for this scope by a foreign restore. */
  scopeImageWarning?: string | null;
  onClearScopeImageWarning?: () => void;
  running: boolean;
  /** Run lifecycle status, used to restore the draft after a failed send. */
  runStatus?: string;
  /** Current run error, used to restore the draft after a failed send. */
  sendError?: string | null;
  /** Transcript length, used to tell a persisted send from a failed one. */
  /** Whether the failed send had already persisted its user message. */
  errorPersisted?: boolean;
  /** Monotonic failure counter used to spot repeat failures. */
  errorAttempt?: number;
  providerId: string;
  providers: ConfigProviderSummary[];
  onProviderChange: (providerId: string) => void;
  model: string;
  models: Array<{ id: string; label: string }>;
  onModelChange: (model: string) => void;
  mode: PermissionMode;
  onModeChange: (mode: PermissionMode) => void;
  /** Modes offered by the server config; absent means all three locally. */
  permissionModes?: PermissionMode[];
  /** Estimated next-run context size and the model's documented window. */
  contextInfo?: { estimatedTokens: number; limitTokens: number | null } | null;
  /**
   * Effective server message-body limit. Cumulative image-budget enforcement
   * applies only below the local default; absent means local behavior.
   */
  messageBodyLimitBytes?: number;
  helpOpen?: boolean;
  onCloseHelp?: () => void;
  customSlashCommands?: readonly SlashCommand[];
  onSend: (content: string, images: ComposerImage[], submissionId?: string) => void;
  onStop: () => void;
}
export function Composer({
  value,
  onChange,
  sessionId = null,
  images,
  onImagesChange,
  restoreToSessionScope,
  restoreVerdictRef,
  purgeRestoreRef,
  verdictSubmissionId,
  scopeImageWarning,
  onClearScopeImageWarning,
  running,
  runStatus = 'idle',
  sendError = null,
  errorPersisted,
  errorAttempt,
  providerId,
  providers,
  onProviderChange,
  model,
  models,
  onModelChange,
  mode,
  onModeChange,
  permissionModes,
  contextInfo,
  messageBodyLimitBytes,
  helpOpen = false,
  onCloseHelp = noop,
  customSlashCommands = [],
  onSend,
  onStop,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const slashPalette = useSlashPalette({
    value,
    onChange,
    textareaRef,
    helpOpen,
    onCloseHelp,
    customCommands: customSlashCommands,
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [imageErrorState, setImageErrorState] = useState<{
    message: string | null;
    sessionId: string | null;
  }>({ message: null, sessionId: null });
  const setImageError = useCallback(
    (value: SetStateAction<string | null>) => {
      setImageErrorState((previous) => ({
        message:
          typeof value === 'function'
            ? value(previous.sessionId === sessionId ? previous.message : null)
            : value,
        sessionId,
      }));
    },
    [sessionId],
  );
  const imageError = imageErrorState.sessionId === sessionId ? imageErrorState.message : null;
  const [dragging, setDragging] = useState(false);
  const { addImages, removeImage, setImagesCentral, clearImages } = useComposerImages({
    images,
    onImagesChange,
    sessionId,
    messageBodyLimitBytes,
    setImageError,
  });
  const { recordSubmit, applyForeignVerdict, purgeSession } = useComposerRestore({
    onChange,
    sessionId,
    runStatus,
    sendError,
    errorPersisted,
    errorAttempt,
    verdictSubmissionId,
    messageBodyLimitBytes,
    setImages: setImagesCentral,
    setImageError,
    restoreToSessionScope,
  });
  useEffect(() => {
    if (!restoreVerdictRef) return;
    restoreVerdictRef.current = applyForeignVerdict;
    return () => {
      if (restoreVerdictRef.current === applyForeignVerdict) restoreVerdictRef.current = null;
    };
  }, [restoreVerdictRef, applyForeignVerdict]);
  useEffect(() => {
    if (!purgeRestoreRef) return;
    purgeRestoreRef.current = purgeSession;
    return () => {
      if (purgeRestoreRef.current === purgeSession) purgeRestoreRef.current = null;
    };
  }, [purgeRestoreRef, purgeSession]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [value]);

  const submit = () => {
    const content = value.trim();
    // While a run is active the message still goes through: the server queues
    // it and the agent receives it at the next turn boundary (steering).
    // Steering is text-only, so attached images stay attached for the next
    // fresh message instead of being silently dropped with the steer.
    if (!content && images.length === 0) return;
    // Image-only Enter during a run would post an empty steer (the server
    // 400s it) and clear the attachments into a request that never lands.
    // Block it here and keep the attachments for the next fresh message.
    if (running && !content) {
      if (images.length > 0) {
        setImageError('Add text to steer the run; images stay attached for your next message.');
      }
      return;
    }
    const steering = running && content.length > 0;
    // Custom commands keep the untrimmed draft so trailing spaces and
    // newlines reach expansion and exact restoration; others stay trimmed.
    const rawParsed = parseSlashCommand(value, customSlashCommands);
    const effectiveContent = rawParsed?.kind === 'custom' ? value : content;
    // Slash commands never consume attachments either: local commands
    // are pure UI actions, and /init and custom expansions send text
    // only, so clearing here
    // would discard images into a record that settles silently or
    // persists without them. Keep them attached like steering does;
    // the record then carries no images, so a failed /init restores
    // its text without duplicating attachments that never left.
    const slashCommand = !steering && rawParsed !== null;
    const keepImages = steering || slashCommand;
    const submissionId = recordSubmit(effectiveContent, keepImages ? [] : images, steering);
    // Clear before onSend: a guard rejection settles the submission
    // synchronously and restores into the cleared draft.
    onChange('');
    if (keepImages) {
      if (images.length > 0) {
        setImageError(
          steering
            ? 'Images stay attached for your next message; steering is text-only.'
            : 'Images stay attached for your next message; slash commands are text-only.',
        );
      }
    } else {
      clearImages();
      onClearScopeImageWarning?.();
      setImageError(null);
    }
    onSend(effectiveContent, keepImages ? [] : images, submissionId ?? undefined);
    if (textareaRef.current) textareaRef.current.style.height = '0px';
  };

  const providerOptions = providers.map((provider) => ({
    value: provider.id,
    label: provider.label,
    hint: provider.requiresAuth ? undefined : 'local',
  }));
  const modelOptions = models.map((modelOption) => ({
    value: modelOption.id,
    label: modelOption.label,
  }));
  const modeOptions = (permissionModes ?? ['auto', 'default', 'plan']).map((option) => ({
    value: option,
    label: MODE_LABELS[option],
    tooltip: MODE_TOOLTIPS[option],
  }));
  const displayMode = modeOptions.some((option) => option.value === mode)
    ? mode
    : (modeOptions[0]?.value ?? mode);

  return (
    // z-30 sits above chat content (z-10/z-20) but below drawers (z-50),
    // toast (z-60), and the providers modal (z-70). Without it, backdrop-blur
    // traps the dock at z-auto and menus inside cannot paint over the chat.
    <div className="border-line bg-surface/80 relative z-30 border-t px-3 pt-2 pb-3 backdrop-blur">
      {slashPalette.node}
      <div className="w-full">
        <div
          className={cx(
            'focus-within:border-lime/40 rounded-xl border bg-[#0b0f14] transition-colors',
            dragging ? 'border-lime/60' : running ? 'border-blue/30' : 'border-line-strong',
          )}
          onDragOver={(event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            setDragging(false);
            void addImages(Array.from(event.dataTransfer.files ?? []));
          }}
        >
          {images.length > 0 ? (
            <div className="flex flex-wrap gap-2 px-3 pt-3">
              {images.map((image, index) => (
                <span
                  key={`${image.name}-${index}`}
                  className="border-line-strong relative overflow-hidden rounded-lg border"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={image.preview} alt={image.name} className="h-14 w-14 object-cover" />
                  <button
                    type="button"
                    onClick={() => {
                      removeImage(index);
                      onClearScopeImageWarning?.();
                    }}
                    aria-label={`Remove ${image.name}`}
                    className="absolute top-0.5 right-0.5 rounded bg-black/70 p-0.5 text-white hover:bg-black"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {imageError || scopeImageWarning ? (
            <p className="text-warn px-4 pt-2 font-mono text-[10px]">
              {imageError ?? scopeImageWarning}
            </p>
          ) : null}
          <textarea
            data-testid="composer-input"
            ref={textareaRef}
            value={value}
            {...slashPalette.comboboxProps}
            onFocus={slashPalette.handleFocus}
            onBlur={slashPalette.handleBlur}
            onChange={(event) => {
              slashPalette.handleChange();
              onChange(event.target.value);
            }}
            onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
              const files = Array.from(event.clipboardData.files ?? []);
              if (files.length > 0) {
                event.preventDefault();
                void addImages(files);
              }
            }}
            onKeyDown={(event) => {
              if (slashPalette.handleKeyDown(event)) return;
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            placeholder={
              running
                ? 'The agent is working. Send a message to steer it between turns.'
                : 'Describe a coding task, paste an error, or drop in a screenshot…'
            }
            rows={1}
            className="text-fg placeholder:text-muted-2 max-h-60 w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed focus:outline-none"
          />
          <div
            data-testid="composer-row"
            className={cx('flex items-center gap-2 px-2.5 pb-2', running && 'flex-wrap')}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept={Array.from(ALLOWED_IMAGE_TYPES).join(',')}
              multiple
              className="hidden"
              onChange={(event: ChangeEvent<HTMLInputElement>) => {
                void addImages(Array.from(event.target.files ?? []));
                event.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="text-muted-2 hover:bg-surface-3 hover:text-fg flex h-8 items-center gap-1.5 rounded-lg border border-transparent px-2 text-xs transition-colors"
              title={
                running
                  ? 'Images are sent with a new run; steering messages are text-only'
                  : `Attach up to ${MAX_IMAGES} images (png, jpeg, webp, gif)`
              }
            >
              <ImagePlus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Attach</span>
            </button>
            <Select
              value={displayMode}
              onChange={(next) => onModeChange(next as PermissionMode)}
              options={modeOptions}
              disabled={running}
              ariaLabel="Permission mode"
              className="w-[76px] min-w-0 sm:w-[92px]"
            />
            <Select
              value={providerId}
              onChange={onProviderChange}
              options={providerOptions}
              disabled={running}
              ariaLabel="Provider"
              className="w-[104px] min-w-0 sm:w-[150px]"
            />
            <Select
              value={model}
              onChange={onModelChange}
              options={
                modelOptions.some((option) => option.value === model)
                  ? modelOptions
                  : [...modelOptions, { value: model, label: model }]
              }
              disabled={running}
              ariaLabel="Model"
              className="w-[112px] min-w-0 sm:w-[170px]"
            />
            <span className="text-muted-2 hidden min-w-0 flex-1 truncate font-mono text-[9px] lg:block">
              <Kbd>Enter</Kbd> send · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> newline
            </span>
            {running ? (
              <>
                <button
                  type="button"
                  onClick={submit}
                  disabled={!value.trim()}
                  className="border-lime/40 bg-lime/10 text-lime hover:bg-lime/20 ml-auto flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors disabled:opacity-40"
                  title="Send as steering message for the running agent"
                >
                  <CornerDownRight className="h-3 w-3" /> Steer
                </button>
                <button
                  type="button"
                  onClick={onStop}
                  className="border-danger/30 bg-danger/10 text-danger hover:bg-danger/20 flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors"
                >
                  <Square className="h-3 w-3 fill-current" /> Stop
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={!value.trim() && images.length === 0}
                className="bg-lime hover:bg-lime-dim ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#0b0e05] transition-colors disabled:bg-[#2c3520] disabled:text-[#6f7a5a]"
                aria-label="Send message"
                title="Send message"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
        <p className="text-muted-2 mt-1.5 flex flex-wrap items-center gap-x-2 pl-[17px] font-mono text-[9px]">
          {contextInfo ? <ContextMeter info={contextInfo} /> : null}
          <span>
            {MODE_HINTS[mode]} · <Kbd>/</Kbd>help for commands · Forge can read, write and execute
            code in this session&apos;s sandbox. Review approvals before allowing destructive
            commands.
          </span>
        </p>
      </div>
    </div>
  );
}
