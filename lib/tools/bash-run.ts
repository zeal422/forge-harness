import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { resolveInsideWorkspace, relativeToWorkspace } from '../workspace';
import { resolveDataDir } from '../deploy-target';
import { truncate } from '../utils';
import { resolveSpawnTarget } from './sandbox';
import { ToolInputError } from './types';
import { isBlockedCommand } from './bash-classify';
import { redactText } from '../security/redact';
import { buildEnvironment } from '../child-environment';

export { buildEnvironment } from '../child-environment';

export const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_CHARS = 200_000;
const MAX_FILE_BYTES = 2_000_000;
const TERMINATION_GRACE_MS = 500;
const MAX_OUTPUT_FILES = 200;
const MAX_OUTPUT_TOTAL_BYTES = 50_000_000;

export interface BashRunResult {
  command: string;
  cwd: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  outputPath: string | null;
}

/**
 * Keeps the bash output folder bounded: newest files win, and the oldest are
 * removed once either the file-count or total-byte budget is exceeded.
 */
export function pruneOutputLogs(
  dir: string,
  limits: { maxFiles?: number; maxBytes?: number } = {},
): void {
  const maxFiles = limits.maxFiles ?? MAX_OUTPUT_FILES;
  const maxBytes = limits.maxBytes ?? MAX_OUTPUT_TOTAL_BYTES;
  let entries: Array<{ file: string; size: number; mtimeMs: number }>;
  try {
    entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^bash-.*\.log$/.test(entry.name))
      .map((entry) => {
        const file = path.join(dir, entry.name);
        const stat = fs.statSync(file);
        return { file, size: stat.size, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return;
  }
  let total = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    total += entry.size;
    if (index >= maxFiles || total > maxBytes) {
      try {
        fs.unlinkSync(entry.file);
      } catch {
        // A concurrent pruner may have removed it first.
      }
    }
  }
}

export async function runBash(options: {
  command: string;
  workspace: string;
  cwd?: string;
  timeoutMs?: number;
  signal: AbortSignal;
  outputPath?: string | null;
  /** Data root for bash output logs; defaults to the resolved data dir. */
  dataDir?: string;
  sandbox?: { network: boolean };
  /** Final workspace-identity check; invoked after validation and again before spawn. */
  assertWorkspace?: () => void;
  /** Configured secret values masked out of captured output and the log file. A getter resolves at redaction time, after the command ran. */
  secrets?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
}): Promise<BashRunResult> {
  const startedAt = performance.now();
  const cwd = resolveInsideWorkspace(options.workspace, options.cwd ?? '.');
  const blocked = isBlockedCommand(options.command);
  if (blocked) {
    throw new ToolInputError(`Command blocked: ${blocked}`);
  }
  if (options.signal.aborted) {
    throw new ToolInputError('Operation aborted before the command started.');
  }
  options.assertWorkspace?.();

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let stdout = '';
  let stderr = '';
  let truncated = false;

  const append = (chunk: string, target: 'stdout' | 'stderr') => {
    const current = target === 'stdout' ? stdout : stderr;
    if (current.length + chunk.length > MAX_CAPTURE_CHARS) {
      const remaining = Math.max(0, MAX_CAPTURE_CHARS - current.length);
      const piece = chunk.slice(0, remaining);
      if (target === 'stdout') stdout += piece;
      else stderr += piece;
      truncated = true;
      return;
    }
    if (target === 'stdout') stdout += chunk;
    else stderr += chunk;
  };

  const target = resolveSpawnTarget({
    command: options.command,
    sandbox: options.sandbox,
    workspace: path.resolve(options.workspace),
    cwd,
  });
  if (target.warning) {
    stderr += `${target.warning}\n`;
  }

  // Target resolution is synchronous, but recheck at the last moment so a
  // swap landing during preparation still cannot spawn into a replacement.
  options.assertWorkspace?.();
  const child = spawn(target.bin, target.args, {
    cwd,
    env: buildEnvironment(),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => append(chunk, 'stdout'));
  child.stderr?.on('data', (chunk: string) => append(chunk, 'stderr'));

  let timedOut = false;
  let aborted = false;
  let forceKillTimer: NodeJS.Timeout | undefined;
  const signalGroup = (pid: number, signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  const kill = () => {
    const pid = child.pid;
    if (pid === undefined) return;
    // Let the child flush pending writes before escalating to SIGKILL.
    signalGroup(pid, 'SIGTERM');
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => signalGroup(pid, 'SIGKILL'), TERMINATION_GRACE_MS);
    }
  };

  const timeout = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);

  const onAbort = () => {
    aborted = true;
    kill();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  const exitCode = await new Promise<number | null>((resolve) => {
    child.on('error', (error) => {
      stderr += `\n[spawn error] ${error.message}`;
      resolve(null);
    });
    child.on('close', (code) => {
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve(code);
    });
  });

  clearTimeout(timeout);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  options.signal.removeEventListener('abort', onAbort);

  const durationMs = Math.round(performance.now() - startedAt);
  const finalExitCode = exitCode ?? (aborted ? 130 : timedOut ? 124 : 1);
  if (timedOut) {
    // Before the log is written so the persisted record shows why the
    // capture ended, exactly like the returned summary does.
    stderr += `\n[command timed out after ${timeoutMs}ms]`;
  }

  // Redaction is unconditional: credential-shaped values are masked even when
  // no secrets are configured, because the persisted log file is never
  // re-processed downstream. Exact configured secrets are masked on top, and
  // the caller redacts again as defense in depth (idempotent).
  let resolvedSecrets: unknown;
  try {
    resolvedSecrets =
      typeof options.secrets === 'function' ? options.secrets() : (options.secrets ?? []);
  } catch {
    resolvedSecrets = [];
  }
  const redactionOptions = {
    secrets: Array.isArray(resolvedSecrets) ? resolvedSecrets : [],
  };
  stdout = redactText(stdout, redactionOptions);
  stderr = redactText(stderr, redactionOptions);

  let outputPath: string | null = null;
  // The log carries the command line too, so a secret that only appears in
  // the command itself is still masked before it touches disk.
  const logParts = [`$ ${options.command}`, stdout, stderr].filter(Boolean);
  const log = redactText(logParts.join('\n'), redactionOptions);
  if (log.length > 0) {
    const outputsDir = path.join(options.dataDir ?? resolveDataDir(), 'outputs');
    fs.mkdirSync(outputsDir, { recursive: true });
    const fileName = `bash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`;
    outputPath = options.outputPath ?? path.join(outputsDir, fileName);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, log.slice(0, MAX_FILE_BYTES), 'utf8');
    pruneOutputLogs(outputsDir);
  }

  if (aborted) {
    throw new ToolInputError('Command aborted by user.');
  }

  return {
    command: options.command,
    cwd: relativeToWorkspace(options.workspace, cwd),
    exitCode: finalExitCode,
    timedOut,
    truncated,
    durationMs,
    stdout,
    stderr,
    outputPath,
  };
}

export function summarize(result: BashRunResult): string {
  const parts = [`$ ${result.command}`];
  if (result.stdout.trim()) parts.push(result.stdout);
  if (result.stderr.trim()) parts.push(result.stderr);
  if (!result.stdout.trim() && !result.stderr.trim()) parts.push('(no output)');
  const notes: string[] = [`exit code: ${result.exitCode}`];
  if (result.timedOut) notes.push('timed out');
  if (result.truncated) notes.push('output truncated');
  parts.push(`[${notes.join(' · ')}] [${(result.durationMs / 1000).toFixed(2)}s]`);
  if (result.outputPath) parts.push(`[full output: ${result.outputPath}]`);
  return truncate(parts.join('\n'), 32_000);
}
