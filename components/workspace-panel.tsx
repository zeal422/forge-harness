'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  RefreshCw,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/client/api';
import type { WorkspaceTreeNode } from '@/lib/workspace';
import { cx, languageForPath } from '@/lib/utils';
import { Badge, Button, EmptyState, Spinner } from './ui';

interface FileContent {
  path: string;
  content: string;
  language: string;
  /** Workspace version (and session) the read belongs to. */
  version: number;
  sessionId: string;
}

interface InstructionsSummary {
  global: string | null;
  root: string | null;
  nested: string[];
  rules: string[];
}

interface WorkspaceResponse {
  tree: WorkspaceTreeNode;
  instructionsFile: string | null;
  instructions?: InstructionsSummary;
}

function TreeRow({
  node,
  depth,
  expanded,
  onToggle,
  onSelectFile,
  selectedPath,
}: {
  node: WorkspaceTreeNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  onSelectFile: (path: string) => void;
  selectedPath: string | null;
}) {
  const isExpanded = expanded.has(node.path);
  const isDir = node.type === 'directory';
  const Icon = isDir ? (isExpanded ? FolderOpen : Folder) : FileCode2;
  return (
    <div>
      <button
        type="button"
        onClick={() => (isDir ? onToggle(node.path) : onSelectFile(node.path))}
        className={cx(
          'flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left font-mono text-[11px] transition-colors',
          selectedPath === node.path
            ? 'bg-lime/[0.08] text-lime'
            : 'hover:bg-surface-3 hover:text-fg text-[#b9c6d2]',
        )}
        style={{ paddingLeft: `${8 + depth * 12}px` }}
      >
        {isDir ? (
          <ChevronRight
            className={cx(
              'text-muted-2 h-3 w-3 shrink-0 transition-transform',
              isExpanded && 'rotate-90',
            )}
          />
        ) : (
          <span className="w-3" />
        )}
        <Icon className="text-muted h-3 w-3 shrink-0" />
        <span className="truncate">{node.name}</span>
      </button>
      {isDir && isExpanded
        ? node.children?.map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              onToggle={onToggle}
              onSelectFile={onSelectFile}
              selectedPath={selectedPath}
            />
          ))
        : null}
    </div>
  );
}

function CodeView({ content }: { content: string }) {
  const lines = useMemo(() => content.split('\n').slice(0, 2000), [content]);
  const width = String(lines.length).length;
  return (
    <div className="overflow-auto">
      <pre className="min-h-full py-2 font-mono text-[10.5px] leading-[1.6]">
        {lines.map((line, index) => (
          <div key={index} className="flex">
            <span
              className="border-line text-muted-2/60 sticky left-0 border-r bg-[#0a0e13] px-2 text-right select-none"
              style={{ minWidth: `${width + 2}ch` }}
            >
              {index + 1}
            </span>
            <span className="px-3 whitespace-pre text-[#c4d0db]">{line || ' '}</span>
          </div>
        ))}
        {content.split('\n').length > 2000 ? (
          <p className="text-warn px-3 py-2 font-mono text-[10px]">
            Preview truncated at 2000 lines.
          </p>
        ) : null}
      </pre>
    </div>
  );
}

export function WorkspacePanel({
  sessionId,
  version,
  enabled = true,
}: {
  sessionId: string | null;
  version: number;
  /** False while the hosting panel is hidden; defers fetching until shown. */
  enabled?: boolean;
}) {
  const [tree, setTree] = useState<WorkspaceTreeNode | null>(null);
  const [instructionsFile, setInstructionsFile] = useState<string | null>(null);
  const [instructionsSummary, setInstructionsSummary] = useState<InstructionsSummary | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['.']));
  const [selected, setSelected] = useState<FileContent | null>(null);
  const [previewError, setPreviewError] = useState<{
    path: string;
    message: string;
    version: number;
    sessionId: string;
  } | null>(null);
  const [loading, setLoading] = useState(!!sessionId);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const openRequestRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!sessionId || !enabled) return;
    let cancelled = false;
    // Invalidate reads opened for earlier versions at fetch start. Reads
    // opened after this point carry the current version stamp and stay valid
    // when the tree response lands; previous-version previews hide by stamp.
    openRequestRef.current += 1;
    apiFetch<WorkspaceResponse>(`/api/workspace?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => {
        if (cancelled) return;
        setTree(result.tree);
        setInstructionsFile(result.instructionsFile ?? null);
        setInstructionsSummary(result.instructions ?? null);
        setError(null);
        setExpanded((previous) => new Set(['.', ...previous]));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load workspace');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, version, enabled]);

  // Clear the copy-confirmation timer on unmount.
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const toggle = (path: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const openFile = async (path: string) => {
    if (!sessionId) return;
    // Rapid clicks must not race: only the newest request may render.
    const requestId = ++openRequestRef.current;
    setPreviewError(null);
    try {
      const result = await apiFetch<{
        content: string;
        language: string;
        truncated: boolean;
      }>(
        `/api/workspace/file?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`,
      );
      if (openRequestRef.current !== requestId) return;
      setSelected({ path, content: result.content, language: result.language, version, sessionId });
    } catch (err) {
      if (openRequestRef.current !== requestId) return;
      // Keep failures out of the preview content so Copy and Download can
      // never hand back an error message as if it were file content.
      setSelected(null);
      setPreviewError({
        path,
        message: err instanceof Error ? err.message : 'Failed to open file',
        version,
        sessionId,
      });
    }
  };

  const visibleSelected =
    selected && selected.sessionId === sessionId && selected.version === version ? selected : null;
  const visiblePreviewError =
    previewError && previewError.sessionId === sessionId && previewError.version === version
      ? previewError
      : null;

  const summaryRoot = instructionsSummary?.root ?? instructionsFile;
  const instructionFiles = [
    ...(instructionsSummary?.global ? [`global: ${instructionsSummary.global}`] : []),
    ...(summaryRoot ? [summaryRoot] : []),
    ...(instructionsSummary?.nested ?? []),
    ...(instructionsSummary?.rules ?? []),
  ];
  const firstNestedFile = instructionsSummary?.nested[0];
  const globalBasename = instructionsSummary?.global?.split(/[\\/]/).filter(Boolean).at(-1);
  const instructionBadge = instructionsFile
    ? instructionsFile
    : instructionsSummary?.global
      ? `${globalBasename ?? 'AGENTS.md'} (global)`
      : firstNestedFile
        ? (firstNestedFile.split('/').pop() ?? 'nested instructions')
        : instructionsSummary && instructionsSummary.rules.length > 0
          ? `.forge/rules (${instructionsSummary.rules.length})`
          : null;

  const copy = async () => {
    if (!visibleSelected) return;
    try {
      await navigator.clipboard.writeText(visibleSelected.content);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable.
    }
  };

  const download = () => {
    if (!visibleSelected) return;
    const blob = new Blob([visibleSelected.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = visibleSelected.path.split('/').pop() || 'file';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  if (!sessionId) {
    return (
      <EmptyState
        icon={<Folder className="h-4 w-4" />}
        title="No workspace"
        description="Create or select a session to inspect its files."
      />
    );
  }

  if (loading && !tree) {
    return (
      <div className="text-muted flex items-center gap-2 p-4 text-xs">
        <Spinner /> Loading workspace…
      </div>
    );
  }

  if (error && !tree) {
    return <p className="text-danger p-4 text-xs">{error}</p>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-line flex items-center justify-between border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-muted-2 font-mono text-[9px] tracking-widest uppercase">
            workspace files
          </span>
          {instructionBadge ? (
            <span
              title={`Currently discovered instruction files: ${instructionFiles.join(', ')}; instruction context is captured when a run starts`}
            >
              <Badge variant="accent">{instructionBadge}</Badge>
            </span>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setLoading(true);
            apiFetch<WorkspaceResponse>(`/api/workspace?sessionId=${encodeURIComponent(sessionId)}`)
              .then((result) => {
                setTree(result.tree);
                setInstructionsFile(result.instructionsFile ?? null);
                setInstructionsSummary(result.instructions ?? null);
              })
              .catch(() => {
                // Keep the previous tree on transient failures.
              })
              .finally(() => setLoading(false));
          }}
          aria-label="Refresh"
          title="Refresh"
        >
          <RefreshCw className={cx('h-3 w-3', loading && 'animate-spin')} />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {tree ? (
          <TreeRow
            node={tree}
            depth={0}
            expanded={expanded}
            onToggle={toggle}
            onSelectFile={(path) => void openFile(path)}
            selectedPath={visibleSelected?.path ?? null}
          />
        ) : null}
        {tree && tree.children?.length === 0 ? (
          <p className="text-muted-2 px-3 py-6 text-center text-[11px]">
            Empty workspace. Ask the agent to scaffold something.
          </p>
        ) : null}
      </div>

      {visibleSelected ? (
        <div className="border-line flex min-h-0 flex-1 flex-col border-t bg-[#0a0e13]">
          <div className="border-line flex items-center gap-2 border-b px-2.5 py-1.5">
            <FileText className="text-muted h-3 w-3 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[#cfdae4]">
              {visibleSelected.path}
            </span>
            <Badge>{languageForPath(visibleSelected.path)}</Badge>
            <button
              type="button"
              onClick={() => void copy()}
              className="text-muted-2 hover:bg-surface-3 hover:text-fg rounded p-1"
              aria-label="Copy file"
              title="Copy file"
            >
              {copied ? (
                <span className="text-mint text-[9px]">ok</span>
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
            <button
              type="button"
              onClick={download}
              className="text-muted-2 hover:bg-surface-3 hover:text-fg rounded p-1"
              aria-label="Download file"
              title="Download file"
            >
              <Download className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="text-muted-2 hover:bg-surface-3 hover:text-fg rounded p-1"
              aria-label="Close preview"
              title="Close preview"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <CodeView content={visibleSelected.content} />
          </div>
        </div>
      ) : null}

      {visiblePreviewError ? (
        <div className="border-line flex min-h-0 flex-col border-t bg-[#0a0e13]">
          <div className="border-line flex items-center gap-2 border-b px-2.5 py-1.5">
            <FileText className="text-danger h-3 w-3 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[#cfdae4]">
              {visiblePreviewError.path}
            </span>
            <button
              type="button"
              onClick={() => setPreviewError(null)}
              className="text-muted-2 hover:bg-surface-3 hover:text-fg rounded p-1"
              title="Close preview"
              aria-label="Close preview"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <p role="alert" className="text-danger px-3 py-3 text-[11px] leading-relaxed">
            {visiblePreviewError.message}
          </p>
        </div>
      ) : null}
    </div>
  );
}
