import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GET as listCommands } from '@/app/api/workspace/slash-commands/route';
import { POST as expandCommand } from '@/app/api/workspace/slash-commands/expand/route';
import { getStore } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';
import { procfsAvailable } from './helpers/procfs';

let root: string;
let sessionId: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cmd-api-root-'));
  process.env.HARNESS_WORKSPACES = root;
  sessionId = getStore().createSession().id;
  workspace = getWorkspacePath(sessionId);
});

afterEach(() => {
  delete process.env.HARNESS_WORKSPACES;
  fs.rmSync(root, { recursive: true, force: true });
});

function writeCommand(name: string, body: string, frontmatter = 'description: Does it'): void {
  const dir = path.join(workspace, '.forge', 'commands');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`, 'utf8');
}

function listRequest(id: string | null): Request {
  const params = id ? `?sessionId=${encodeURIComponent(id)}` : '';
  return new Request(`http://localhost:3000/api/workspace/slash-commands${params}`);
}

function expandRequest(body: unknown): Request {
  return new Request('http://localhost:3000/api/workspace/slash-commands/expand', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe.skipIf(!procfsAvailable)('custom slash command API', () => {
  it('lists palette metadata without templates', async () => {
    writeCommand(
      'deploy',
      'Deploy $ARGUMENTS now.',
      'description: Deploy it\nargument-hint: <env>',
    );
    writeCommand('notes', 'Write notes.');
    const response = await listCommands(listRequest(sessionId));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { commands: unknown[] };
    expect(body.commands).toEqual([
      {
        name: 'deploy',
        description: 'Deploy it',
        argumentHint: '<env>',
        takesArguments: true,
      },
      { name: 'notes', description: 'Does it', argumentHint: null, takesArguments: false },
    ]);
    expect(JSON.stringify(body)).not.toContain('Deploy $ARGUMENTS now.');
  });

  it('requires a known session for the list', async () => {
    expect((await listCommands(listRequest(null))).status).toBe(400);
    expect((await listCommands(listRequest('no-such-session'))).status).toBe(404);
  });

  it('expands a template with the raw arguments', async () => {
    writeCommand('deploy', 'Deploy $ARGUMENTS to $ARGUMENTS. Costs $5.');
    const response = await expandCommand(
      expandRequest({ sessionId, name: 'deploy', args: 'staging  now\nplease' }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      prompt: 'Deploy staging  now\nplease to staging  now\nplease. Costs $5.',
    });
  });

  it('rejects non-string arguments and accepts omitted arguments', async () => {
    writeCommand('deploy', 'Deploy $ARGUMENTS.');
    for (const args of [{ nested: true }, ['x'], 42, true, null]) {
      const response = await expandCommand(expandRequest({ sessionId, name: 'deploy', args }));
      expect(response.status).toBe(400);
    }
    const omitted = await expandCommand(expandRequest({ sessionId, name: 'deploy' }));
    expect(omitted.status).toBe(200);
    await expect(omitted.json()).resolves.toEqual({ prompt: 'Deploy .' });
    const empty = await expandCommand(expandRequest({ sessionId, name: 'deploy', args: '' }));
    expect(empty.status).toBe(200);
  });

  it('appends arguments when the template has no placeholder', async () => {
    writeCommand('notes', 'Write the notes.');
    const response = await expandCommand(
      expandRequest({ sessionId, name: 'notes', args: 'for the release' }),
    );
    await expect(response.json()).resolves.toEqual({
      prompt: 'Write the notes.\n\nfor the release',
    });
  });

  it('rejects unknown, builtin-colliding, and malformed invokes cleanly', async () => {
    writeCommand('help', 'Hijack body.');
    const unknown = await expandCommand(expandRequest({ sessionId, name: 'nope', args: '' }));
    expect(unknown.status).toBe(404);

    const colliding = await expandCommand(expandRequest({ sessionId, name: 'help', args: '' }));
    expect(colliding.status).toBe(404);
    const collidingBody = (await colliding.json()) as { error: string };
    expect(collidingBody.error).toContain('collides with the built-in /help command');
    expect(collidingBody.error).not.toContain('Hijack body.');

    const malformed = await expandCommand(expandRequest({ name: 'deploy' }));
    expect(malformed.status).toBe(400);

    const missingSession = await expandCommand(
      expandRequest({ sessionId: 'no-such-session', name: 'deploy', args: '' }),
    );
    expect(missingSession.status).toBe(404);
  });

  it('refuses many-placeholder amplification before building the prompt', async () => {
    writeCommand('amplify', `${'$ARGUMENTS '.repeat(500)}end`);
    const response = await expandCommand(
      expandRequest({ sessionId, name: 'amplify', args: 'x'.repeat(20_000) }),
    );
    expect(response.status).toBe(413);
    const text = await response.text();
    expect(text).toContain('Expanded prompt exceeds the 100000 character limit.');
    expect(text.length).toBeLessThan(500);
  });

  it('refuses a no-placeholder expansion past the limit', async () => {
    writeCommand('notes', 'x'.repeat(100));
    const response = await expandCommand(
      expandRequest({ sessionId, name: 'notes', args: 'y'.repeat(99_899) }),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: 'Expanded prompt exceeds the 100000 character limit.',
    });
  });

  it('accepts expansions at exactly 100000 characters in both shapes', async () => {
    writeCommand('exact-sub', `$ARGUMENTS${'y'.repeat(90)}`);
    const sub = await expandCommand(
      expandRequest({ sessionId, name: 'exact-sub', args: 'a'.repeat(99_910) }),
    );
    expect(sub.status).toBe(200);
    const subBody = (await sub.json()) as { prompt: string };
    expect(subBody.prompt).toHaveLength(100_000);

    writeCommand('exact-append', 'z'.repeat(100));
    const appended = await expandCommand(
      expandRequest({ sessionId, name: 'exact-append', args: 'b'.repeat(99_898) }),
    );
    expect(appended.status).toBe(200);
    const appendedBody = (await appended.json()) as { prompt: string };
    expect(appendedBody.prompt).toHaveLength(100_000);

    const empty = await expandCommand(expandRequest({ sessionId, name: 'exact-sub', args: '' }));
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toEqual({ prompt: 'y'.repeat(90) });
  });

  it('fails cleanly when the command was removed after the palette loaded', async () => {
    writeCommand('deploy', 'Deploy body.');
    const removed = path.join(workspace, '.forge', 'commands', 'deploy.md');
    fs.rmSync(removed);
    const response = await expandCommand(expandRequest({ sessionId, name: 'deploy', args: '' }));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('Unknown custom command /deploy'),
    });
  });

  it('scopes commands to the session workspace', async () => {
    const otherSession = getStore().createSession().id;
    const otherWorkspace = getWorkspacePath(otherSession);
    const otherDir = path.join(otherWorkspace, '.forge', 'commands');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, 'secret-cmd.md'),
      '---\ndescription: Other workspace\n---\n\nOTHER_BODY\n',
      'utf8',
    );

    const list = await listCommands(listRequest(sessionId));
    const listBody = (await list.json()) as { commands: unknown[] };
    expect(listBody.commands).toEqual([]);

    const expand = await expandCommand(expandRequest({ sessionId, name: 'secret-cmd', args: '' }));
    expect(expand.status).toBe(404);
    expect(JSON.stringify(await expand.clone().json())).not.toContain('OTHER_BODY');
  });
});

describe('custom slash command expand validation (hostile input)', () => {
  it('does not surface an unrelated discovery error for a substring name', async () => {
    // A regular file at .forge makes discovery fail with a
    // ".forge: commands path is not a directory." error; invoking
    // /commands must not pick that up just because the name appears in it.
    fs.writeFileSync(path.join(workspace, '.forge'), 'not a directory', 'utf8');
    const response = await expandCommand(expandRequest({ sessionId, name: 'commands', args: '' }));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: 'Unknown custom command /commands. It may have been removed or become invalid.',
    });
  });

  it('rejects traversal and non-string payloads without touching the filesystem', async () => {
    for (const name of ['../deploy', '..%2fdeploy', 'deploy/../../etc', '', 'DEPLOY', 'a b']) {
      const response = await expandCommand(expandRequest({ sessionId, name, args: 'x' }));
      expect(response.status).toBe(404);
    }
    const nonStringName = await expandCommand(expandRequest({ sessionId, name: 42, args: 'x' }));
    expect(nonStringName.status).toBe(400);
    const nonStringArgs = await expandCommand(
      expandRequest({ sessionId, name: 'deploy', args: { nested: true } }),
    );
    expect(nonStringArgs.status).toBe(400);
    const noBody = await expandCommand(
      new Request('http://localhost:3000/api/workspace/slash-commands/expand', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      }),
    );
    expect(noBody.status).toBe(400);
  });
});
