/**
 * Option filtering for long Select lists. The shared menu caps its height
 * (see components/ui/select.tsx), so a long catalog such as the 30 provider
 * presets hides most rows behind scrolling alone. Lists past the threshold
 * get a filter box; short lists (permission modes) keep the plain menu.
 */
export const SELECT_FILTER_THRESHOLD = 12;

export interface FilterableSelectOption {
  value: string;
  label: string;
}

export function shouldShowSelectFilter(optionCount: number): boolean {
  return optionCount > SELECT_FILTER_THRESHOLD;
}

export function filterSelectOptions<T extends FilterableSelectOption>(
  options: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter(
    (option) =>
      option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle),
  );
}
