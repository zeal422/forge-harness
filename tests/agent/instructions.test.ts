import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { procfsAvailable } from '../helpers/procfs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  MAX_GLOBAL_INSTRUCTION_BYTES,
  loadGlobalInstructions,
  resolveGlobalInstructionsPath,
} from '@/lib/agent/instructions';
import { buildSystemPrompt, collectProjectInstructions } from '@/lib/agent/prompts';

describe('resolveGlobalInstructionsPath', () => {
  const root = path.parse(os.tmpdir()).root;
  const home = path.join(root, 'home', 'tester');
  const cwd = path.join(root, 'work', 'project');
  const xdg = path.join(root, 'xdg');
  const defaultGlobal = path.join(home, '.config', 'forge', 'AGENTS.md');

  it('uses an absolute FORGE_GLOBAL_INSTRUCTIONS verbatim', () => {
    const explicit = path.join(root, 'elsewhere', 'global.md');
    expect(
      resolveGlobalInstructionsPath({
        env: { FORGE_GLOBAL_INSTRUCTIONS: explicit },
        home,
        cwd,
      }),
    ).toBe(explicit);
  });

  it('resolves a relative explicit path against cwd', () => {
    expect(
      resolveGlobalInstructionsPath({
        env: { FORGE_GLOBAL_INSTRUCTIONS: path.join('notes', 'global.md') },
        home,
        cwd,
      }),
    ).toBe(path.join(cwd, 'notes', 'global.md'));
  });

  it('expands a leading ~/ against the injected home', () => {
    expect(
      resolveGlobalInstructionsPath({
        env: { FORGE_GLOBAL_INSTRUCTIONS: '~/mine/AGENTS.md' },
        home,
        cwd,
      }),
    ).toBe(path.join(home, 'mine', 'AGENTS.md'));
  });

  it('expands a bare ~ to the home directory itself', () => {
    expect(
      resolveGlobalInstructionsPath({ env: { FORGE_GLOBAL_INSTRUCTIONS: '~' }, home, cwd }),
    ).toBe(home);
  });

  it('falls back to XDG_CONFIG_HOME only when it is absolute', () => {
    expect(resolveGlobalInstructionsPath({ env: { XDG_CONFIG_HOME: xdg }, home, cwd })).toBe(
      path.join(xdg, 'forge', 'AGENTS.md'),
    );
    expect(
      resolveGlobalInstructionsPath({
        env: { XDG_CONFIG_HOME: path.join('relative', 'xdg') },
        home,
        cwd,
      }),
    ).toBe(defaultGlobal);
  });

  it('falls back to the home .config path without env hints', () => {
    expect(resolveGlobalInstructionsPath({ env: {}, home, cwd })).toBe(defaultGlobal);
    expect(
      resolveGlobalInstructionsPath({ env: { FORGE_GLOBAL_INSTRUCTIONS: '' }, home, cwd }),
    ).toBe(defaultGlobal);
  });
});

describe('loadGlobalInstructions', () => {
  let dir: string;
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-global-'));
    env = { FORGE_GLOBAL_INSTRUCTIONS: path.join(dir, 'AGENTS.md') };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is silent when the file is missing or empty', () => {
    expect(loadGlobalInstructions({ env })).toEqual({ global: null, errors: [] });
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '   \n');
    expect(loadGlobalInstructions({ env })).toEqual({ global: null, errors: [] });
  });

  it('loads trimmed content and marks oversized files truncated at the cap', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '  be terse  \n');
    const loaded = loadGlobalInstructions({ env });
    expect(loaded.global).toMatchObject({ content: 'be terse', truncated: false });
    expect(loaded.global?.path).toBe(path.join(dir, 'AGENTS.md'));

    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'g'.repeat(MAX_GLOBAL_INSTRUCTION_BYTES + 500));
    const oversized = loadGlobalInstructions({ env }).global!;
    expect(oversized.truncated).toBe(true);
    expect(Buffer.byteLength(oversized.content, 'utf8')).toBeLessThanOrEqual(
      MAX_GLOBAL_INSTRUCTION_BYTES,
    );
  });

  it('preserves a complete U+FFFD at the cap instead of stripping it as a cut artifact', () => {
    const cap = MAX_GLOBAL_INSTRUCTION_BYTES;
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      Buffer.concat([
        Buffer.alloc(cap - 3, 0x61),
        Buffer.from('\uFFFD', 'utf8'),
        Buffer.from('overflow beyond the cap'),
      ]),
    );
    const loaded = loadGlobalInstructions({ env }).global!;
    expect(loaded.truncated).toBe(true);
    expect(loaded.content.endsWith('\uFFFD')).toBe(true);
    expect(Buffer.byteLength(loaded.content, 'utf8')).toBe(cap);
  });

  it('trims only incomplete trailing UTF-8 sequences at the cap', () => {
    const cap = MAX_GLOBAL_INSTRUCTION_BYTES;
    const file = path.join(dir, 'AGENTS.md');
    const cases: Array<{ bytes: Buffer; kept: string }> = [
      // Mid-2-byte, mid-3-byte, and mid-4-byte cuts drop the partial tail.
      {
        bytes: Buffer.concat([
          Buffer.alloc(cap - 1, 0x61),
          Buffer.from('é', 'utf8'),
          Buffer.from('overflow'),
        ]),
        kept: 'a'.repeat(cap - 1),
      },
      {
        bytes: Buffer.concat([
          Buffer.alloc(cap - 2, 0x61),
          Buffer.from('€', 'utf8'),
          Buffer.from('overflow'),
        ]),
        kept: 'a'.repeat(cap - 2),
      },
      {
        bytes: Buffer.concat([
          Buffer.alloc(cap - 2, 0x61),
          Buffer.from('😀', 'utf8'),
          Buffer.from('overflow'),
        ]),
        kept: 'a'.repeat(cap - 2),
      },
      {
        bytes: Buffer.concat([
          Buffer.alloc(cap - 1, 0x61),
          Buffer.from([0xff]),
          Buffer.from('overflow'),
        ]),
        kept: 'a'.repeat(cap - 1),
      },
      // Complete multi-byte characters ending exactly at the cap stay.
      {
        bytes: Buffer.concat([
          Buffer.alloc(cap - 2, 0x61),
          Buffer.from('é', 'utf8'),
          Buffer.from('overflow'),
        ]),
        kept: `${'a'.repeat(cap - 2)}é`,
      },
      {
        bytes: Buffer.concat([
          Buffer.alloc(cap - 4, 0x61),
          Buffer.from('😀', 'utf8'),
          Buffer.from('overflow'),
        ]),
        kept: `${'a'.repeat(cap - 4)}😀`,
      },
    ];
    for (const { bytes, kept } of cases) {
      fs.writeFileSync(file, bytes);
      const loaded = loadGlobalInstructions({ env }).global!;
      expect(loaded.truncated).toBe(true);
      expect(loaded.content).toBe(kept);
      expect(loaded.content).not.toContain('\uFFFD');
    }
  });

  it('follows a final symlink because the global path is user-owned', () => {
    const target = path.join(dir, 'real-global.md');
    fs.writeFileSync(target, 'dotfile guidance');
    fs.symlinkSync(target, path.join(dir, 'AGENTS.md'));
    expect(loadGlobalInstructions({ env }).global?.content).toBe('dotfile guidance');
  });

  it('reports a non-regular global path instead of treating it as absent', () => {
    fs.mkdirSync(path.join(dir, 'AGENTS.md'));
    const { global, errors } = loadGlobalInstructions({ env });
    expect(global).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('is not a regular file');
  });

  it('reports a FIFO global path without blocking', (ctx) => {
    try {
      execFileSync('mkfifo', [path.join(dir, 'AGENTS.md')]);
    } catch {
      ctx.skip('mkfifo is not available on this platform.');
      return;
    }
    const { global, errors } = loadGlobalInstructions({ env });
    expect(global).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it('accepts a file exactly at the cap without marking it truncated', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'g'.repeat(MAX_GLOBAL_INSTRUCTION_BYTES));
    const loaded = loadGlobalInstructions({ env }).global!;
    expect(loaded.truncated).toBe(false);
    expect(Buffer.byteLength(loaded.content, 'utf8')).toBe(MAX_GLOBAL_INSTRUCTION_BYTES);
  });

  // The fstat size and the bytes on disk can disagree when a file changes
  // mid-read; these mocks pin each reconciliation branch of the head reader.
  function mockFstatSize(size: number): void {
    vi.spyOn(fs, 'fstatSync').mockImplementation((() => ({
      isFile: () => true,
      size,
    })) as unknown as typeof fs.fstatSync);
  }

  it('treats a short read under a stale oversized stat as the whole file', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'tiny guidance');
    mockFstatSize(999_999);
    const loaded = loadGlobalInstructions({ env }).global!;
    expect(loaded.content).toBe('tiny guidance');
    expect(loaded.truncated).toBe(false);
  });

  it('treats an exact-cap file under a stale oversized stat as whole', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'g'.repeat(MAX_GLOBAL_INSTRUCTION_BYTES));
    mockFstatSize(999_999);
    const loaded = loadGlobalInstructions({ env }).global!;
    expect(loaded.truncated).toBe(false);
    expect(Buffer.byteLength(loaded.content, 'utf8')).toBe(MAX_GLOBAL_INSTRUCTION_BYTES);
  });

  it('takes the truncation path when a file grows past the cap after its stat', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'g'.repeat(MAX_GLOBAL_INSTRUCTION_BYTES + 100));
    mockFstatSize(10);
    const loaded = loadGlobalInstructions({ env }).global!;
    expect(loaded.truncated).toBe(true);
    expect(Buffer.byteLength(loaded.content, 'utf8')).toBe(MAX_GLOBAL_INSTRUCTION_BYTES);
  });

  it('reports an unreadable global file', () => {
    const file = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(file, 'secret guidance');
    // Mocked EACCES instead of chmod: the assertion must hold even for a
    // privileged runner that bypasses permission bits.
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === file) {
        const error = new Error('mock EACCES') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return (originalOpen as (...args: unknown[]) => number)(target, ...rest);
    }) as unknown as typeof fs.openSync);
    const { global, errors } = loadGlobalInstructions({ env });
    expect(global).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('could not be read (mock EACCES)');
  });
});

describe('collectProjectInstructions composition', () => {
  let workspace: string;
  let home: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-collect-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-home-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.skipIf(!procfsAvailable)(
    'merges global, root, nested, rules, and lessons into one snapshot',
    () => {
      const globalDir = path.join(home, '.config', 'forge');
      fs.mkdirSync(globalDir, { recursive: true });
      fs.writeFileSync(path.join(globalDir, 'AGENTS.md'), 'global guidance');
      fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'root guidance');
      fs.mkdirSync(path.join(workspace, 'src'));
      fs.writeFileSync(path.join(workspace, 'src', 'AGENTS.md'), 'nested guidance');
      const rulesDir = path.join(workspace, '.forge', 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(
        path.join(rulesDir, 'ts.md'),
        '---\ndescription: TS rules\npaths: [src/**/*.ts]\n---\n\nrule guidance\n',
      );
      fs.writeFileSync(path.join(workspace, 'LESSONS.md'), 'lesson guidance');

      const snapshot = collectProjectInstructions(workspace, { env: {}, home })!;
      expect(snapshot.global?.content).toBe('global guidance');
      expect(snapshot).toMatchObject({ file: 'AGENTS.md', content: 'root guidance' });
      expect(snapshot.nested).toEqual([
        expect.objectContaining({
          directory: 'src',
          file: 'AGENTS.md',
          content: 'nested guidance',
        }),
      ]);
      expect(snapshot.rules).toEqual([
        expect.objectContaining({ name: 'ts', body: 'rule guidance', paths: ['src/**/*.ts'] }),
      ]);
      expect(snapshot.lessons?.content).toBe('lesson guidance');
      expect(snapshot.errors).toEqual([]);
    },
  );

  it.skipIf(!procfsAvailable)(
    'returns an errors-only snapshot for an invalid rule and renders nothing',
    () => {
      const rulesDir = path.join(workspace, '.forge', 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(path.join(rulesDir, 'Bad_Name.md'), 'no frontmatter here');
      const snapshot = collectProjectInstructions(workspace, {
        env: { FORGE_GLOBAL_INSTRUCTIONS: path.join(home, 'missing.md') },
      })!;
      expect(snapshot.file).toBeNull();
      expect(snapshot.errors).toHaveLength(1);
      expect(snapshot.errors?.[0]).toContain('invalid rule name');
      const prompt = buildSystemPrompt({
        workspace,
        mode: 'default',
        todos: [],
        model: 'm',
        toolIndex: '',
        instructions: snapshot,
      });
      expect(prompt).not.toContain('# Project instructions');
    },
  );
});

describe('instruction prompt rendering', () => {
  const workspace = '/tmp/anywhere';

  function render(instructions: Parameters<typeof buildSystemPrompt>[0]['instructions']) {
    return buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions,
    });
  }

  it('renders global, root, nested, rules, then lessons with explicit precedence', () => {
    const prompt = render({
      file: 'AGENTS.md',
      content: 'ROOTGUIDE',
      truncated: false,
      global: { path: '/home/u/.config/forge/AGENTS.md', content: 'GLOBALGUIDE', truncated: true },
      nested: [
        { directory: 'src', file: 'AGENTS.md', content: 'NESTEDGUIDE', truncated: false },
        { directory: 'src/app', file: 'CLAUDE.md', content: 'DEEPGUIDE', truncated: true },
      ],
      rules: [
        {
          name: 'ts',
          description: 'TS rules',
          paths: ['src/**/*.ts'],
          body: 'RULEGUIDE',
          truncated: true,
          file: '.forge/rules/ts.md',
        },
        {
          name: 'docs',
          description: 'Docs rules',
          paths: ['docs/**'],
          body: 'DOCSGUIDE',
          truncated: false,
          file: '.forge/rules/docs.md',
        },
      ],
      lessons: { content: 'LESSONGUIDE', truncated: false },
    });
    const order = ['GLOBALGUIDE', 'ROOTGUIDE', 'NESTEDGUIDE', 'RULEGUIDE', 'LESSONGUIDE'].map(
      (marker) => prompt.indexOf(marker),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(prompt).toContain('Instruction precedence, lowest to highest');
    expect(prompt).toContain('later matching rules override earlier matching rules');
    expect(prompt).toContain('Paths: src/**/*.ts');
    expect(prompt).toContain('(truncated to the shared rule body budget)');
    expect(prompt).toContain('## Nested instructions for src/');
    expect(prompt).toContain(', truncated to 8KB');
    expect(prompt).toContain('truncated to fit the nested instruction budget');
    expect(prompt).toContain('DOCSGUIDE');
    const globalHeading = prompt.indexOf('## Global instructions');
    const rootHeading = prompt.indexOf('## Root instructions (AGENTS.md)');
    expect(globalHeading).toBeGreaterThanOrEqual(0);
    expect(rootHeading).toBeGreaterThan(globalHeading);
    expect(prompt.indexOf('ROOTGUIDE')).toBeGreaterThan(rootHeading);
  });

  it('never claims no instruction file exists when only global instructions loaded', () => {
    const prompt = render({
      file: null,
      content: '',
      truncated: false,
      global: { path: '/x/AGENTS.md', content: 'GLOBALGUIDE', truncated: false },
    });
    expect(prompt).toContain('GLOBALGUIDE');
    expect(prompt).not.toContain('its lessons log was loaded below');
    expect(prompt).toContain('No root instruction file was found in this workspace');
  });

  it('labels a total-budget truncation without claiming the per-file size', () => {
    // A crossing file keeps only the remainder of the shared 32 KiB
    // budget, so its rendered note must not claim an 8KB per-file cut.
    const prompt = render({
      file: null,
      content: '',
      truncated: false,
      nested: [
        { directory: 'src', file: 'AGENTS.md', content: 'short remainder', truncated: true },
      ],
    });
    expect(prompt).toContain('truncated to fit the nested instruction budget');
    expect(prompt).not.toContain('truncated to 8KB');
  });

  it('keeps the legacy root-only rendering text unchanged', () => {
    const prompt = render({ file: 'AGENTS.md', content: 'ROOTGUIDE', truncated: false });
    expect(prompt).toContain(
      'Loaded from AGENTS.md. This repository describes itself below; where it conflicts with the generic advice above, the repository guidance wins.',
    );
    expect(prompt).not.toContain('Instruction precedence');
  });
});
