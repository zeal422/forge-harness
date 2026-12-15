'use client';

import {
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
import { cx } from '@/lib/utils';
import {
  fitsImageBudget,
  IMAGE_BODY_OVERHEAD_RESERVE,
  MAX_MESSAGE_BODY_BYTES,
} from '@/lib/agent/images';
import { Select } from './ui/select';
import { ContextMeter } from './context-meter';
import { useComposerRestore } from './use-composer-restore';
import {
  ALLOWED_IMAGE_TYPES,
  fileToImage,
  MAX_IMAGES,
  type ComposerImage,
} from './composer-images';

export type { ComposerImage } from './composer-images';
import { Kbd } from './ui';

const MODE_HINTS: Record<PermissionMode, string> = {
  auto: 'Auto: tools run without approval',
  default: 'Default: writes and shell need approval',
  plan: 'Plan: read-only research',
};

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  /** Session this composer belongs to; scopes drafts and attachments. */
  sessionId?: string | null;
  /** Attachments for the current session scope, owned by the shell. */
  images: ComposerImage[];
  onImagesChange: Dispatch<SetStateAction<ComposerImage[]>>;
  running: boolean;
  /** Run lifecycle status, used to restore the draft after a failed send. */
  runStatus?: string;
  /** Current run error, used to restore the draft after a failed send. */
  sendError?: string | null;
  /** Transcript length, used to tell a persisted send from a failed one. */
  messageCount?: number;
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
  onSend: (content: string, images: ComposerImage[]) => void;
  onStop: () => void;
}

export function Composer({
  value,
  onChange,
  sessionId = null,
  images,
  onImagesChange,
  running,
  runStatus = 'idle',
  sendError = null,
  messageCount,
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
  onSend,
  onStop,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Latest attachments, updated synchronously by every composer mutation
  // below so post-await budget math never reads a stale render snapshot.
  const imagesRef = useRef(images);
  // Scope the current attachments belong to; kept in step with the prop so
  // a read started under one session can tell the composer has moved on.
  const sessionIdRef = useRef(sessionId);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  useEffect(() => {
    imagesRef.current = images;
  }, [images]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const { recordSubmit } = useComposerRestore({
    value,
    onChange,
    sessionId,
    runStatus,
    sendError,
    messageCount,
    errorPersisted,
    errorAttempt,
    messageBodyLimitBytes,
    images,
    setImages: onImagesChange,
    setImageError,
  });

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [value]);

  const addImages = async (files: Array<File | null>): Promise<void> => {
    const originSessionId = sessionId;
    const candidates = files.filter((file): file is File => !!file);
    if (candidates.length === 0) return;
    // Cap before reading: decoding files that would be discarded anyway
    // wastes memory on large drops or multi-selects.
    const slots = MAX_IMAGES - imagesRef.current.length;
    if (slots <= 0) {
      setImageError(`At most ${MAX_IMAGES} images per message.`);
      return;
    }
    if (candidates.length > slots) {
      setImageError(`Only ${slots} more image${slots === 1 ? '' : 's'} allowed per message.`);
    }
    // Validate in batches sized to the remaining slots, continuing past
    // invalid files until the slots fill, so an unsupported entry cannot
    // consume a slot a later valid file needed.
    const errors: string[] = [];
    const accepted: ComposerImage[] = [];
    let index = 0;
    while (index < candidates.length && accepted.length < slots) {
      const batch = candidates.slice(index, index + (slots - accepted.length));
      index += batch.length;
      const results = await Promise.all(batch.map(fileToImage));
      for (const result of results) {
        if (typeof result === 'string') errors.push(result);
        else if (accepted.length < slots) accepted.push(result);
      }
    }
    // The reads awaited: if the user switched sessions meanwhile, these
    // results belong to the old scope. Drop them instead of combining
    // them with the new session's attachments or writing to its scope.
    if (sessionIdRef.current !== originSessionId) return;
    if (errors.length > 0) {
      setImageError(errors[0] ?? null);
    } else if (candidates.length <= slots) {
      setImageError(null);
    }
    if (accepted.length === 0) return;
    // Budget and count selection run synchronously against the ref, which
    // every composer mutation keeps current: reads above awaited, and a
    // concurrent add or remove may have changed attachments meanwhile.
    // (Reading the outcome back from a state updater would race React
    // deferring or re-invoking that updater.)
    const current = imagesRef.current;
    const budgetApplies =
      messageBodyLimitBytes !== undefined && messageBodyLimitBytes < MAX_MESSAGE_BODY_BYTES;
    const room = Math.max(0, MAX_IMAGES - current.length);
    const kept: ComposerImage[] = [];
    let outcomeError: string | null = null;
    for (const image of accepted) {
      if (kept.length >= room) {
        outcomeError =
          room === 0
            ? `At most ${MAX_IMAGES} images per message.`
            : `Only ${room} more image${room === 1 ? '' : 's'} allowed per message.`;
        break;
      }
      if (budgetApplies && !fitsImageBudget([...current, ...kept, image], messageBodyLimitBytes)) {
        const used = [...current, ...kept].reduce((sum, item) => sum + item.data.length, 0);
        const remaining = Math.max(0, messageBodyLimitBytes - IMAGE_BODY_OVERHEAD_RESERVE - used);
        outcomeError = `This image would exceed the message size limit. About ${(remaining / 1_000_000).toFixed(1)} MB remains.`;
        break;
      }
      kept.push(image);
    }
    if (kept.length > 0) {
      const next = [...current, ...kept];
      imagesRef.current = next;
      onImagesChange(next);
    }
    if (outcomeError !== null) setImageError(outcomeError);
  };

  const removeImage = (index: number) => {
    const next = imagesRef.current.filter((_, i) => i !== index);
    imagesRef.current = next;
    onImagesChange(next);
    setImageError(null);
  };

  const submit = () => {
    const content = value.trim();
    // While a run is active the message still goes through: the server queues
    // it and the agent receives it at the next turn boundary (steering).
    // Steering is text-only, so attached images stay attached for the next
    // fresh message instead of being silently dropped with the steer.
    if (!content && images.length === 0) return;
    const steering = running && content.length > 0;
    recordSubmit(content, steering ? [] : images, steering);
    onSend(content, steering ? [] : images);
    onChange('');
    if (steering) {
      if (images.length > 0) {
        setImageError('Images stay attached for your next message; steering is text-only.');
      }
    } else {
      imagesRef.current = [];
      onImagesChange([]);
      setImageError(null);
    }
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
    label: option.charAt(0).toUpperCase() + option.slice(1),
  }));
  const displayMode = modeOptions.some((option) => option.value === mode)
    ? mode
    : (modeOptions[0]?.value ?? mode);

  return (
    <div className="border-line bg-surface/80 border-t px-3 pt-2 pb-3 backdrop-blur">
      <div className="mx-auto w-full max-w-4xl">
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
                    onClick={() => removeImage(index)}
                    aria-label={`Remove ${image.name}`}
                    className="absolute top-0.5 right-0.5 rounded bg-black/70 p-0.5 text-white hover:bg-black"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {imageError ? (
            <p className="text-warn px-4 pt-2 font-mono text-[10px]">{imageError}</p>
          ) : null}
          <textarea
            data-testid="composer-input"
            ref={textareaRef}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
              const files = Array.from(event.clipboardData.files ?? []);
              if (files.length > 0) {
                event.preventDefault();
                void addImages(files);
              }
            }}
            onKeyDown={(event) => {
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
              title={MODE_HINTS[mode]}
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
        <p className="text-muted-2 mt-1.5 flex flex-wrap items-center justify-center gap-x-2 font-mono text-[9px]">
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
