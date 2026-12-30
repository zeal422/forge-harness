import { describe, expect, it } from 'vitest';
import {
  filterSelectOptions,
  SELECT_FILTER_THRESHOLD,
  shouldShowSelectFilter,
} from '@/lib/client/select-filter';

const providers = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'nvidia', label: 'NVIDIA NIM' },
  { value: 'github-copilot', label: 'GitHub Copilot' },
];

describe('shouldShowSelectFilter threshold', () => {
  it('pins the threshold at 12 options', () => {
    expect(SELECT_FILTER_THRESHOLD).toBe(12);
  });

  it('keeps short lists plain, including permission modes', () => {
    expect(shouldShowSelectFilter(0)).toBe(false);
    expect(shouldShowSelectFilter(3)).toBe(false);
    expect(shouldShowSelectFilter(12)).toBe(false);
  });

  it('shows the filter past the threshold, including the 30-provider catalog', () => {
    expect(shouldShowSelectFilter(13)).toBe(true);
    expect(shouldShowSelectFilter(30)).toBe(true);
  });
});

describe('filterSelectOptions', () => {
  it('returns every option for an empty or blank query', () => {
    expect(filterSelectOptions(providers, '')).toEqual(providers);
    expect(filterSelectOptions(providers, '   ')).toEqual(providers);
  });

  it('matches labels case-insensitively', () => {
    expect(filterSelectOptions(providers, 'nim')).toEqual([
      { value: 'nvidia', label: 'NVIDIA NIM' },
    ]);
    expect(filterSelectOptions(providers, 'COPILOT')).toEqual([
      { value: 'github-copilot', label: 'GitHub Copilot' },
    ]);
  });

  it('matches provider ids that differ from the label', () => {
    expect(filterSelectOptions(providers, 'github')).toEqual([
      { value: 'github-copilot', label: 'GitHub Copilot' },
    ]);
    expect(filterSelectOptions(providers, 'openai')).toEqual([
      { value: 'openai', label: 'OpenAI' },
    ]);
  });

  it('matches the id when the label spacing differs', () => {
    const spaced = [
      { value: 'lmstudio', label: 'LM Studio' },
      { value: 'openai', label: 'OpenAI' },
    ];
    expect(filterSelectOptions(spaced, 'lmstudio')).toEqual([
      { value: 'lmstudio', label: 'LM Studio' },
    ]);
    expect(filterSelectOptions(spaced, 'lm studio')).toEqual([
      { value: 'lmstudio', label: 'LM Studio' },
    ]);
  });

  it('trims surrounding whitespace in the query', () => {
    expect(filterSelectOptions(providers, '  nvidia  ')).toEqual([
      { value: 'nvidia', label: 'NVIDIA NIM' },
    ]);
  });

  it('returns no options when nothing matches', () => {
    expect(filterSelectOptions(providers, 'zzzz')).toEqual([]);
  });

  it('does not mutate the source list', () => {
    const source = [...providers];
    filterSelectOptions(source, 'nim');
    expect(source).toEqual(providers);
  });
});
