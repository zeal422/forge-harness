import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCustomAgents, MAX_AGENT_INSTRUCTION_BYTES } from '@/lib/agent/agents';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-cap-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeAgent(name: string, content: string): void {
  fs.mkdirSync(path.join(workspace, '.forge', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.forge', 'agents', name), content, 'utf8');
}

describe('custom agent file size cap', () => {
  it('rejects an agent file over the byte cap without loading it as an agent', () => {
    // Literal sizes pin the cap itself: 300,000 bytes is over the
    // 256 KiB (262144) file limit regardless of the exported constant.
    writeAgent('huge.md', `---\ndescription: huge\n---\n${'x'.repeat(300_000)}`);
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('exceeds the 262144 byte limit');
  });

  it('loads a maximal valid agent at the instruction cap', () => {
    writeAgent(
      'maximal.md',
      `---\ndescription: maximal\n---\n${'x'.repeat(MAX_AGENT_INSTRUCTION_BYTES)}`,
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents).toHaveLength(1);
    expect(agents[0]!.instructions).toHaveLength(MAX_AGENT_INSTRUCTION_BYTES);
  });
  it('rejects a file whose descriptor is not a regular file', () => {
    writeAgent('bogus.md', '---\ndescription: bogus\n---\nbody');
    const original = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number, ...rest: unknown[]) => {
      const result = (original as (...args: unknown[]) => fs.Stats)(fd, ...rest);
      return { ...result, isFile: () => false } as fs.Stats;
    }) as typeof fs.fstatSync);
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors[0]).toContain('is not a regular file');
  });

  it('rejects a file that grows past the cap while reading', () => {
    writeAgent('growing.md', '---\ndescription: growing\n---\nbody');
    vi.spyOn(fs, 'readSync').mockImplementation(((
      _fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
    ) => {
      buffer.fill(120, offset, offset + length);
      return length;
    }) as typeof fs.readSync);
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors[0]).toContain('exceeds the 262144 byte limit');
  });
});
