'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { PermissionMode, SessionDetail } from '@/lib/types';

/**
 * Editor state for the run panel settings form: field values, per-field
 * baselines for change detection, and the save/reload flows. Extracted
 * from the component so the panel file stays within its size budget.
 */
export function useRunPanelEditor(
  session: SessionDetail | null,
  onChanged: () => Promise<void>,
  guarded = false,
) {
  const [title, setTitle] = useState(session?.title ?? '');
  const [model, setModel] = useState(session?.model ?? '');
  const [providerId, setProviderId] = useState(session?.providerId ?? '');
  const [mode, setMode] = useState<PermissionMode>(session?.permissionMode ?? 'default');
  const [systemPrompt, setSystemPrompt] = useState(session?.systemPrompt ?? '');
  // Baselines for change detection, one per field: seeded at mount from
  // the session props (the fetched prompt may be budget-truncated) and
  // advanced to the sent values after each successful PATCH, so unchanged
  // fields are never resent even when a follow-up refresh fails.
  const [initialTitle, setInitialTitle] = useState(() => session?.title ?? '');
  const [initialModel, setInitialModel] = useState(() => session?.model ?? '');
  const [initialProviderId, setInitialProviderId] = useState(() => session?.providerId ?? '');
  const [initialMode, setInitialMode] = useState(() => session?.permissionMode ?? 'default');
  const [initialSystemPrompt, setInitialSystemPrompt] = useState(
    () => session?.systemPrompt ?? null,
  );
  const [saving, setSaving] = useState(false);
  // Derived from the baselines, so reverting every field to its saved
  // value disables Save again instead of leaving it armed.
  // With no session on screen the retained fields belong to a deleted
  // session; they must not read as dirty edits awaiting a discard prompt.
  // The next session's seed below overwrites fields and baselines anyway.
  const dirty =
    session !== null &&
    (title !== initialTitle ||
      model !== initialModel ||
      providerId !== initialProviderId ||
      mode !== initialMode ||
      (systemPrompt || null) !== (initialSystemPrompt || null));
  // Latest editor snapshot, so a save resolving after further edits can
  // tell whether the editor moved past what was sent.
  const editorRef = useRef({ title, model, providerId, mode, systemPrompt });
  useEffect(() => {
    editorRef.current = { title, model, providerId, mode, systemPrompt };
  }, [title, model, providerId, mode, systemPrompt]);
  // The editor lives in AppShell (above every mount boundary), so this
  // effect resyncs it from the session prop: first load and session
  // switches seed every field, later external changes update a clean form,
  // and dirty edits always win over the prop.
  const [saveError, setSaveError] = useState<string | null>(null);
  const prevSessionRef = useRef<SessionDetail | null>(session);
  // Identity of the session the editor currently shows, so a save or
  // reload resolving after a switch can tell its result is stale.
  const sessionRef = useRef(session?.id ?? null);
  // Monotonic visit counter: an A -> B -> A round trip restores the same
  // session id, so id equality alone cannot reject a stale save from the
  // abandoned first visit.
  const sessionGenerationRef = useRef(0);
  useEffect(() => {
    sessionRef.current = session?.id ?? null;
    const prev = prevSessionRef.current;
    if (!session) {
      // Abandon the deleted session's visit: in-flight saves/reloads go
      // stale via the generation bump (dirty above already reads false).
      sessionGenerationRef.current += 1;
      prevSessionRef.current = null;
      return;
    }
    if (!prev || prev.id !== session.id) {
      sessionGenerationRef.current += 1;
      // A new session starts clean: the previous session's save error and
      // in-flight saving flag must not bleed into this form.
      setSaveError(null);
      setSaving(false);
      setTitle(session.title);
      setInitialTitle(session.title);
      setModel(session.model);
      setInitialModel(session.model);
      setProviderId(session.providerId);
      setInitialProviderId(session.providerId);
      setMode(session.permissionMode);
      setInitialMode(session.permissionMode);
      setSystemPrompt(session.systemPrompt ?? '');
      setInitialSystemPrompt(session.systemPrompt);
      prevSessionRef.current = session;
      return;
    }
    if (!dirty) {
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
  }, [session, dirty]);
  const currentSessionId = session?.id ?? null;

  const save = useCallback(async () => {
    if (guarded || !currentSessionId) return;
    const originId = currentSessionId;
    const originGeneration = sessionGenerationRef.current;
    const isStale = () =>
      sessionGenerationRef.current !== originGeneration || sessionRef.current !== originId;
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
      await apiFetch(`/api/sessions/${originId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      // The user switched sessions while the PATCH was in flight: applying
      // this snapshot (or the old session's refresh) would corrupt the
      // session now on screen.
      if (isStale()) return;
      setInitialTitle(snapshot.title);
      setInitialModel(snapshot.model);
      setInitialProviderId(snapshot.providerId);
      setInitialMode(snapshot.mode);
      setInitialSystemPrompt(nextSystemPrompt);
      await onChanged();
    } catch (error) {
      if (!isStale()) {
        setSaveError(error instanceof Error ? error.message : 'Failed to save the settings.');
      }
    } finally {
      if (!isStale()) setSaving(false);
    }
  }, [
    currentSessionId,
    guarded,
    initialModel,
    initialMode,
    initialProviderId,
    initialSystemPrompt,
    initialTitle,
    mode,
    model,
    onChanged,
    providerId,
    sessionRef,
    systemPrompt,
    title,
  ]);

  const reload = useCallback(async () => {
    if (guarded || !currentSessionId) return;
    if (dirty && !window.confirm('Discard unsaved settings and reload from the server?')) return;
    const originId = currentSessionId;
    const originGeneration = sessionGenerationRef.current;
    const isStale = () =>
      sessionGenerationRef.current !== originGeneration || sessionRef.current !== originId;
    setSaveError(null);
    const snapshot = { ...editorRef.current };
    try {
      // Fetch directly so the form resyncs from the server even when the
      // parent refresh refuses during a run; onChanged then refreshes the
      // parent state when settings changes are allowed again. A response
      // that lands after further edits is ignored, like an outdated save.
      const detail = await apiFetch<{ session: SessionDetail }>(`/api/sessions/${originId}`);
      if (isStale()) return;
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
      if (!isStale()) {
        setSaveError(error instanceof Error ? error.message : 'Failed to reload the session.');
      }
    }
  }, [currentSessionId, dirty, guarded, onChanged]);

  return useMemo(
    () => ({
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
    }),
    [dirty, mode, model, providerId, reload, save, saveError, saving, systemPrompt, title],
  );
}
