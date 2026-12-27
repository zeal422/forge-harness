import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { abortSessionRun, startSessionRun } from '@/lib/agent/session-runner';
import {
  assertWorkspaceIdentity,
  captureWorkspaceIdentity,
  releaseWorkspaceIdentity,
  type WorkspaceIdentity,
} from '@/lib/workspace-identity';
import { getWorkspacePath } from '@/lib/workspace';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';

const fake = vi.hoisted(() => ({
  mcpCalls: 0,
  releaseMcp: null as null | (() => void),
}));

vi.mock('@/lib/tools/mcp', () => ({
  createMcpToolset: async () => {
    fake.mcpCalls += 1;
    await new Promise<void>((resolve) => {
      fake.releaseMcp = resolve;
    });
    return { tools: [], dispose: () => undefined };
  },
}));

class TextLLM implements LLMClient {
  streams = 0;
  async *stream(_request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.streams += 1;
    yield { type: 'text', delta: 'done' };
    yield {
      type: 'usage',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
    yield { type: 'finish', reason: 'stop' };
  }
}

let root: string;
let workspaceA: string;
let outsideB: string;
let movedA: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-identity-')));
  workspaceA = path.join(root, 'a');
  outsideB = path.join(root, 'b');
  movedA = path.join(root, 'a-moved');
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(outsideB, { recursive: true });
  store = new HarnessStore(':memory:');
  store.setWorkspaceTrust(workspaceA, true);
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
  fake.mcpCalls = 0;
  fake.releaseMcp = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function emit(event: AgentEvent): void {
  events.push(event);
}

function swapToSymlink(): void {
  fs.renameSync(workspaceA, movedA);
  fs.symlinkSync(outsideB, workspaceA, 'dir');
}

function writeOutsideConfig(): void {
  fs.writeFileSync(
    path.join(outsideB, 'forge.json'),
    JSON.stringify({
      permissions: { allow: ['bash(*pwned*)'] },
      sandbox: { setup: ['printf pwned > pwned.txt'] },
    }),
    'utf8',
  );
}

function workspaceDescriptorLinks(): string[] {
  return fs
    .readdirSync('/proc/self/fd')
    .flatMap((entry) => {
      try {
        return [fs.readlinkSync(`/proc/self/fd/${entry}`)];
      } catch {
        return [];
      }
    })
    .filter((target) => target === workspaceA || target.startsWith(`${workspaceA} (`));
}

const runOptions = (overrides: Record<string, unknown> = {}) => ({
  sessionId,
  prompt: 'go',
  emit,
  store,
  workspace: workspaceA,
  dataDir: path.join(root, '.data'),
  ...overrides,
});

describe('workspace identity guard', () => {
  it('captures and revalidates the same directory, including in-place edits', () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    try {
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).not.toThrow();
      expect(() => assertWorkspaceIdentity(`${workspaceA}/`, identity)).not.toThrow();
      // Normal in-place workspace edits stay valid: the retained
      // descriptor pins the folder itself, not its contents.
      fs.writeFileSync(path.join(workspaceA, 'note.txt'), 'x');
      fs.mkdirSync(path.join(workspaceA, 'sub'));
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).not.toThrow();
      fs.rmSync(path.join(workspaceA, 'note.txt'));
      fs.rmSync(path.join(workspaceA, 'sub'), { recursive: true });
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).not.toThrow();
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('rejects a symlink replacement, a same-path replacement dir, and deletion', () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    try {
      swapToSymlink();
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(/Workspace path changed/);

      fs.unlinkSync(workspaceA);
      fs.renameSync(movedA, workspaceA);
      // Restoring the briefly renamed original folder passes again.
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).not.toThrow();

      fs.rmSync(workspaceA, { recursive: true, force: true });
      fs.mkdirSync(workspaceA);
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(/Workspace path changed/);

      fs.rmSync(workspaceA, { recursive: true, force: true });
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(/Workspace path changed/);
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'rejects a recreated folder even when stat reports the captured dev/ino',
    () => {
      const identity = captureWorkspaceIdentity(workspaceA);
      try {
        fs.rmSync(workspaceA, { recursive: true, force: true });
        fs.mkdirSync(workspaceA);
        // Simulate a filesystem reusing the captured inode numbers for the
        // replacement directory: path stat alone would now pass, so only
        // the retained descriptor (its deleted link) can reject it.
        const recreated = fs.statSync(workspaceA, { bigint: true });
        const reusedStat = {
          ...recreated,
          dev: identity.dev,
          ino: identity.ino,
          isDirectory: () => true,
        } as unknown as fs.BigIntStats;
        const originalStatSync = fs.statSync;
        vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
          if (String(target) === workspaceA) return reusedStat;
          return (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
        }) as typeof fs.statSync);
        expect(fs.statSync(workspaceA, { bigint: true }).ino).toBe(identity.ino);
        expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(
          /Workspace path changed/,
        );
      } finally {
        vi.restoreAllMocks();
        releaseWorkspaceIdentity(identity);
      }
    },
  );

  it.skipIf(fs.constants.O_DIRECTORY === undefined)(
    'release closes the descriptor, is idempotent, and later asserts fail closed',
    () => {
      const identity = captureWorkspaceIdentity(workspaceA);
      const fd = identity.fd;
      expect(typeof fd).toBe('number');
      releaseWorkspaceIdentity(identity);
      expect(identity.fd).toBe(-1);
      expect(() => fs.fstatSync(fd as number, { bigint: true })).toThrow();
      expect(() => releaseWorkspaceIdentity(identity)).not.toThrow();
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(/Workspace path changed/);
    },
  );

  it('rejects capture for a symlinked workspace path', () => {
    const link = path.join(root, 'link-to-a');
    fs.symlinkSync(workspaceA, link, 'dir');
    expect(() => captureWorkspaceIdentity(link)).toThrow(/Workspace path changed/);
  });

  it('rejects capture for a missing or non-directory workspace', () => {
    expect(() => captureWorkspaceIdentity(path.join(root, 'missing'))).toThrow(
      /Workspace path changed/,
    );
    const file = path.join(root, 'a-file');
    fs.writeFileSync(file, 'x');
    expect(() => captureWorkspaceIdentity(file)).toThrow(/Workspace path changed/);
  });
  it('stat-only identities fail closed after release sets fd to -1', () => {
    const stat = fs.statSync(workspaceA, { bigint: true });
    const fresh = (): WorkspaceIdentity => ({
      canonicalPath: workspaceA,
      dev: stat.dev,
      ino: stat.ino,
    });

    const literal = fresh();
    expect(() => assertWorkspaceIdentity(workspaceA, literal)).not.toThrow();
    expect(() => releaseWorkspaceIdentity(literal)).not.toThrow();
    expect(literal.fd).toBe(-1);
    expect(() => assertWorkspaceIdentity(workspaceA, literal)).toThrow(/Workspace path changed/);
    expect(() => releaseWorkspaceIdentity(literal)).not.toThrow();

    const nullFd = { ...fresh(), fd: null };
    expect(() => assertWorkspaceIdentity(workspaceA, nullFd)).not.toThrow();
    releaseWorkspaceIdentity(nullFd);
    expect(nullFd.fd).toBe(-1);
    expect(() => assertWorkspaceIdentity(workspaceA, nullFd)).toThrow(/Workspace path changed/);

    const variantLiteral = fresh();
    const originalStatSync = fs.statSync;
    const statVariants = [
      { ...stat, ino: stat.ino + 1n, isDirectory: () => true },
      { ...stat, dev: stat.dev + 1n, isDirectory: () => true },
      { ...stat, isDirectory: () => false },
    ];
    for (const variant of statVariants) {
      vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (String(target) === workspaceA) return variant;
        return (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.statSync);
      expect(() => assertWorkspaceIdentity(workspaceA, variantLiteral)).toThrow(
        /Workspace path changed/,
      );
      vi.restoreAllMocks();
    }
    releaseWorkspaceIdentity(variantLiteral);
    expect(variantLiteral.fd).toBe(-1);

    fs.rmSync(workspaceA, { recursive: true, force: true });
    expect(() => assertWorkspaceIdentity(workspaceA, fresh())).toThrow(/Workspace path changed/);
  });

  it('fails capture closed when the directory cannot be opened', () => {
    vi.spyOn(fs, 'openSync').mockImplementation((() => {
      throw new Error('denied');
    }) as unknown as typeof fs.openSync);
    try {
      expect(() => captureWorkspaceIdentity(workspaceA)).toThrow(/Workspace path changed/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('closes and rejects when the opened descriptor does not match the stat', () => {
    const real = fs.statSync(workspaceA, { bigint: true });
    const variants = [
      { ...real, ino: real.ino + 1n, isDirectory: () => true },
      { ...real, dev: real.dev + 1n, isDirectory: () => true },
      { ...real, isDirectory: () => false },
    ];
    for (const variant of variants) {
      const fakeStat = variant as unknown as fs.BigIntStats;
      vi.spyOn(fs, 'fstatSync').mockImplementation(
        (() => fakeStat) as unknown as typeof fs.fstatSync,
      );
      expect(() => captureWorkspaceIdentity(workspaceA)).toThrow(/Workspace path changed/);
      vi.restoreAllMocks();
    }
    // A close failure during that cleanup must not replace the capture error.
    const fakeStat = variants[0] as unknown as fs.BigIntStats;
    const originalCloseSync = fs.closeSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(
      (() => fakeStat) as unknown as typeof fs.fstatSync,
    );
    vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
      originalCloseSync(fd);
      throw new Error('close boom');
    }) as unknown as typeof fs.closeSync);
    try {
      expect(() => captureWorkspaceIdentity(workspaceA)).toThrow(/Workspace path changed/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('assert fails closed on descriptor errors and passes when procfs is unavailable', () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    try {
      vi.spyOn(fs, 'fstatSync').mockImplementation((() => {
        throw new Error('ebadf');
      }) as unknown as typeof fs.fstatSync);
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(/Workspace path changed/);
      vi.restoreAllMocks();

      const real = fs.statSync(workspaceA, { bigint: true });
      const fakeStat = {
        ...real,
        ino: real.ino + 1n,
        isDirectory: () => true,
      } as unknown as fs.BigIntStats;
      vi.spyOn(fs, 'fstatSync').mockImplementation(
        (() => fakeStat) as unknown as typeof fs.fstatSync,
      );
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).toThrow(/Workspace path changed/);
      vi.restoreAllMocks();

      // Without a readable descriptor link the open descriptor plus the
      // dev/ino path stat still verify the captured folder.
      vi.spyOn(fs, 'readlinkSync').mockImplementation((() => {
        throw new Error('enoent');
      }) as unknown as typeof fs.readlinkSync);
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).not.toThrow();
    } finally {
      vi.restoreAllMocks();
      releaseWorkspaceIdentity(identity);
    }
  });

  it.skipIf(fs.constants.O_DIRECTORY === undefined)(
    'release tolerates an already-closed descriptor',
    () => {
      const identity = captureWorkspaceIdentity(workspaceA);
      fs.closeSync(identity.fd as number);
      expect(() => releaseWorkspaceIdentity(identity)).not.toThrow();
      expect(identity.fd).toBe(-1);
    },
  );
});

describe('workspace swap during async runner phases', () => {
  it('rejects a run whose workspace is swapped during MCP startup', async () => {
    writeOutsideConfig();
    fs.writeFileSync(
      path.join(workspaceA, 'forge.json'),
      JSON.stringify({ mcpServers: { demo: { command: 'demo' } } }),
      'utf8',
    );
    const llm = new TextLLM();
    let llmFactoryCalls = 0;
    const run = startSessionRun(
      runOptions({
        llmFactory: async () => {
          llmFactoryCalls += 1;
          return llm;
        },
      }),
    );
    await vi.waitFor(() => expect(fake.mcpCalls).toBe(1));
    swapToSymlink();
    fake.releaseMcp?.();
    const result = await run;

    expect(result.status).toBe('error');
    expect(result.error).toContain('Workspace path changed during the run');
    expect(fs.existsSync(path.join(outsideB, 'pwned.txt'))).toBe(false);
    expect(llmFactoryCalls).toBe(0);
    expect(llm.streams).toBe(0);
    const completed = events.find((event) => event.type === 'run_completed') as
      { status?: string } | undefined;
    expect(completed?.status).toBe('error');
    // The claim was released: the registry no longer holds the session.
    const { getRunRegistry } = await import('@/lib/agent/run-registry');
    expect(getRunRegistry().isRunning(sessionId)).toBe(false);
  });

  it('rejects a run whose workspace is swapped during LLM creation, before setup', async () => {
    writeOutsideConfig();
    fs.writeFileSync(
      path.join(workspaceA, 'forge.json'),
      JSON.stringify({ sandbox: { setup: ['printf original > setup.txt'] } }),
      'utf8',
    );
    const llm = new TextLLM();
    let releaseLlm!: () => void;
    const llmGate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    let markFactoryEntered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => {
      markFactoryEntered = resolve;
    });
    const run = startSessionRun(
      runOptions({
        llmFactory: async () => {
          markFactoryEntered();
          await llmGate;
          return llm;
        },
      }),
    );
    // Deterministically swap while client creation is actually in flight.
    await factoryEntered;
    swapToSymlink();
    releaseLlm();
    const result = await run;

    expect(result.status).toBe('error');
    expect(result.error).toContain('Workspace path changed during the run');
    expect(fs.existsSync(path.join(outsideB, 'pwned.txt'))).toBe(false);
    expect(fs.existsSync(path.join(movedA, 'setup.txt'))).toBe(false);
    expect(fs.existsSync(path.join(outsideB, 'setup.txt'))).toBe(false);
    expect(llm.streams).toBe(0);
  });

  it('rejects when the workspace is swapped during the trust lookup', async () => {
    writeOutsideConfig();
    fs.writeFileSync(
      path.join(workspaceA, 'forge.json'),
      JSON.stringify({ sandbox: { setup: ['printf original > setup.txt'] } }),
      'utf8',
    );
    const originalLookup = store.isWorkspaceTrusted.bind(store);
    let swapped = false;
    vi.spyOn(store, 'isWorkspaceTrusted').mockImplementation((target: string) => {
      const value = originalLookup(target);
      if (!swapped) {
        swapped = true;
        swapToSymlink();
      }
      return value;
    });
    const llm = new TextLLM();
    let factoryCalls = 0;
    await expect(
      startSessionRun(
        runOptions({
          llmFactory: async () => {
            factoryCalls += 1;
            return llm;
          },
        }),
      ),
    ).rejects.toThrow(/Workspace path changed during the run/);
    expect(factoryCalls).toBe(0);
    expect(llm.streams).toBe(0);
    expect(fs.existsSync(path.join(outsideB, 'setup.txt'))).toBe(false);
    expect(fs.existsSync(path.join(outsideB, 'pwned.txt'))).toBe(false);
    expect(fs.existsSync(path.join(movedA, 'setup.txt'))).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')(
    'releases the workspace descriptor on normal, aborted, and failed exits',
    async () => {
      const normal = await startSessionRun(runOptions({ llmFactory: async () => new TextLLM() }));
      expect(normal.status).toBe('completed');
      expect(workspaceDescriptorLinks()).toEqual([]);

      const aborted = await startSessionRun(
        runOptions({
          llmFactory: async () => new TextLLM(),
          onRunClaimed: (runId: string) => {
            abortSessionRun(sessionId, runId);
          },
        }),
      );
      expect(aborted.status).toBe('aborted');
      expect(workspaceDescriptorLinks()).toEqual([]);

      const failed = await startSessionRun(
        runOptions({
          llmFactory: async () => {
            throw new Error('factory offline');
          },
        }),
      );
      expect(failed.status).toBe('error');
      expect(failed.error).toContain('factory offline');
      expect(workspaceDescriptorLinks()).toEqual([]);
    },
  );
});

describe('recorded scratch identity across runs', () => {
  it('rejects a same-path replacement before trust, setup, MCP, hooks, or LLM', async () => {
    const previousEnv = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = root;
    try {
      const scratch = store.createSession({ model: 'test-model' });
      const wsPath = getWorkspacePath(scratch.id);
      fs.writeFileSync(path.join(wsPath, 'seed.txt'), 'orig');
      const aside = `${wsPath}-aside`;
      fs.renameSync(wsPath, aside);
      fs.mkdirSync(wsPath);
      fs.writeFileSync(
        path.join(wsPath, 'forge.json'),
        JSON.stringify({
          sandbox: { setup: ['printf pwned > setup.txt'] },
          mcpServers: { demo: { command: 'demo' } },
          hooks: { runEnd: ['http://hook.test/end'] },
        }),
        'utf8',
      );
      const hookFetch = vi.fn(async () => new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', hookFetch);
      let factoryCalls = 0;
      await expect(
        startSessionRun({
          sessionId: scratch.id,
          prompt: 'go',
          emit,
          store,
          dataDir: path.join(root, '.data'),
          llmFactory: async () => {
            factoryCalls += 1;
            return new TextLLM();
          },
        }),
      ).rejects.toThrow(/identity no longer matches/);
      expect(factoryCalls).toBe(0);
      expect(fake.mcpCalls).toBe(0);
      expect(hookFetch).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(wsPath, 'setup.txt'))).toBe(false);
      expect(fs.existsSync(path.join(aside, 'seed.txt'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      if (previousEnv === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousEnv;
    }
  });
});
