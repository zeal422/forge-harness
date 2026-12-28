import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import type { DatabaseSync } from 'node:sqlite';
import {
  birthtimeCapability,
  hasGenuineBirthtime,
  identityMatchesStat,
  recoverStrandedClaims,
} from '@/lib/session-workspace';

let root: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-birth-cache-')));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('genuine birthtime probe cache', () => {
  it('keys verdicts by device, reuses same-device cache, and resolves fd paths by device', () => {
    const freshDir = fs.mkdtempSync(path.join(root, 'fresh-'));
    const dirA = fs.mkdtempSync(path.join(root, 'a-'));
    const dirB = fs.mkdtempSync(path.join(root, 'b-'));
    const dirA2 = fs.mkdtempSync(path.join(root, 'a2-'));
    // Ground truth on this filesystem, probed without any mocking.
    const expected = hasGenuineBirthtime(freshDir);

    let fdPath = '';
    let probeWrites = 0;
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-birth-probe-')) probeWrites += 1;
      return (originalOpen as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.openSync);
    let fstatDev = 987654321n;
    const originalFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: unknown, ...rest: unknown[]) => {
      const result = (originalFstat as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
      return {
        ...result,
        isDirectory: () => result.isDirectory(),
        dev: fstatDev,
      } as fs.BigIntStats;
    }) as typeof fs.fstatSync);
    const originalLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (originalLstat as (...args: unknown[]) => fs.Stats)(target, ...rest);
      if (String(target).includes('.forge-birth-probe-')) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          isFile: () => result.isFile(),
          isSymbolicLink: () => result.isSymbolicLink(),
          dev: fstatDev,
        } as unknown as fs.Stats;
      }
      return result;
    }) as typeof fs.lstatSync);
    const originalStat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const key = String(target);
      const fakeDev =
        key === dirA || key === dirA2
          ? 987654321n
          : key === dirB || (fdPath !== '' && key === fdPath)
            ? 987654322n
            : undefined;
      const result = (originalStat as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
      if (fakeDev !== undefined) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          dev: fakeDev,
        } as fs.BigIntStats;
      }
      return result;
    }) as typeof fs.statSync);
    try {
      expect(hasGenuineBirthtime(dirA)).toBe(expected);
      const afterA = probeWrites;
      expect(afterA).toBeGreaterThan(0);
      // A different device probes again instead of reusing A's verdict.
      fstatDev = 987654322n;
      expect(hasGenuineBirthtime(dirB)).toBe(expected);
      expect(probeWrites).toBeGreaterThan(afterA);
      const afterB = probeWrites;
      // Same device as A: cached verdict, no new probe file.
      expect(hasGenuineBirthtime(dirA2)).toBe(expected);
      expect(probeWrites).toBe(afterB);
      // An fd path pinning dirB resolves by device, not by fd number.
      const fd = fs.openSync(dirB, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      fdPath = `/proc/self/fd/${fd}`;
      try {
        expect(hasGenuineBirthtime(fdPath)).toBe(expected);
        expect(probeWrites).toBe(afterB);
      } finally {
        fs.closeSync(fd);
      }
      for (const dir of [dirA, dirB, dirA2]) {
        expect(fs.readdirSync(dir).filter((name) => name.includes('birth-probe'))).toEqual([]);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('fails closed for a missing folder', () => {
    expect(hasGenuineBirthtime(path.join(root, 'missing-folder'))).toBe(false);
    expect(birthtimeCapability(path.join(root, 'missing-folder'))).toBe('unknown');
  });
});

describe('birthtime probe failure', () => {
  function mockDirDevice(dir: string, dev: bigint): void {
    const original = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (original as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
      if (String(target) === dir) {
        return { ...result, isDirectory: () => result.isDirectory(), dev } as fs.BigIntStats;
      }
      return result;
    }) as typeof fs.statSync);
    // The probe file lives on the same simulated device, so its
    // descriptor stats report the fake device too.
    const originalFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: unknown, ...rest: unknown[]) => {
      const result = (originalFstat as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
      return { ...result, isDirectory: () => result.isDirectory(), dev } as fs.BigIntStats;
    }) as typeof fs.fstatSync);
    const originalLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (originalLstat as (...args: unknown[]) => fs.Stats)(target, ...rest);
      if (String(target).includes('.forge-birth-probe-')) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          isFile: () => result.isFile(),
          isSymbolicLink: () => result.isSymbolicLink(),
          dev,
        } as unknown as fs.Stats;
      }
      return result;
    }) as typeof fs.lstatSync);
  }

  function mockProbeFailure(counter: { attempts: number }): void {
    const original = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-birth-probe-')) {
        counter.attempts += 1;
        throw Object.assign(new Error('probe create blocked'), { code: 'EACCES' });
      }
      return (original as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.openSync);
  }

  it('does not cache a failed probe as a confirmed device verdict', () => {
    const freshDir = fs.mkdtempSync(path.join(root, 'fresh-'));
    const failDir = fs.mkdtempSync(path.join(root, 'fail-'));
    const siblingDir = fs.mkdtempSync(path.join(root, 'sibling-'));
    const baseline = birthtimeCapability(freshDir);
    expect(baseline).not.toBe('unknown');
    const counter = { attempts: 0 };
    mockDirDevice(failDir, 987654333n);
    mockProbeFailure(counter);
    try {
      expect(birthtimeCapability(failDir)).toBe('unknown');
      expect(hasGenuineBirthtime(failDir)).toBe(false);
      // Each call probes again: the failure was not cached as fallback.
      expect(birthtimeCapability(failDir)).toBe('unknown');
      expect(counter.attempts).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
    // Unmocked, the same folders confirm the baseline verdict.
    expect(birthtimeCapability(siblingDir)).toBe(baseline);
    expect(birthtimeCapability(failDir)).toBe(baseline);
  });

  it('rejects a recorded-birthtime identity when capability is unknown', () => {
    const dir = fs.mkdtempSync(path.join(root, 'identity-'));
    const stat = fs.statSync(dir, { bigint: true });
    const identity = {
      canonicalPath: dir,
      dev: stat.dev,
      ino: stat.ino,
      birthtimeNs: stat.birthtimeNs + 12345n,
    };
    expect(identityMatchesStat(identity, stat, 'unknown')).toBe(false);
    expect(identityMatchesStat(identity, stat, 'genuine')).toBe(false);
    expect(identityMatchesStat(identity, stat, 'fallback')).toBe(true);
    expect(identityMatchesStat({ ...identity, birthtimeNs: null }, stat, 'unknown')).toBe(true);
    expect(
      identityMatchesStat({ ...identity, birthtimeNs: stat.birthtimeNs }, stat, 'genuine'),
    ).toBe(true);
  });

  it('does not redirect probe metadata through a swapped symlink path', () => {
    const dir = fs.mkdtempSync(path.join(root, 'swap-'));
    fs.chmodSync(dir, 0o777);
    const victim = path.join(root, 'victim.txt');
    fs.writeFileSync(victim, 'victim');
    fs.chmodSync(victim, 0o644);
    const baselineDir = fs.mkdtempSync(path.join(root, 'swap-base-'));
    const baseline = birthtimeCapability(baselineDir);
    expect(baseline).not.toBe('unknown');
    mockDirDevice(dir, 987654335n);
    let probePath = '';
    let swapped = false;
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-birth-probe-')) probePath = String(target);
      return (originalOpen as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.openSync);
    const originalFchmod = fs.fchmodSync;
    vi.spyOn(fs, 'fchmodSync').mockImplementation(((fd: number, mode: number) => {
      if (!swapped && probePath) {
        swapped = true;
        fs.unlinkSync(probePath);
        fs.symlinkSync(victim, probePath);
      }
      return (originalFchmod as (...args: unknown[]) => unknown)(fd, mode);
    }) as typeof fs.fchmodSync);
    try {
      expect(birthtimeCapability(dir)).toBe(baseline);
      expect(swapped).toBe(true);
      expect(fs.statSync(victim).mode & 0o777).toBe(0o644);
      expect(fs.readFileSync(victim, 'utf8')).toBe('victim');
    } finally {
      vi.restoreAllMocks();
      fs.chmodSync(dir, 0o755);
    }
  });

  it('fails as unknown and leaves a pre-existing probe path untouched', () => {
    const dir = fs.mkdtempSync(path.join(root, 'preexist-'));
    mockDirDevice(dir, 987654336n);
    let plantedPath = '';
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-birth-probe-') && plantedPath === '') {
        plantedPath = String(target);
        fs.writeFileSync(plantedPath, 'planted');
      }
      return (originalOpen as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.openSync);
    try {
      expect(birthtimeCapability(dir)).toBe('unknown');
      expect(plantedPath).not.toBe('');
      expect(fs.readFileSync(plantedPath, 'utf8')).toBe('planted');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns unknown without caching when the probe device differs from the cache key', () => {
    const dir1 = fs.mkdtempSync(path.join(root, 'dev1-'));
    const dir2 = fs.mkdtempSync(path.join(root, 'dev2-'));
    const fakeDev = 987654340n;
    const originalStat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (originalStat as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
      if (String(target) === dir1 || String(target) === dir2) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          dev: fakeDev,
        } as fs.BigIntStats;
      }
      return result;
    }) as typeof fs.statSync);
    try {
      // Real probe (real device) under a fake cache key: mismatch means
      // unknown, and nothing is cached under the fake key.
      expect(birthtimeCapability(dir1)).toBe('unknown');
    } finally {
      vi.restoreAllMocks();
    }
    // Same fake key for dir2, now with probe creation failing: it must
    // probe (and report unknown), not reuse a verdict cached for dir1.
    const counter = { attempts: 0 };
    const originalStat2 = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (originalStat2 as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
      if (String(target) === dir1 || String(target) === dir2) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          dev: fakeDev,
        } as fs.BigIntStats;
      }
      return result;
    }) as typeof fs.statSync);
    mockProbeFailure(counter);
    try {
      expect(birthtimeCapability(dir2)).toBe('unknown');
      expect(counter.attempts).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports unknown when the metadata clock never advances', () => {
    const dir = fs.mkdtempSync(path.join(root, 'stall-'));
    const original = fs.fstatSync;
    mockDirDevice(dir, 987654342n);
    try {
      let frozen: fs.BigIntStats | null = null;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, ...rest: unknown[]) => {
        if (frozen === null) {
          const captured = (original as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
          frozen = {
            ...captured,
            isDirectory: () => captured.isDirectory(),
            dev: 987654342n,
          } as fs.BigIntStats;
        }
        return frozen;
      }) as typeof fs.fstatSync);
      expect(birthtimeCapability(dir)).toBe('unknown');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports fallback when birth time stays steady at zero', () => {
    const dir = fs.mkdtempSync(path.join(root, 'zero-'));
    const original = fs.fstatSync;
    mockDirDevice(dir, 987654343n);
    try {
      let tick = 0;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, ...rest: unknown[]) => {
        const result = (original as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
        tick += 1;
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          dev: 987654343n,
          ctimeNs: BigInt(tick) * 1000n,
          birthtimeNs: 0n,
        } as fs.BigIntStats;
      }) as typeof fs.fstatSync);
      expect(birthtimeCapability(dir)).toBe('fallback');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports unknown when birth time changes without tracking ctime', () => {
    const dir = fs.mkdtempSync(path.join(root, 'drift-'));
    const original = fs.fstatSync;
    mockDirDevice(dir, 987654344n);
    try {
      let tick = 0;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, ...rest: unknown[]) => {
        const result = (original as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
        tick += 1;
        const ctimeNs = BigInt(tick) * 1000n;
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          dev: 987654344n,
          ctimeNs,
          birthtimeNs: ctimeNs + 999n,
        } as fs.BigIntStats;
      }) as typeof fs.fstatSync);
      expect(birthtimeCapability(dir)).toBe('unknown');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not leave a probe file when identity capture throws after creation', () => {
    const dir = fs.mkdtempSync(path.join(root, 'leftover-'));
    mockDirDevice(dir, 987654341n);
    try {
      vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
        throw new Error('fstat boom');
      });
      expect(birthtimeCapability(dir)).toBe('unknown');
      expect(fs.readdirSync(dir).filter((name) => name.includes('birth-probe'))).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('fails closed on a claimed folder when the probe is unknown', () => {
    const parent = fs.mkdtempSync(path.join(root, 'parent-'));
    const claimed = path.join(parent, '.forge-delete-abc', 'ws');
    fs.mkdirSync(claimed, { recursive: true });
    fs.writeFileSync(path.join(claimed, 'marker.txt'), 'x');
    const cstat = fs.lstatSync(claimed, { bigint: true });
    const identity = {
      canonicalPath: '/recorded/ws',
      dev: cstat.dev,
      ino: cstat.ino,
      birthtimeNs: cstat.birthtimeNs + 12345n,
    };
    const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      mockDirDevice(`/proc/self/fd/${fd}`, 987654334n);
      mockProbeFailure({ attempts: 0 });
      try {
        expect(recoverStrandedClaims(fd, identity)).toBe('mismatch');
        expect(fs.existsSync(path.join(claimed, 'marker.txt'))).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    } finally {
      fs.closeSync(fd);
    }
  });
});

describe('stored zero birthtime transition', () => {
  it('matches a normalized null expectation against stored zero', () => {
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ workspacePath: '/tmp/forge-zero-ws' });
      store.recordScratchWorkspaceIdentity(session.id, {
        canonicalPath: '/tmp/forge-zero-ws',
        dev: 11n,
        ino: 22n,
      });
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE sessions SET scratch_workspace_birth_ns = ? WHERE id = ?').run(
        '0',
        session.id,
      );
      const normalized = store.getScratchWorkspaceIdentity(session.id);
      expect(normalized).toMatchObject({ dev: 11n, ino: 22n, birthtimeNs: null });
      expect(
        store.transitionScratchWorkspaceIdentity(
          session.id,
          { canonicalPath: '/tmp/forge-zero-ws', dev: 99n, ino: 22n, birthtimeNs: null },
          { canonicalPath: '/tmp/forge-zero-ws', dev: 33n, ino: 44n },
        ),
      ).toBe(false);
      expect(
        store.transitionScratchWorkspaceIdentity(session.id, normalized!, {
          canonicalPath: '/tmp/forge-zero-ws',
          dev: 33n,
          ino: 44n,
        }),
      ).toBe(true);
      expect(store.getScratchWorkspaceIdentity(session.id)).toMatchObject({
        dev: 33n,
        ino: 44n,
        birthtimeNs: null,
      });
    } finally {
      store.close();
    }
  });
});
