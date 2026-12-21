import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globTool, grepTool } from '@/lib/tools/search';
import type { ToolContext } from '@/lib/tools/types';

let workspace: string;
let ctx: ToolContext;

function makeContext(): ToolContext {
  return {
    sessionId: 'test',
    callId: `call-${Math.random().toString(36).slice(2)}`,
    toolCallInstanceId: 'call-1',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    todos: [],
    emit: () => undefined,
    setTodos: () => undefined,
    askUser: async () => '',
  };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-'));
  ctx = makeContext();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('search tools stay inside the workspace', () => {
  it('grep with a ../ glob filter cannot read files outside the workspace', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside-'));
    const secretPath = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretPath, 'THE_SECRET_TOKEN_IS_zebra42');
    const outsideRelative = path.relative(workspace, outsideDir);

    const result = await grepTool.execute(
      { pattern: 'zebra42', glob: `${outsideRelative}/**` },
      ctx,
    );
    expect(result.output).not.toContain('zebra42');
    expect(result.output).not.toContain(outsideRelative);
    expect(result.output).toContain('(no matches)');
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('glob with a ../ pattern cannot list paths outside the workspace', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside2-'));
    fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'x');
    const outsideRelative = path.relative(workspace, outsideDir);

    const result = await globTool.execute({ pattern: `${outsideRelative}/*` }, ctx);
    expect(result.output).not.toContain('leak.txt');
    expect(result.output).not.toContain(outsideRelative);
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('normal grep and glob still work', async () => {
    fs.writeFileSync(path.join(workspace, 'ok.ts'), 'const a = 1;\n');
    const grep = await grepTool.execute({ pattern: 'const a' }, ctx);
    expect(grep.output).toContain('ok.ts:1');

    const glob = await globTool.execute({ pattern: '**/*.ts' }, ctx);
    expect(glob.output).toContain('ok.ts');
  });
});
