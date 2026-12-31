'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSettingsSearchIndex,
  searchSettingsEntries,
  type SettingsSearchEntry,
  type SettingsSectionId as SearchSectionId,
} from '@/lib/client/settings-search';
import {
  Boxes,
  Cpu,
  FolderGit2,
  Info,
  Search,
  Settings2,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { AppConfig } from '@/lib/client/types';
import type { ProjectRecord } from '@/lib/types';
import { cx } from '@/lib/utils';
import { hasOpenAlertDialog } from '@/lib/client/modal-layer';
import { Button } from '../ui';
import { SettingsGeneral, SettingsModels, SettingsRuntime } from './settings-defaults';
import { SettingsProjects } from './settings-projects';
import { SettingsProviders } from './settings-providers';

export const SETTINGS_SECTIONS = [
  {
    id: 'providers',
    label: 'Providers',
    group: 'AI',
    icon: Boxes,
    keywords: 'api key byok oauth connect credentials sign in models catalog',
  },
  {
    id: 'models',
    label: 'Models',
    group: 'AI',
    icon: Cpu,
    keywords: 'default provider default model new sessions llm',
  },
  {
    id: 'general',
    label: 'General',
    group: 'Workspace',
    icon: SlidersHorizontal,
    keywords: 'permission mode auto default plan approvals new sessions defaults',
  },
  {
    id: 'projects',
    label: 'Projects',
    group: 'Workspace',
    icon: FolderGit2,
    keywords: 'folders directories workspace register folder path pin archive',
  },
  {
    id: 'runtime',
    label: 'Runtime',
    group: 'System',
    icon: Info,
    keywords: 'about version diagnostics health database schema thinking gate',
  },
] as const;

export type SettingsSectionId = SearchSectionId;

export function isSettingsSection(value: string | null): value is SettingsSectionId {
  return SETTINGS_SECTIONS.some((section) => section.id === value);
}

const GROUP_ORDER = ['AI', 'Workspace', 'System'] as const;

/**
 * Route-backed-feeling Settings window: an overlay over the mounted chat so
 * session and draft state survive opening it. The section rides the
 * ?settings= query param, Escape closes the topmost layer and returns focus
 * to the trigger, and Tab is contained like the old modal.
 */
export function SettingsWindow({
  section,
  config,
  projects,
  triggerRef,
  onSelectSection,
  onClose,
  onConfigChanged,
  onProjectsChanged,
  projectRemoval,
}: {
  section: SettingsSectionId;
  config: AppConfig;
  projects: ProjectRecord[];
  triggerRef: React.RefObject<HTMLElement | null>;
  onSelectSection: (section: SettingsSectionId) => void;
  onClose: () => void;
  onConfigChanged: () => void;
  onProjectsChanged: () => void;
  projectRemoval: {
    removeProject: (project: ProjectRecord, mode: 'unregister' | 'purge') => Promise<string[]>;
    removingIds: readonly string[];
  };
}) {
  const [query, setQuery] = useState('');
  const [activeResult, setActiveResult] = useState(0);
  const [providerFocus, setProviderFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [highlight, setHighlight] = useState<{
    targetId?: string;
    targetSelector?: string;
    nonce: number;
  } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const queryRef = useRef('');
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
    queryRef.current = query;
  }, [onClose, query]);

  useEffect(() => {
    const panel = panelRef.current;
    const trigger = triggerRef.current;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (hasOpenAlertDialog()) return;
      if (event.key === 'Escape') {
        // Escape with a live search query clears the search first; only a
        // second Escape (query empty) closes the window.
        if (queryRef.current.trim() && document.activeElement === searchInputRef.current) {
          setQuery('');
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && panel) {
        const focusables = panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (
          event.shiftKey &&
          (document.activeElement === first || document.activeElement === panel)
        ) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    // Capture phase: Settings is the topmost layer, so its Escape wins over
    // drawer and shell handlers registered on bubble instead of leaking.
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (trigger?.isConnected) trigger.focus();
      else previouslyFocused?.focus();
    };
  }, [triggerRef]);

  const needle = query.trim().toLowerCase();
  const visibleSections = SETTINGS_SECTIONS.filter(
    (item) =>
      !needle ||
      item.label.toLowerCase().includes(needle) ||
      item.keywords.includes(needle) ||
      item.group.toLowerCase().includes(needle),
  );
  const active = SETTINGS_SECTIONS.find((item) => item.id === section) ?? SETTINGS_SECTIONS[0];
  const activeProjectCount = projects.filter((project) => !project.archived).length;

  const searchIndex = useMemo(
    () => buildSettingsSearchIndex(config.providers, projects),
    [config.providers, projects],
  );
  const results = searchSettingsEntries(searchIndex, query);

  // After navigating, poll for the target (sections load async) and scroll
  // it into view with a temporary highlight ring.
  useEffect(() => {
    if (!highlight) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      const el =
        (highlight.targetId ? document.getElementById(highlight.targetId) : null) ??
        (highlight.targetSelector
          ? panelRef.current?.querySelector(highlight.targetSelector)
          : null);
      if (el) {
        window.clearInterval(timer);
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('ring-2', 'ring-lime/80');
        window.setTimeout(() => el.classList.remove('ring-2', 'ring-lime/80'), 2500);
      } else if (tries > 40) {
        window.clearInterval(timer);
      }
    }, 120);
    return () => window.clearInterval(timer);
  }, [highlight]);

  const selectResult = (item: SettingsSearchEntry) => {
    onSelectSection(item.section);
    if (item.providerId) setProviderFocus({ id: item.providerId, nonce: Date.now() });
    setHighlight({
      targetId: item.targetId,
      targetSelector: item.targetSelector,
      nonce: Date.now(),
    });
    setQuery('');
    setActiveResult(0);
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-4">
      <button
        type="button"
        aria-label="Close settings"
        className="absolute inset-0 bg-black/70"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Settings, ${active.label} section`}
        className="border-line-strong bg-surface relative flex h-[92dvh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border shadow-2xl outline-none"
      >
        <div className="border-line flex items-center gap-2 border-b px-4 py-3">
          <Settings2 className="text-lime h-4 w-4" />
          <p className="text-fg min-w-0 flex-1 truncate text-sm">
            <span className="text-muted">Settings</span>
            <span className="text-muted-2 mx-1.5">›</span>
            <span className="font-semibold">{active.label}</span>
          </p>
          <Button size="icon" variant="ghost" onClick={onClose} title="Close" aria-label="Close">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <nav
            aria-label="Settings sections"
            className="border-line shrink-0 border-b md:w-56 md:border-r md:border-b-0"
          >
            <div className="p-3 pb-2 md:p-4 md:pb-2">
              <label className="border-line focus-within:border-lime/60 focus-within:ring-lime/40 flex h-8 items-center gap-2 rounded-lg border bg-[#0b0f14] px-2.5 focus-within:ring-2">
                <Search className="text-muted-2 h-3.5 w-3.5" />
                <input
                  ref={searchInputRef}
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveResult(0);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' && results.length > 0) {
                      event.preventDefault();
                      setActiveResult((previous) => Math.min(previous + 1, results.length - 1));
                    } else if (event.key === 'ArrowUp' && results.length > 0) {
                      event.preventDefault();
                      setActiveResult((previous) => Math.max(previous - 1, 0));
                    } else if (event.key === 'Enter' && results.length > 0) {
                      event.preventDefault();
                      selectResult(results[Math.min(activeResult, results.length - 1)]!);
                    }
                  }}
                  placeholder="Search settings"
                  aria-label="Search settings"
                  aria-controls="settings-search-results"
                  aria-activedescendant={
                    needle && results.length > 0
                      ? `settings-result-${results[Math.min(activeResult, results.length - 1)]!.key}`
                      : undefined
                  }
                  className="text-fg placeholder:text-muted-2 w-full bg-transparent text-xs focus:outline-none"
                />
              </label>
            </div>
            {needle ? (
              <div className="p-3 pt-2 md:max-h-[70vh] md:overflow-y-auto md:p-4 md:pt-3">
                {results.length === 0 ? (
                  <p className="text-muted-2 px-2 py-3 text-[11px]">
                    No settings match &quot;{query.trim()}&quot;.
                  </p>
                ) : (
                  <ul
                    id="settings-search-results"
                    role="listbox"
                    aria-label="Settings search results"
                    className="space-y-1.5"
                  >
                    {results.map((item, index) => {
                      const sectionLabel =
                        SETTINGS_SECTIONS.find((entry) => entry.id === item.section)?.label ??
                        item.section;
                      return (
                        <li key={item.key}>
                          <button
                            type="button"
                            id={`settings-result-${item.key}`}
                            role="option"
                            aria-selected={index === Math.min(activeResult, results.length - 1)}
                            onMouseEnter={() => setActiveResult(index)}
                            onClick={() => selectResult(item)}
                            className={cx(
                              'w-full rounded-lg px-3 py-2 text-left transition-colors',
                              index === Math.min(activeResult, results.length - 1)
                                ? 'bg-lime/[0.07] ring-lime/25 ring-1'
                                : 'hover:bg-surface-3',
                            )}
                          >
                            <span className="text-fg block truncate text-xs">{item.label}</span>
                            <span className="text-muted-2 block truncate font-mono text-[9px]">
                              {sectionLabel}
                              {item.hint ? ` · ${item.hint}` : ''}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : (
              <div className="flex gap-1 overflow-x-auto p-3 pt-2 md:max-h-[70vh] md:w-full md:flex-col md:gap-4 md:overflow-x-visible md:overflow-y-auto md:p-4 md:pt-3">
                {GROUP_ORDER.map((group) => {
                  const groupSections = visibleSections.filter((item) => item.group === group);
                  if (groupSections.length === 0) return null;
                  return (
                    <div key={group} className="shrink-0 md:w-full md:shrink">
                      <p className="text-muted-2 px-3 pt-1 pb-2 font-mono text-[9px] tracking-widest uppercase">
                        {group}
                      </p>
                      <ul className="flex gap-1 md:block md:w-full md:space-y-1.5">
                        {groupSections.map((item) => {
                          const Icon = item.icon;
                          const isActive = item.id === section;
                          return (
                            <li key={item.id} className="md:w-full">
                              <button
                                type="button"
                                aria-current={isActive ? 'page' : undefined}
                                onClick={() => onSelectSection(item.id)}
                                className={cx(
                                  'flex items-center justify-start gap-2.5 rounded-lg px-3 py-2 text-xs whitespace-nowrap transition-colors md:w-full',
                                  isActive
                                    ? 'bg-lime/[0.07] text-lime ring-lime/25 ring-1'
                                    : 'text-muted hover:bg-surface-3 hover:text-fg',
                                )}
                              >
                                <Icon className="h-3.5 w-3.5" /> {item.label}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}
                {visibleSections.length === 0 ? (
                  <p className="text-muted-2 px-2 py-3 text-[11px]">No settings match.</p>
                ) : null}
              </div>
            )}
          </nav>

          <div className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto p-4">
            {section === 'providers' ? (
              <SettingsProviders
                onChanged={onConfigChanged}
                focusedProviderId={providerFocus?.id ?? null}
                focusedNonce={providerFocus?.nonce ?? null}
              />
            ) : section === 'models' ? (
              <SettingsModels config={config} onChanged={onConfigChanged} />
            ) : section === 'general' ? (
              <SettingsGeneral
                config={config}
                onChanged={onConfigChanged}
                onOpenModels={() => onSelectSection('models')}
              />
            ) : section === 'projects' ? (
              <SettingsProjects
                projectsEnabled={config.projectsEnabled !== false}
                onChanged={onProjectsChanged}
                projectRemoval={projectRemoval}
              />
            ) : (
              <SettingsRuntime config={config} projectCount={activeProjectCount} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
