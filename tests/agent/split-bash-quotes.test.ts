import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCustomAgents, splitCommaList } from '@/lib/agent/agents';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bash-quotes-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeAgent(name: string, content: string): void {
  const dir = path.join(workspace, '.forge', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content, 'utf8');
}

describe('splitCommaList embedded quotes inside bash rules', () => {
  it('treats parens inside embedded quotes as literal', () => {
    expect(splitCommaList('bash(echo x"foo)bar", baz), write_file(secrets/**)')).toEqual([
      'bash(echo x"foo)bar", baz)',
      'write_file(secrets/**)',
    ]);
    expect(splitCommaList("bash(echo x'foo)bar', baz), write_file(secrets/**)")).toEqual([
      "bash(echo x'foo)bar', baz)",
      'write_file(secrets/**)',
    ]);
    expect(splitCommaList('bash(echo x"a(b)c", y), read_file(z)')).toEqual([
      'bash(echo x"a(b)c", y)',
      'read_file(z)',
    ]);
  });

  it('keeps literal apostrophes from pairing across rules', () => {
    expect(splitCommaList("bash(echo it's), read_file(docs/O'Reilly.md)")).toEqual([
      "bash(echo it's)",
      "read_file(docs/O'Reilly.md)",
    ]);
    expect(splitCommaList("read_file(docs/O'Reilly.md), write_file(x)")).toEqual([
      "read_file(docs/O'Reilly.md)",
      'write_file(x)',
    ]);
  });

  it('loads scalar and inline deny lists with embedded quoted parens', () => {
    writeAgent(
      'scalar.md',
      '---\ndescription: x\ndeny: bash(echo x"foo)bar", baz), write_file(secrets/**)\n---\nbody',
    );
    writeAgent(
      'inline.md',
      '---\ndescription: x\ndeny: [bash(echo x"foo)bar", baz), write_file(secrets/**)]\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents.map((agent) => agent.name)).toEqual(['inline', 'scalar']);
    for (const agent of agents) {
      expect(agent.permissionRules.map((rule) => rule.raw)).toEqual([
        'bash(echo x"foo)bar", baz)',
        'write_file(secrets/**)',
      ]);
    }
  });

  it('round-trips generated bash commands with quoted paren fragments', () => {
    let state = 0xabcd;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const fragments = ['"foo)bar"', "'foo)bar'", '"(x)"', "'(a, b)'", '"p(q)"', '"("', 'plain'];
    for (let iteration = 0; iteration < 40; iteration += 1) {
      const bashRule = `bash(echo x${pick(fragments)}, y)`;
      const next = `${pick(['write_file', 'read_file'])}(secrets/**)`;
      expect(splitCommaList(`${bashRule}, ${next}`)).toEqual([bashRule, next]);
    }
  });

  it('keeps a quoted comma after a paren inside the same bash rule', () => {
    expect(splitCommaList('bash(echo x"foo), bar", baz), write_file(secrets/**)')).toEqual([
      'bash(echo x"foo), bar", baz)',
      'write_file(secrets/**)',
    ]);
    expect(splitCommaList("bash(echo x'foo), bar', baz), write_file(secrets/**)")).toEqual([
      "bash(echo x'foo), bar', baz)",
      'write_file(secrets/**)',
    ]);
  });

  it('never pairs a literal apostrophe across a spaced rule comma', () => {
    expect(splitCommaList("bash(echo it's) , read_file(docs/O'Reilly.md)")).toEqual([
      "bash(echo it's)",
      "read_file(docs/O'Reilly.md)",
    ]);
    expect(splitCommaList("bash(echo it's), read_file(docs/O'Reilly.md)")).toEqual([
      "bash(echo it's)",
      "read_file(docs/O'Reilly.md)",
    ]);
  });

  it('loads a scalar deny list containing a quoted comma after a paren', () => {
    writeAgent(
      'worker.md',
      '---\ndescription: x\ndeny: bash(echo x"foo), bar", baz), write_file(secrets/**)\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => rule.raw)).toEqual([
      'bash(echo x"foo), bar", baz)',
      'write_file(secrets/**)',
    ]);
  });

  it('keeps parenthesized path fragments with commas in one rule', () => {
    expect(splitCommaList('read_file(docs/(draft), notes, v2.md)')).toEqual([
      'read_file(docs/(draft), notes, v2.md)',
    ]);
    expect(splitCommaList('read_file(a/(b,c), notes, v2.md)')).toEqual([
      'read_file(a/(b,c), notes, v2.md)',
    ]);
    // Adjacent valid tools still split.
    expect(splitCommaList('read_file(a), write_file(b)')).toEqual([
      'read_file(a)',
      'write_file(b)',
    ]);
  });

  it('recognizes mcp_ next items only under the skipped-MCP opt-in', () => {
    expect(splitCommaList('read_file(a), mcp_db_query(read)')).toEqual([
      'read_file(a), mcp_db_query(read)',
    ]);
    expect(
      splitCommaList('read_file(a), mcp_db_query(read)', { allowUnknownMcpTools: true }),
    ).toEqual(['read_file(a)', 'mcp_db_query(read)']);
  });

  it('loads scalar and inline allow lists with a parenthesized comma path as one rule', () => {
    writeAgent(
      'scalar.md',
      '---\ndescription: x\nallow: read_file(docs/(draft), notes, v2.md)\n---\nbody',
    );
    writeAgent(
      'inline.md',
      '---\ndescription: x\nallow: [read_file(docs/(draft), notes, v2.md)]\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents.map((agent) => agent.name)).toEqual(['inline', 'scalar']);
    for (const agent of agents) {
      expect(agent.permissionRules.map((rule) => rule.raw)).toEqual([
        'read_file(docs/(draft), notes, v2.md)',
      ]);
    }
  });
});
