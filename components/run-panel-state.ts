'use client';

import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { PermissionMode, SessionDetail } from '@/lib/types';

/**
 * Editor state for the run panel settings form: field values, per-field
 * baselines for change detection, and the save/reload flows. Extracted
 * from the component so the panel file stays within its size budget.
 */
export function useRunPanelEditor(session: SessionDetail, onChanged: () => Promise<void>) {
  const [title, setTitle] = useState(session.title);
  const [model, setModel] = useState(session.model);
  const [providerId, setProviderId] = useState(session.providerId);
  const [mode, setMode] = useState<PermissionMode>(session.permissionMode);
  const [systemPrompt, setSystemPrompt] = useState(session.systemPrompt ?? '');
  // Baselines for change detection, one per field: seeded at mount from
  // the session props (the fetched prompt may be budget-truncated) and
  // advanced to the sent values after each successful PATCH, so unchanged
  // fields are never resent even when a follow-up refresh fails.
  const [initialTitle, setInitialTitle] = useState(() => session.title);
  const [initialModel, setInitialModel] = useState(() => session.model);
  const [initialProviderId, setInitialProviderId] = useState(() => session.providerId);
  const [initialMode, setInitialMode] = useState(() => session.permissionMode);
  const [initialSystemPrompt, setInitialSystemPrompt] = useState(() => session.systemPrompt);
  const [saving, setSaving] = useState(false);
  // Derived from the baselines, so reverting every field to its saved
  // value disables Save again instead of leaving it armed.
  const dirty =
    title !== initialTitle ||
    model !== initialModel ||
    providerId !== initialProviderId ||
    mode !== initialMode ||
    (systemPrompt || null) !== (initialSystemPrompt || null);
  // Latest editor snapshot, so a save resolving after further edits can
  // tell whether the editor moved past what was sent.
  const editorRef = useRef({ title, model, providerId, mode, systemPrompt });
  useEffect(() => {
    editorRef.current = { title, model, providerId, mode, systemPrompt };
  });
  // Form state is mount-seeded, so a clean form resyncs fields that changed
  // in the session prop underneath it. Dirty edits always win over the prop.
  const prevSessionRef = useRef(session);
  useEffect(() => {
    const prev = prevSessionRef.current;
    if (session.id === prev.id && !dirty) {
      if (session.title !== prev.title) {
        setTitle(session.title);
        setInitialTitle(session.title);
      }
      if (session.model !== prev.model) {
        setModel(session.model);
        setInitialModel(session.model);
      }
      if (session.providerId !== prev.providerId) {
        setProviderId(session.providerId);
        setInitialProviderId(session.providerId);
      }
      if (session.permissionMode !== prev.permissionMode) {
        setMode(session.permissionMode);
        setInitialMode(session.permissionMode);
      }
      if (session.systemPrompt !== prev.systemPrompt) {
        setSystemPrompt(session.systemPrompt ?? '');
        setInitialSystemPrompt(session.systemPrompt);
      }
    }
    prevSessionRef.current = session;
  });
  const [saveError, setSaveError] = useState<string | null>(null);

  const save = async () => {
    const snapshot = editorRef.current;
    setSaving(true);
    setSaveError(null);
    try {
      // Submit only edited fields: the fetched detail may carry a
      // budget-truncated systemPrompt, and sending it back unchanged
      // would overwrite the complete prompt in the store.
      const nextSystemPrompt = systemPrompt || null;
      const patch: {
        title?: string;
        model?: string;
        providerId?: string;
        permissionMode?: PermissionMode;
        systemPrompt?: string | null;
      } = {};
      if (title !== initialTitle) patch.title = title;
      if (model !== initialModel) patch.model = model;
      if (providerId !== initialProviderId) patch.providerId = providerId;
      if (mode !== initialMode) patch.permissionMode = mode;
      if (nextSystemPrompt !== (initialSystemPrompt || null)) {
        patch.systemPrompt = nextSystemPrompt;
      }
      await apiFetch(`/api/sessions/${session.id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setInitialTitle(snapshot.title);
      setInitialModel(snapshot.model);
      setInitialProviderId(snapshot.providerId);
      setInitialMode(snapshot.mode);
      setInitialSystemPrompt(nextSystemPrompt);
      await onChanged();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Failed to save the settings.');
    } finally {
      setSaving(false);
    }
  };

  const reload = async () => {
    if (dirty && !window.confirm('Discard unsaved settings and reload from the server?')) return;
    setSaveError(null);
    const snapshot = { ...editorRef.current };
    try {
      // Fetch directly so the form resyncs from the server even when the
      // parent refresh refuses during a run; onChanged then refreshes the
      // parent state when settings changes are allowed again. A response
      // that lands after further edits is ignored, like an outdated save.
      const detail = await apiFetch<{ session: SessionDetail }>(`/api/sessions/${session.id}`);
      const fresh = detail.session;
      const latest = editorRef.current;
      const unchanged =
        latest.title === snapshot.title &&
        latest.model === snapshot.model &&
        latest.providerId === snapshot.providerId &&
        latest.mode === snapshot.mode &&
        latest.systemPrompt === snapshot.systemPrompt;
      if (unchanged) {
        setTitle(fresh.title);
        setInitialTitle(fresh.title);
        setModel(fresh.model);
        setInitialModel(fresh.model);
        setProviderId(fresh.providerId);
        setInitialProviderId(fresh.providerId);
        setMode(fresh.permissionMode);
        setInitialMode(fresh.permissionMode);
        setSystemPrompt(fresh.systemPrompt ?? '');
        setInitialSystemPrompt(fresh.systemPrompt);
        if (fresh.status !== 'running') {
          prevSessionRef.current = fresh;
        }
      }
      if (fresh.status !== 'running') {
        await onChanged();
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Failed to reload the session.');
    }
  };

  return {
    title,
    setTitle,
    model,
    setModel,
    providerId,
    setProviderId,
    mode,
    setMode,
    systemPrompt,
    setSystemPrompt,
    dirty,
    saving,
    saveError,
    save,
    reload,
  };
}
