'use client';

import { isValidElement, memo, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import { cx } from '@/lib/utils';

function CodeBlock({ children, className }: { children?: ReactNode; className?: string }) {
  const [copied, setCopied] = useState(false);
  const text = String(children ?? '').replace(/\n$/, '');
  const language = /language-(\w+)/.exec(className ?? '')?.[1];

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; the code is still selectable.
    }
  };

  return (
    <div className="group border-line relative my-3 overflow-hidden rounded-lg border bg-[#0a0e13]">
      <div className="border-line bg-surface-2 flex items-center justify-between border-b px-3 py-1.5">
        <span className="text-muted-2 font-mono text-[10px] tracking-widest uppercase">
          {language ?? 'text'}
        </span>
        <button
          type="button"
          onClick={copy}
          className="text-muted hover:bg-surface-3 hover:text-fg flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors"
        >
          {copied ? <Check className="text-mint h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-[#dfe7ef]">
        <code>{text}</code>
      </pre>
    </div>
  );
}

/**
 * Block code is decided by the parent `pre` element, not by sniffing the
 * children string: an inline code span containing a newline is legal
 * CommonMark and must not grow copy-button chrome.
 */
function MarkdownPre({ children }: { children?: ReactNode }) {
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const codeElement = children;
    return (
      <CodeBlock className={codeElement.props.className}>{codeElement.props.children}</CodeBlock>
    );
  }
  return (
    <pre className="border-line overflow-x-auto rounded-lg border bg-[#0a0e13] p-3 font-mono text-[12px] leading-relaxed text-[#dfe7ef]">
      {children}
    </pre>
  );
}

function MarkdownCode({ className, children }: { className?: string; children?: ReactNode }) {
  if (className?.includes('language-')) {
    return <CodeBlock className={className}>{children}</CodeBlock>;
  }
  return (
    <code className="bg-surface-3 rounded px-1.5 py-0.5 font-mono text-[0.85em] text-[#d9f99d]">
      {children}
    </code>
  );
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="border-line overflow-x-auto rounded-lg border">
      <table>{children}</table>
    </div>
  );
}

// Module-level so ReactMarkdown sees stable component identities: inline
// definitions remount tables and links on every parent re-render.
const markdownComponents = {
  pre: MarkdownPre,
  code: MarkdownCode,
  a: MarkdownLink,
  table: MarkdownTable,
};

export const Markdown = memo(function Markdown({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  return (
    <div
      className={cx('prose-chat min-w-0 text-[13.5px] leading-relaxed text-[#d5dee6]', className)}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {content}
      </ReactMarkdown>
    </div>
  );
});
