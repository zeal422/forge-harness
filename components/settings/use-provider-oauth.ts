'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';

type OAuthStartResponse =
  | { kind: 'redirect'; authorizeUrl: string; state: string }
  | { kind: 'loopback'; authorizeUrl: string; state: string; callbackOrigin: string }
  | {
      kind: 'device';
      state: string;
      userCode: string;
      verificationUri: string;
      intervalMs: number;
      expiresInMs: number;
    };

interface DeviceFlowBanner {
  providerId: string;
  userCode: string;
  verificationUri: string;
}

interface OAuthCallbacks {
  setBusyFor: (providerId: string, value: boolean) => void;
  onConnected: (providerId: string) => void;
  onError: (message: string) => void;
  onNote: (message: string) => void;
}

/**
 * OAuth login state for the Providers tab: popup redirect/loopback flows
 * and GitHub device polling. Cleanup-on-unmount mirrors the old modal
 * behavior so closing Settings never leaves a listener or poll behind.
 */
export function useProviderOAuth(callbacks: OAuthCallbacks) {
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const [deviceFlow, setDeviceFlow] = useState<DeviceFlowBanner | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const callbacksRef = useRef(callbacks);
  useEffect(() => {
    callbacksRef.current = callbacks;
  });

  const updatePending = useCallback((id: string | null) => {
    pendingRef.current = id;
    setOauthPending(id);
  }, []);

  useEffect(() => {
    generationRef.current += 1;
    return () => {
      generationRef.current += 1;
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const isPending = useCallback(() => pendingRef.current !== null, []);

  const connectOAuth = useCallback(
    async (id: string) => {
      if (pendingRef.current) return;
      const { setBusyFor, onConnected, onError, onNote } = callbacksRef.current;
      setBusyFor(id, true);
      updatePending(id);
      const generation = generationRef.current;
      const stale = () => generationRef.current !== generation;

      const finishConnected = () => {
        cleanupRef.current = null;
        updatePending(null);
        setDeviceFlow(null);
        onNote('Connected.');
        onConnected(id);
        setBusyFor(id, false);
      };

      try {
        const start = await apiFetch<OAuthStartResponse>(`/api/providers/${id}/oauth/start`, {
          method: 'POST',
        });
        if (stale()) {
          updatePending(null);
          setBusyFor(id, false);
          return;
        }

        if (start.kind === 'device') {
          setDeviceFlow({
            providerId: id,
            userCode: start.userCode,
            verificationUri: start.verificationUri,
          });
          let timer: ReturnType<typeof setTimeout> | null = null;
          let stopped = false;
          const schedule = (delayMs: number) => {
            if (stopped) return;
            timer = setTimeout(() => {
              void (async () => {
                if (stopped || stale()) return;
                try {
                  const result = await apiFetch<{
                    status: 'pending' | 'slow_down' | 'connected';
                    intervalMs?: number;
                  }>(`/api/providers/${id}/oauth/poll`, {
                    method: 'POST',
                    body: JSON.stringify({ state: start.state }),
                  });
                  if (stopped || stale()) return;
                  if (result.status === 'connected') {
                    finishConnected();
                    return;
                  }
                  schedule(result.intervalMs ?? start.intervalMs);
                } catch (caught) {
                  if (stopped || stale()) return;
                  onError(caught instanceof Error ? caught.message : 'GitHub device login failed.');
                  cleanupRef.current = null;
                  updatePending(null);
                  setDeviceFlow(null);
                  setBusyFor(id, false);
                }
              })();
            }, delayMs);
          };
          cleanupRef.current = () => {
            stopped = true;
            if (timer) clearTimeout(timer);
            cleanupRef.current = null;
            updatePending(null);
            setDeviceFlow(null);
          };
          schedule(start.intervalMs);
          return;
        }

        const popup = window.open(start.authorizeUrl, 'forge-oauth', 'width=640,height=720');
        if (!popup) {
          onError(
            'The OAuth popup was blocked by the browser. Allow popups for this site, then try again.',
          );
          updatePending(null);
          setBusyFor(id, false);
          return;
        }
        const acceptedOrigins = new Set([window.location.origin]);
        if (start.kind === 'loopback') acceptedOrigins.add(start.callbackOrigin);
        const finish = () => {
          cleanupRef.current = null;
          window.removeEventListener('message', handler);
          clearInterval(popupTimer);
          try {
            popup.close();
          } catch {}
          updatePending(null);
        };
        const handler = (event: MessageEvent) => {
          if (!acceptedOrigins.has(event.origin)) return;
          if (event.source !== popup) return;
          const data = event.data as { source?: string; ok?: boolean; message?: string } | null;
          if (!data || data.source !== 'forge-oauth') return;
          finish();
          if (data.ok) {
            onNote(data.message ?? 'Connected.');
            onConnected(id);
            setBusyFor(id, false);
          } else {
            onNote(data.message ?? 'OAuth failed.');
            setBusyFor(id, false);
          }
        };
        window.addEventListener('message', handler);
        const popupTimer = setInterval(() => {
          if (!popup || popup.closed) {
            finish();
            setBusyFor(id, false);
          }
        }, 1000);
        cleanupRef.current = finish;
      } catch (caught) {
        onError(caught instanceof Error ? caught.message : 'Failed to start the OAuth flow.');
        setBusyFor(id, false);
        updatePending(null);
      }
    },
    [updatePending],
  );

  return { oauthPending, deviceFlow, connectOAuth, isPending };
}
