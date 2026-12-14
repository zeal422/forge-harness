import { describe, expect, it } from 'vitest';
import {
  errorMessage,
  escapeRegExp,
  formatBytes,
  formatCost,
  formatDuration,
  formatTokens,
  languageForPath,
  pluralize,
  relativeTime,
  stripHtml,
  truncate,
  truncateMiddle,
} from '@/lib/utils';

describe('format helpers', () => {
  it('formats durations', () => {
    expect(formatDuration(null)).toBe('-');
    expect(formatDuration(undefined)).toBe('-');
    expect(formatDuration(250)).toBe('250ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(45000)).toBe('45s');
    expect(formatDuration(90000)).toBe('1m 30s');
  });

  it('formats token counts', () => {
    expect(formatTokens(null)).toBe('-');
    expect(formatTokens(500)).toBe('500');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(2_500_000)).toBe('2.5M');
  });

  it('formats USD costs', () => {
    expect(formatCost(null)).toBe('-');
    expect(formatCost(undefined)).toBe('-');
    expect(formatCost(Number.NaN)).toBe('-');
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.00021)).toBe('$0.0002');
    expect(formatCost(1.256)).toBe('$1.26');
    expect(formatCost(2500)).toBe('$2500');
  });

  it('formats bytes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });

  it('formats relative times', () => {
    expect(relativeTime(new Date().toISOString())).toBe('just now');
    expect(relativeTime(new Date(Date.now() - 5 * 60_000).toISOString())).toBe('5m ago');
    expect(relativeTime(new Date(Date.now() - 3 * 3600_000).toISOString())).toBe('3h ago');
    expect(relativeTime(new Date(Date.now() - 2 * 86_400_000).toISOString())).toBe('2d ago');
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000);
    expect(relativeTime(fortyDaysAgo.toISOString())).toBe(
      fortyDaysAgo.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    );
  });

  it('pluralizes', () => {
    expect(pluralize(1, 'message')).toBe('1 message');
    expect(pluralize(3, 'message')).toBe('3 messages');
    expect(pluralize(2, 'person', 'people')).toBe('2 people');
  });
});

describe('text helpers', () => {
  it('truncates with head and tail markers', () => {
    const long = 'a'.repeat(500);
    const cut = truncate(long, 100);
    expect(cut.length).toBeLessThan(200);
    expect(cut).toContain('…');
    expect(truncate('short', 100)).toBe('short');
  });

  it('truncates from the middle', () => {
    expect(truncateMiddle('short', 50)).toBe('short');
    const cut = truncateMiddle('abcdefghij'.repeat(10), 10);
    expect(cut).toContain('…');
    expect(cut.length).toBeLessThanOrEqual(11);
  });

  it('strips html to readable text', () => {
    const html =
      '<html><script>evil()</script><style>x{}</style><h1>Title</h1><p>Hello &amp; bye</p><br><div>next</div></html>';
    const text = stripHtml(html);
    expect(text).toContain('Title');
    expect(text).toContain('Hello & bye');
    expect(text).toContain('next');
    expect(text).not.toContain('evil()');
    expect(text).not.toContain('<');
  });

  it('escapes regex characters', () => {
    expect(escapeRegExp('a.b*c(d)[e]\\f')).toBe('a\\.b\\*c\\(d\\)\\[e\\]\\\\f');
  });
});

describe('errorMessage', () => {
  it('reads the message from Error instances', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(new TypeError('bad type'))).toBe('bad type');
  });

  it('stringifies non-Error throwables', () => {
    expect(errorMessage('plain failure')).toBe('plain failure');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(undefined)).toBe('undefined');
  });
});

describe('languageForPath', () => {
  it('maps extensions to language names', () => {
    expect(languageForPath('src/app.tsx')).toBe('typescript');
    expect(languageForPath('README.md')).toBe('markdown');
    expect(languageForPath('package.json')).toBe('json');
    expect(languageForPath('run.sh')).toBe('bash');
    expect(languageForPath('Makefile')).toBe('text');
    expect(languageForPath('archive.tar.gz')).toBe('text');
  });
});
