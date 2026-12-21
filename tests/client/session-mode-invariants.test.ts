import { describe, expect, it } from 'vitest';
import type { PermissionMode } from '@/lib/types';
import {
  changeMode,
  clampToAllowedModes,
  createModeState,
  getEntry,
  getModeVersion,
  onModePatchFailure,
  onModePatchSuccess,
  presentMode,
  recordRunStart,
  revertRunStart,
  seedFromSession,
  settleMode,
  snapshotModeVersions,
  type ModePatchEffect,
  type ModeState,
} from '@/components/app-shell/session-mode-state';
import {
  reconcileServerSession,
  reconcileServerSessions,
} from '@/components/app-shell/session-mode-reconcile';

// Deterministic seeded sequences: PATCHes resolve strictly one at a
// time (the current effect), matching sequential dispatch in the wrapper.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MODES: PermissionMode[] = ['default', 'plan', 'auto'];

function ts(seconds: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
}

interface EntrySnap {
  confirmedMode: PermissionMode | undefined;
  observedMode: PermissionMode | undefined;
  observedModeUpdatedAt: string | undefined;
  updatedAt: string | undefined;
}

/**
 * Models promoteObserved + presentedConfirmed for a settled queue: a
 * newer observation promotes (and wins) unless an overlay blocks it;
 * a stale observation is cleared and the confirmed mode stands; a
 * blocked fresh observation still presents through the fallback order.
 */
function expectedPresented(
  state: ModeState,
  snap: EntrySnap,
  fallback: PermissionMode,
  overlayBlocks: boolean,
): PermissionMode {
  const hasObserved = snap.observedMode !== undefined && snap.observedModeUpdatedAt !== undefined;
  const stale =
    hasObserved && snap.updatedAt !== undefined && snap.observedModeUpdatedAt! <= snap.updatedAt;
  const eligible = hasObserved && !overlayBlocks && !stale;
  const raw = eligible
    ? snap.observedMode!
    : stale
      ? (snap.confirmedMode ?? fallback)
      : (snap.confirmedMode ?? snap.observedMode ?? fallback);
  return presentMode(state, raw);
}

interface Snap {
  id: string;
  permissionMode: PermissionMode;
  updatedAt: string;
}

interface ChangeRec {
  count: number;
}

interface SettleRec {
  sid: string;
  resolved: boolean;
  queuedAtResolve: boolean;
  value: PermissionMode | undefined;
}

describe('mode state seeded invariant sequences', () => {
  it('holds queue, freshness, clamp, and monotonicity invariants across random op sequences', async () => {
    const rand = mulberry32(0x5eed);
    const pickMode = (): PermissionMode => MODES[Math.floor(rand() * MODES.length)]!;

    for (let seq = 0; seq < 40; seq += 1) {
      const state: ModeState = createModeState('default');
      const sids = ['s1', 's2'];
      const current = new Map<string, ModePatchEffect | undefined>();
      const changes: ChangeRec[] = [];
      const settles: SettleRec[] = [];
      const lastVersion = new Map<string, number>();
      const overlays = new Map<string, number>();
      const presentedBySid = new Map<string, Snap>();
      let clock = 0;

      const presentedCheck = (mode: PermissionMode | undefined, where: string) => {
        if (mode === undefined) return;
        const allowed = state.allowedModes;
        if (allowed && allowed.length > 0) {
          expect(allowed, where).toContain(mode);
        }
      };

      const checkInvariants = (where: string) => {
        for (const sid of sids) {
          const entry = state.entries.get(sid);
          if (!entry) continue;
          if (entry.pending) {
            expect(entry.inFlight, `${where}: pending without inFlight`).toBeDefined();
          }
          const prev = lastVersion.get(sid) ?? 0;
          expect(entry.version, `${where}: version regressed`).toBeGreaterThanOrEqual(prev);
          lastVersion.set(sid, entry.version);
        }
        for (const rec of settles) {
          if (rec.resolved) {
            expect(rec.queuedAtResolve, `${where}: settle resolved while queued`).toBe(false);
          }
        }
      };

      const resolveCurrent = (sid: string, forceSuccess: boolean) => {
        const effect = current.get(sid);
        if (!effect) return;
        const serverTs = rand() < 0.25 ? ts(Math.max(0, clock - 1)) : ts(++clock);
        if (forceSuccess || rand() < 0.6) {
          const serverMode = rand() < 0.8 ? effect.mode : pickMode();
          const transition = onModePatchSuccess(state, sid, effect.version, serverMode, serverTs);
          presentedCheck(transition.displayMode, 'patch success display');
          current.set(sid, transition.effect);
        } else {
          const transition = onModePatchFailure(state, sid, effect.version, 'boom', pickMode());
          presentedCheck(transition.displayMode, 'patch failure display');
          current.set(sid, transition.effect);
        }
      };

      for (let op = 0; op < 45; op += 1) {
        const sid = rand() < 0.7 ? 's1' : 's2';
        const roll = rand();
        if (roll < 0.12) {
          // seed
          const shown = seedFromSession(state, {
            id: sid,
            permissionMode: pickMode(),
            updatedAt: ts(++clock),
          });
          presentedCheck(shown, 'seed');
        } else if (roll < 0.34) {
          // changeMode
          const transition = changeMode(state, sid, pickMode());
          const rec: ChangeRec = { count: 0 };
          changes.push(rec);
          void transition.promise.then((result) => {
            rec.count += 1;
            presentedCheck(result.mode, 'changeMode result');
          });
          if (transition.effect) current.set(sid, transition.effect);
          presentedCheck(transition.optimisticMode, 'changeMode optimistic');
        } else if (roll < 0.52) {
          resolveCurrent(sid, false);
        } else if (roll < 0.66) {
          // reconcile detail, sometimes with a stale captured version
          const entry = getEntry(state, sid);
          const before = { ...entry };
          const staleTs = rand() < 0.4;
          const serverTs = staleTs ? ts(Math.max(0, clock - 2)) : ts(++clock);
          const server: Snap = { id: sid, permissionMode: pickMode(), updatedAt: serverTs };
          const captured = rand() < 0.3 ? Math.max(0, entry.version - 1) : entry.version;
          const result = reconcileServerSession(
            state,
            sid,
            server,
            captured,
            presentedBySid.get(sid) ?? null,
          );
          presentedBySid.set(sid, result.session);
          presentedCheck(result.presentedMode, 'reconcile detail');
          const after = getEntry(state, sid);
          if (before.updatedAt) {
            expect((after.updatedAt ?? '') >= before.updatedAt, 'detail updatedAt regressed').toBe(
              true,
            );
          }
          const olderThanBaseline =
            (before.updatedAt !== undefined && serverTs < before.updatedAt) ||
            (before.observedModeUpdatedAt !== undefined && serverTs < before.observedModeUpdatedAt);
          if (olderThanBaseline) {
            expect(after.confirmedMode, 'stale reconcile reseeded').toBe(before.confirmedMode);
            expect(after.updatedAt, 'stale reconcile moved baseline').toBe(before.updatedAt);
          }
          if (result.applied && before.updatedAt) {
            expect(serverTs >= before.updatedAt, 'applied seed older than baseline').toBe(true);
          }
        } else if (roll < 0.76) {
          // reconcile list over both sessions
          const serverList = sids.map((id) => ({
            id,
            permissionMode: pickMode(),
            updatedAt: rand() < 0.35 ? ts(Math.max(0, clock - 2)) : ts(++clock),
          }));
          const captured = rand() < 0.3 ? new Map<string, number>() : snapshotModeVersions(state);
          const currentList = [...presentedBySid.values()];
          const results = reconcileServerSessions(
            state,
            serverList,
            captured,
            currentList,
            rand() < 0.5 ? sid : null,
            presentedBySid.get(sid) ?? null,
            new Set(sids),
          );
          for (const row of results) {
            presentedCheck(row.permissionMode, 'reconcile list');
            presentedBySid.set(row.id, row);
          }
        } else if (roll < 0.84) {
          overlays.set(sid, recordRunStart(state, sid, pickMode()));
        } else if (roll < 0.9) {
          const entry = getEntry(state, sid);
          const before: EntrySnap = {
            confirmedMode: entry.confirmedMode,
            observedMode: entry.observedMode,
            observedModeUpdatedAt: entry.observedModeUpdatedAt,
            updatedAt: entry.updatedAt,
          };
          const version = overlays.get(sid);
          const wrongVersion = rand() < 0.25;
          const passedVersion = wrongVersion ? (version ?? 0) + 99 : (version ?? -1);
          const overlayAtCall = entry.overlay?.version;
          const queuedAtCall = entry.inFlight !== undefined || entry.pending !== undefined;
          const fallback = pickMode();
          const result = revertRunStart(state, sid, passedVersion, fallback);
          if (overlayAtCall !== passedVersion) {
            expect(result, 'revert version mismatch').toBeUndefined();
          } else if (queuedAtCall) {
            expect(result, 'revert while queued').toBeUndefined();
          } else {
            // Revert clears the overlay first, so promotion eligibility
            // depends only on observation freshness here.
            const expected = expectedPresented(state, before, fallback, false);
            expect(result, 'revert baseline order').toBe(expected);
          }
          presentedCheck(result, 'revert result');
        } else if (roll < 0.95) {
          const subset = MODES.filter(() => rand() < 0.7);
          clampToAllowedModes(state, subset.length ? subset : ['default']);
        } else {
          const transition = settleMode(state, sid, pickMode());
          const rec: SettleRec = { sid, resolved: false, queuedAtResolve: false, value: undefined };
          settles.push(rec);
          void transition.promise.then((mode) => {
            const entry = getEntry(state, sid);
            rec.resolved = true;
            rec.value = mode;
            rec.queuedAtResolve = entry.inFlight !== undefined || entry.pending !== undefined;
          });
          presentedCheck(transition.displayMode, 'settle display');
        }
        await Promise.resolve();
        checkInvariants(`seq=${seq} op=${op}`);
      }

      // Drain every queue, then verify terminal invariants.
      for (const sid of sids) {
        let guard = 0;
        while (current.get(sid) && guard < 10) {
          resolveCurrent(sid, true);
          guard += 1;
        }
      }
      await Promise.resolve();
      await Promise.resolve();
      checkInvariants(`seq=${seq} drained`);
      for (const rec of changes) {
        expect(rec.count, 'changeMode promise must settle exactly once').toBe(1);
      }
      for (const rec of settles) {
        expect(rec.resolved, 'settle waiter must resolve after drain').toBe(true);
      }
      for (const sid of sids) {
        const entry = getEntry(state, sid);
        expect(entry.inFlight).toBeUndefined();
        expect(entry.pending).toBeUndefined();
        const fallback = pickMode();
        const snap: EntrySnap = {
          confirmedMode: entry.confirmedMode,
          observedMode: entry.observedMode,
          observedModeUpdatedAt: entry.observedModeUpdatedAt,
          updatedAt: entry.updatedAt,
        };
        const expected = expectedPresented(state, snap, fallback, entry.overlay !== undefined);
        const first = await settleMode(state, sid, fallback).promise;
        const second = await settleMode(state, sid, fallback).promise;
        expect(first).toBe(expected);
        expect(second).toBe(expected);
      }
    }
  });

  it('version never decreases across a seeded action stream', () => {
    const state = createModeState();
    seedFromSession(state, { id: 's1', permissionMode: 'default', updatedAt: ts(1) });
    let prev = getModeVersion(state, 's1');
    const bump = () => {
      const now = getModeVersion(state, 's1');
      expect(now).toBeGreaterThanOrEqual(prev);
      prev = now;
    };
    const transition = changeMode(state, 's1', 'plan');
    bump();
    recordRunStart(state, 's1', 'auto');
    bump();
    onModePatchSuccess(state, 's1', transition.version, 'plan', ts(2));
    bump();
    void settleMode(state, 's1', 'default');
    bump();
  });
});
