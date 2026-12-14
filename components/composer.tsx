'use client';

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import { ArrowUp, CornerDownRight, ImagePlus, Square, X } from 'lucide-react';
import type { PermissionMode } from '@/lib/types';
import type { ConfigProviderSummary } from '@/lib/client/types';
import { cx, formatTokens } from '@/lib/utils';
import {
  fitsImageBudget,
  IMAGE_BODY_OVERHEAD_RESERVE,
  MAX_MESSAGE_BODY_BYTES,
} from '@/lib/agent/images';
import { Select } from './ui/select';
import { Kbd } from './ui';

const MODE_HINTS: Record<PermissionMode, string> = {
  auto: 'Auto: tools run without approval',
  default: 'Default: writes and shell need approval',
  plan: 'Plan: read-only research',
};

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGES = 4;
/** Base64 grows ~4/3; keep the source file under ~2.5 MB. */
const MAX_IMAGE_BYTES = 2_500_000;

export interface ComposerImage {
  mediaType: string;
  /** Base64 payload without the data: prefix. */
  data: string;
  /** Local preview URL (data:). */
  preview: string;
  name: string;
}

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  running: boolean;
  /** Run lifecycle status, used to restore the draft after a failed send. */
  runStatus?: string;
  /** Current run error, used to restore the draft after a failed send. */
  sendError?: string | null;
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

function ContextMeter({ info }: { info: NonNullable<ComposerProps['contextInfo']> }) {
  const percent = info.limitTokens
    ? Math.min(999, Math.round((info.estimatedTokens / info.limitTokens) * 100))
    : null;
  return (
    <span
      className="text-muted-2 font-mono text-[9.5px]"
      title="Estimated size of the context the next run would send, from the stored transcript plus the system prompt. The limit comes from the model's documented window."
    >
      ctx ~{formatTokens(info.estimatedTokens)}
      {info.limitTokens ? (
        <>
          {' '}
          · {formatTokens(info.limitTokens)} limit · {percent}%
        </>
      ) : (
        ' · limit unknown'
      )}
    </span>
  );
}

function fileToImage(file: File): Promise<ComposerImage | string> {
  return new Promise((resolve) => {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      resolve(`Unsupported image type: ${file.type || file.name}`);
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      resolve(`${file.name} is over 2.5 MB.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      if (!result.startsWith('data:') || comma === -1) {
        resolve(`${file.name} could not be read as an image.`);
        return;
      }
      resolve({
        mediaType: file.type,
        data: result.slice(comma + 1),
        preview: result,
        name: file.name || 'pasted image',
      });
    };
    reader.onerror = () => resolve(`${file.name} could not be read.`);
    reader.readAsDataURL(file);
  });
}

export function Composer({
  value,
  onChange,
  running,
  runStatus = 'idle',
  sendError = null,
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
  const [images, setImages] = useState<ComposerImage[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // Last submitted payload, restored into the composer when the send fails
  // before anything was persisted so the user's text is not lost.
  const pendingSubmitRef = useRef<{ content: string; images: ComposerImage[] } | null>(null);
  const prevRunStatusRef = useRef(runStatus);

  useEffect(() => {
    const previousStatus = prevRunStatusRef.current;
    prevRunStatusRef.current = runStatus;
    const pending = pendingSubmitRef.current;
    if (!pending) return;
    if (runStatus === 'idle' && previousStatus !== 'idle') {
      pendingSubmitRef.current = null;
      return;
    }
    if (runStatus === 'error' && previousStatus !== 'error' && sendError) {
      pendingSubmitRef.current = null;
      if (value === '') {
        onChange(pending.content);
        if (pending.images.length > 0) setImages(pending.images);
      }
    }
  }, [runStatus, sendError, value, onChange]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [value]);

  const addImages = async (files: Array<File | null>): Promise<void> => {
    const candidates = files.filter((file): file is File => !!file);
    if (candidates.length === 0) return;
    const results = await Promise.all(candidates.map(fileToImage));
    const errors = results.filter((item): item is string => typeof item === 'string');
    const accepted = results.filter((item): item is ComposerImage => typeof item !== 'string');
    setImageError(errors.length > 0 ? (errors[0] ?? null) : null);
    if (accepted.length === 0) return;
    setImages((previous) => {
      const room = MAX_IMAGES - previous.length;
      if (room <= 0) {
        setImageError(`At most ${MAX_IMAGES} images per message.`);
        return previous;
      }
      let pool = accepted;
      if (messageBodyLimitBytes !== undefined && messageBodyLimitBytes < MAX_MESSAGE_BODY_BYTES) {
        const kept: ComposerImage[] = [];
        for (const image of accepted) {
          if (fitsImageBudget([...previous, ...kept, image], messageBodyLimitBytes)) {
            kept.push(image);
            continue;
          }
          const used = [...previous, ...kept].reduce((sum, item) => sum + item.data.length, 0);
          const remaining = Math.max(0, messageBodyLimitBytes - IMAGE_BODY_OVERHEAD_RESERVE - used);
          setImageError(
            `This image would exceed the message size limit. About ${(remaining / 1_000_000).toFixed(1)} MB remains.`,
          );
          break;
        }
        pool = kept;
        if (pool.length === 0) return previous;
      }
      if (pool.length > room) {
        setImageError(`Only ${room} more image${room === 1 ? '' : 's'} allowed per message.`);
      }
      return [...previous, ...pool.slice(0, room)];
    });
  };

  const removeImage = (index: number) => {
    setImages((previous) => previous.filter((_, i) => i !== index));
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
    pendingSubmitRef.current = { content, images: steering ? [] : images };
    onSend(content, steering ? [] : images);
    onChange('');
    if (steering) {
      if (images.length > 0) {
        setImageError('Images stay attached for your next message; steering is text-only.');
      }
    } else {
      setImages([]);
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
          <div className="flex items-center gap-2 px-2.5 pb-2">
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
              className="w-[92px]"
            />
            <Select
              value={providerId}
              onChange={onProviderChange}
              options={providerOptions}
              disabled={running}
              ariaLabel="Provider"
              className="w-[150px]"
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
              className="w-[170px]"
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
