import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proposeRule, toolRequiresScopedRule } from '@/lib/agent/permissions';
import { RunRegistry } from '@/lib/agent/run-registry';
import { isPathInsideOrEqual, sameWorkspacePath, workspacesOverlap } from '@/lib/workspace';

// Fixed-seed generator keeps the sweep deterministic and bounded.
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('workspace path overlap invariants', () => {
  it('treats equal, ancestor, and descendant paths as inside and siblings as outside', () => {
    const root = path.resolve(os.tmpdir(), 'forge-invariant-root');
    expect(isPathInsideOrEqual(root, root)).toBe(true);
    expect(isPathInsideOrEqual(root, path.join(root, 'child'))).toBe(true);
    expect(isPathInsideOrEqual(root, path.join(root, 'a', 'b'))).toBe(true);
    expect(isPathInsideOrEqual(root, path.dirname(root))).toBe(false);
    expect(isPathInsideOrEqual(root, path.resolve(root, '..', 'sibling'))).toBe(false);
    expect(isPathInsideOrEqual(root, path.resolve(root, '..', 'other'))).toBe(false);
  });

  it('keeps overlap symmetric and reflexive across seeded nested and sibling paths', () => {
    const random = seeded(20261223);
    const segments = ['alpha', 'beta', 'gamma', 'delta', 'child', 'nested'];
    const root = path.resolve(os.tmpdir(), 'forge-seeded-workspaces');
    for (let i = 0; i < 200; i += 1) {
      const depthA = 1 + Math.floor(random() * 4);
      const depthB = 1 + Math.floor(random() * 4);
      const aParts: string[] = [];
      const bParts: string[] = [];
      for (let d = 0; d < depthA; d += 1)
        aParts.push(segments[Math.floor(random() * segments.length)]!);
      for (let d = 0; d < depthB; d += 1)
        bParts.push(segments[Math.floor(random() * segments.length)]!);
      const a = path.join(root, ...aParts);
      const b = path.join(root, ...bParts);
      expect(workspacesOverlap(a, a)).toBe(true);
      expect(workspacesOverlap(a, b)).toBe(workspacesOverlap(b, a));
      const nested = path.join(a, 'child');
      expect(workspacesOverlap(a, nested)).toBe(true);
      expect(workspacesOverlap(nested, a)).toBe(true);
      const sibling = path.join(a, '..', 'elsewhere');
      if (!isPathInsideOrEqual(a, sibling) && !isPathInsideOrEqual(sibling, a)) {
        expect(workspacesOverlap(a, sibling)).toBe(false);
      }
    }
  });

  it('does not treat a symlinked old path as the same workspace reference', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-invariant-link-')));
    try {
      const oldPath = path.join(dir, 'old');
      const newPath = path.join(dir, 'new');
      fs.mkdirSync(oldPath);
      fs.mkdirSync(newPath);
      fs.rmSync(oldPath, { recursive: true, force: true });
      fs.symlinkSync(newPath, oldPath, 'dir');
      expect(sameWorkspacePath(oldPath, newPath)).toBe(false);
      expect(sameWorkspacePath(newPath, newPath)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('permission rule scope invariants', () => {
  it('only falls back to a bare run grant for tools without a scoped specifier', async () => {
    for (const tool of [
      'bash',
      'write_file',
      'edit_file',
      'fetch_url',
      'web_search',
      'list_dir',
      'glob',
      'grep',
    ] as const) {
      const registry = new RunRegistry();
      const run = registry.start('s1', 'r1');
      const promise = registry.requestApproval(
        's1',
        {
          callId: 'c1',
          interactionId: 'int-c1',
          toolCallInstanceId: 'inst-c1',
          tool,
          args: {},
          reason: 'r',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      registry.resolveApproval('s1', 'c1', 'int-c1', 'allow', true);
      await promise;
      expect(run.allowedTools.has(tool)).toBe(!toolRequiresScopedRule(tool));
      expect(registry.getScopedRules('s1')).toEqual([]);
    }
  });

  it('proposes scoped rules for file tools only inside the workspace', () => {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-scope-')));
    try {
      for (const tool of ['write_file', 'edit_file'] as const) {
        for (const input of ['src/config.ts', path.join(workspace, 'src', 'config.ts')]) {
          const proposal = proposeRule(tool, { path: input }, workspace);
          expect(proposal).not.toBeNull();
          expect(proposal!.specifier).toBe('src/**');
        }
        expect(proposeRule(tool, { path: '../outside.ts' }, workspace)).toBeNull();
        expect(toolRequiresScopedRule(tool)).toBe(true);
      }
      expect(toolRequiresScopedRule('web_search')).toBe(false);
      expect(toolRequiresScopedRule('fetch_url')).toBe(true);
      expect(toolRequiresScopedRule('bash')).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
