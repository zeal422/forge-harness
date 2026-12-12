import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Forge: coding agent harness',
  description:
    'A full-stack LLM harness for coding tasks with real tools, approvals, streaming runs and a live workspace.',
};

export const viewport: Viewport = {
  themeColor: '#090b0e',
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="bg-canvas text-fg antialiased">{children}</body>
    </html>
  );
}
