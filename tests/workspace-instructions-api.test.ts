import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { procfsAvailable } from './helpers/procfs';
import os from 'node:os';
import path from 'node:path';
import { GET as getWorkspace } from '@/app/api/workspace/route';
import { getStore } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';

let root: string;
let sessionId: string;
let workspace: string;
let previousGlobal: string | undefined;
let globalFile: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ws-instr-root-'));
  process.env.HARNESS_WORKSPACES = root;
  sessionId = getStore().createSession().id;
  workspace = getWorkspacePath(sessionId);
  previousGlobal = process.env.FORGE_GLOBAL_INSTRUCTIONS;
  globalFile = path.join(root, 'global-agents.md');
  process.env.FORGE_GLOBAL_INSTRUCTIONS = globalFile;
});

afterEach(() => {
  delete process.env.HARNESS_WORKSPACES;
  if (previousGlobal === undefined) delete process.env.FORGE_GLOBAL_INSTRUCTIONS;
  else process.env.FORGE_GLOBAL_INSTRUCTIONS = previousGlobal;
  fs.rmSync(root, { recursive: true, force: true });
});

function workspaceRequest(id: string | null): Request {
  const params = id ? `?sessionId=${encodeURIComponent(id)}` : '';
  return new Request(`http://localhost:3000/api/workspace${params}`);
}

describe('GET /api/workspace instruction summary', () => {
  it.skipIf(!procfsAvailable)(
    'keeps instructionsFile and adds global, root, nested, and rule files',
    async () => {
      fs.writeFileSync(globalFile, 'global guidance');
      fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'root guidance');
      const nestedDir = path.join(workspace, 'src');
      fs.mkdirSync(nestedDir);
      fs.writeFileSync(path.join(nestedDir, 'AGENTS.md'), 'nested guidance');
      const rulesDir = path.join(workspace, '.forge', 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(
        path.join(rulesDir, 'ts.md'),
        '---\ndescription: TS rules\npaths: [src/**/*.ts]\n---\n\nrule guidance\n',
      );

      const response = await getWorkspace(workspaceRequest(sessionId));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        instructionsFile: string | null;
        instructions: {
          global: string | null;
          root: string | null;
          nested: string[];
          rules: string[];
        };
      };
      expect(body.instructionsFile).toBe('AGENTS.md');
      expect(body.instructions).toEqual({
        global: globalFile,
        root: 'AGENTS.md',
        nested: ['src/AGENTS.md'],
        rules: ['.forge/rules/ts.md'],
      });
    },
  );

  it('reports empty instruction fields when nothing is loaded', async () => {
    const response = await getWorkspace(workspaceRequest(sessionId));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      instructionsFile: string | null;
      instructions: unknown;
    };
    expect(body.instructionsFile).toBeNull();
    expect(body.instructions).toEqual({ global: null, root: null, nested: [], rules: [] });
  });

  it('still requires a session id', async () => {
    const response = await getWorkspace(workspaceRequest(null));
    expect(response.status).toBe(400);
  });
});
