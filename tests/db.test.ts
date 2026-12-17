import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore, getStore, resetStoreForTests, resolveDataDir } from '@/lib/db';

let store: HarnessStore;
let dbPath: string;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-db-'));
  dbPath = path.join(dir, 'test.db');
  store = new HarnessStore(dbPath);
});

afterEach(() => {
  store.close();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});

describe('HarnessStore', () => {
  it('creates, updates and deletes sessions', () => {
    const session = store.createSession({ title: 'First', model: 'glm-4-plus' });
    expect(session.title).toBe('First');
    expect(session.messages).toEqual([]);

    const updated = store.updateSession(session.id, { title: 'Renamed', status: 'error' });
    expect(updated).toMatchObject({ title: 'Renamed', status: 'error' });

    expect(store.deleteSession(session.id)).toBe(true);
    expect(store.getSession(session.id)).toBeNull();
    expect(store.deleteSession(session.id)).toBe(false);
  });

  it('derives a title from the first user message', () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'Build a REST API with tests');
    expect(store.getSession(session.id)!.title).toBe('Build a REST API with tests');
  });

  it('stores session-scoped permission rules', () => {
    const session = store.createSession();
    const rule = store.addPermissionRule({
      tool: 'bash',
      pattern: 'git *',
      effect: 'allow',
      scope: 'session',
      sessionId: session.id,
    });
    expect(rule.scope).toBe('session');
    expect(rule.sessionId).toBe(session.id);
    expect(store.listPermissionRules(session.id)).toHaveLength(1);
  });

  it('deletes session-scoped permission rules with the session', () => {
    const session = store.createSession();
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'git *',
      effect: 'allow',
      scope: 'session',
      sessionId: session.id,
    });
    store.addPermissionRule({ tool: 'bash', pattern: 'ls *', effect: 'allow', scope: 'project' });
    // Session listing includes project rules plus this session's rules.
    expect(store.listPermissionRules(session.id)).toHaveLength(2);
    expect(store.deleteSession(session.id)).toBe(true);
    // Only the project rule remains; the session-scoped one is gone.
    expect(store.listPermissionRules(session.id)).toHaveLength(1);
    expect(store.listPermissionRules()).toHaveLength(1);
    expect(store.listPermissionRules()[0]!.pattern).toBe('ls *');
  });

  it('sweeps expired OAuth flows on the periodic timer', () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sweep-'));
    const sweepStore = new HarnessStore(path.join(dir, 'sweep.db'));
    try {
      sweepStore.setPendingOAuthFlow({
        state: 'stale-state',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost/cb',
        createdAt: Date.now() - 11 * 60 * 1000,
      });
      // One sweep interval later the expired flow is gone from the table.
      vi.advanceTimersByTime(5 * 60 * 1000);
      expect(sweepStore.getPendingOAuthFlow('stale-state')).toBeNull();
    } finally {
      sweepStore.close();
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores messages and nested tool calls', () => {
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'assistant', 'working');
    const tool = store.addToolCall({
      sessionId: session.id,
      messageId: message.id,
      tool: 'bash',
      args: { command: 'echo hi' },
    });
    store.updateToolCall(tool.id, {
      status: 'success',
      result: 'hi',
      data: { exitCode: 0 },
      durationMs: 12,
    });

    const detail = store.getSession(session.id)!;
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]!.toolCalls).toHaveLength(1);
    expect(detail.messages[0]!.toolCalls[0]).toMatchObject({
      tool: 'bash',
      status: 'success',
      result: 'hi',
      durationMs: 12,
    });
    expect((detail.messages[0]!.toolCalls[0]!.data as { exitCode: number }).exitCode).toBe(0);
  });

  it('persists todos and accumulates stats', () => {
    const session = store.createSession();
    store.setTodos(session.id, [{ id: 't1', content: 'task', status: 'pending' }]);
    store.mergeStats(session.id, { promptTokens: 10, completionTokens: 5, toolCalls: 1, turns: 1 });
    store.mergeStats(session.id, { promptTokens: 7, completionTokens: 3, toolCalls: 1, turns: 1 });

    const detail = store.getSession(session.id)!;
    expect(detail.todos[0]?.content).toBe('task');
    expect(detail.stats).toMatchObject({
      promptTokens: 17,
      completionTokens: 8,
      totalTokens: 0,
      toolCalls: 2,
      turns: 2,
    });
  });

  it('marks stale runs and tools as interrupted on boot', () => {
    const session = store.createSession();
    store.updateSession(session.id, { status: 'running' });
    const message = store.appendMessage(session.id, 'assistant', '');
    store.addToolCall({
      sessionId: session.id,
      messageId: message.id,
      tool: 'bash',
      args: {},
      status: 'running',
    });

    const reopened = new HarnessStore(dbPath);
    reopened.cleanupStale();
    const detail = reopened.getSession(session.id)!;
    expect(detail.status).toBe('error');
    expect(detail.messages[0]!.toolCalls[0]!.status).toBe('interrupted');
    reopened.close();
  });

  it('claims a session for one run only until released', () => {
    const session = store.createSession();
    expect(
      store.claimSessionRun(
        session.id,
        { model: 'claimed-model', systemPrompt: 'prompt' },
        'run-1',
      ),
    ).toBe(true);
    const claimed = store.getSession(session.id)!;
    expect(claimed.status).toBe('running');
    expect(claimed.model).toBe('claimed-model');
    expect(claimed.systemPrompt).toBe('prompt');
    expect(store.claimSessionRun(session.id, {}, 'run-2')).toBe(false);
    store.updateSession(session.id, { status: 'idle' });
    expect(store.claimSessionRun(session.id, {}, 'run-2')).toBe(true);
    expect(store.claimSessionRun('missing-session', {}, 'run-3')).toBe(false);
  });

  it('releaseSessionRun only releases for the owning run', () => {
    const session = store.createSession();
    expect(store.claimSessionRun(session.id, {}, 'run-1')).toBe(true);
    expect(store.releaseSessionRun(session.id, 'run-2', 'idle')).toBe(false);
    expect(store.getSession(session.id)!.status).toBe('running');
    expect(store.claimSessionRun(session.id, {}, 'run-2')).toBe(false);
    expect(store.releaseSessionRun(session.id, 'run-1', 'idle')).toBe(true);
    expect(store.getSession(session.id)!.status).toBe('idle');
    expect(store.releaseSessionRun('missing-session', 'run-1', 'idle')).toBe(false);
  });

  it('markSessionErrorIfUnchanged only marks when updatedAt still matches', () => {
    const session = store.createSession();
    expect(store.claimSessionRun(session.id, {}, 'run-1')).toBe(true);
    expect(store.markSessionErrorIfUnchanged(session.id, '1970-01-01T00:00:00.000Z')).toBe(false);
    expect(store.getSession(session.id)!.status).toBe('running');
    const observed = store.getSession(session.id)!.updatedAt;
    expect(store.markSessionErrorIfUnchanged(session.id, observed)).toBe(true);
    const marked = store.getSession(session.id)!;
    expect(marked.status).toBe('error');
    expect(store.markSessionErrorIfUnchanged(session.id, marked.updatedAt)).toBe(false);
  });

  it('cleanupStale preserves fresh owned claims and clears expired ones', () => {
    const session = store.createSession();
    expect(store.claimSessionRun(session.id, {}, 'run-1')).toBe(true);
    store.cleanupStale();
    expect(store.getSession(session.id)!.status).toBe('running');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 301_000);
      store.cleanupStale();
      expect(store.getSession(session.id)!.status).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes expired oauth flows during stale cleanup', () => {
    store.setPendingOAuthFlow({
      state: 'fresh',
      providerId: 'anthropic',
      codeVerifier: 'verifier',
      redirectUri: 'http://localhost:3000/api/providers/anthropic/oauth/callback',
      createdAt: Date.now(),
    });
    store.setPendingOAuthFlow({
      state: 'stale',
      providerId: 'anthropic',
      codeVerifier: 'verifier',
      redirectUri: 'http://localhost:3000/api/providers/anthropic/oauth/callback',
      createdAt: Date.now() - 11 * 60 * 1000,
    });
    store.cleanupStale();
    expect(store.getPendingOAuthFlow('fresh')).not.toBeNull();
    expect(store.getPendingOAuthFlow('stale')).toBeNull();
  });

  it('attaches orphan tool calls to the latest message on reload', () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'hello');
    store.appendMessage(session.id, 'assistant', 'working on it');
    // Simulate a crash between creating the tool call and linking it.
    store.addToolCall({ sessionId: session.id, messageId: null, tool: 'bash', args: {} });
    const detail = store.getSession(session.id)!;
    const assistant = detail.messages.at(-1)!;
    expect(assistant.role).toBe('assistant');
    expect(assistant.toolCalls).toHaveLength(1);
    expect(assistant.toolCalls[0]!.tool).toBe('bash');
  });

  it('never attaches orphan tool calls to a user message', () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'only a prompt');
    store.addToolCall({ sessionId: session.id, messageId: null, tool: 'bash', args: {} });
    const noAssistant = store.getSession(session.id)!;
    expect(noAssistant.messages[0]!.toolCalls).toHaveLength(0);
    // With an earlier assistant present, orphans land there even when a
    // later user message is the last row.
    const second = store.createSession();
    store.appendMessage(second.id, 'assistant', 'earlier work');
    store.appendMessage(second.id, 'user', 'follow-up');
    store.addToolCall({ sessionId: second.id, messageId: null, tool: 'bash', args: {} });
    const detail = store.getSession(second.id)!;
    expect(detail.messages[0]!.toolCalls).toHaveLength(1);
    expect(detail.messages[1]!.toolCalls).toHaveLength(0);
  });

  it('drops orphan tool calls on rewind instead of reattaching them to the anchor', () => {
    const session = store.createSession();
    const anchor = store.appendMessage(session.id, 'user', 'anchor');
    store.appendMessage(session.id, 'assistant', 'dropped work');
    const orphan = store.addToolCall({
      sessionId: session.id,
      messageId: null,
      tool: 'bash',
      args: {},
      status: 'success',
    });
    store.updateToolCall(orphan.id, { result: 'dropped output' });
    const result = store.truncateMessagesFrom(session.id, anchor.id);
    expect(result.toolCalls).toBe(1);
    expect(store.getToolCall(orphan.id)).toBeNull();
    const detail = store.getSession(session.id)!;
    expect(detail.messages.map((message) => message.content)).toEqual(['anchor']);
    expect(detail.messages[0]!.toolCalls).toHaveLength(0);
  });

  it('gives duplicate provider tool-call ids their own rows', () => {
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'assistant', 'working');
    const first = store.addToolCall({
      sessionId: session.id,
      messageId: message.id,
      id: 'dup-call',
      tool: 'bash',
      args: { command: 'one' },
    });
    const second = store.addToolCall({
      sessionId: session.id,
      messageId: message.id,
      id: 'dup-call',
      tool: 'bash',
      args: { command: 'two' },
    });
    expect(first.id).toBe('dup-call');
    expect(second.id).not.toBe(first.id);
    store.updateToolCall(second.id, { status: 'success', result: 'second result' });
    expect(store.getToolCall(first.id)).toMatchObject({
      args: { command: 'one' },
      result: null,
    });
    expect(store.getToolCall(second.id)).toMatchObject({
      args: { command: 'two' },
      result: 'second result',
    });
  });

  it('clamps invalid listSessions limits instead of returning unlimited rows', () => {
    store.createSession({ title: 'one' });
    store.createSession({ title: 'two' });
    store.createSession({ title: 'three' });
    expect(store.listSessions(2)).toHaveLength(2);
    expect(store.listSessions(-1)).toHaveLength(3);
    expect(store.listSessions(Number.NaN)).toHaveLength(3);
  });

  it('updates message rows and tool call linkage', () => {
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'assistant', 'draft');
    store.updateMessage(message.id, { content: 'final', meta: { model: 'm1' } });
    const tool = store.addToolCall({
      sessionId: session.id,
      messageId: null,
      tool: 'read_file',
      args: { path: 'a' },
    });
    store.updateToolCall(tool.id, { messageId: message.id, status: 'success', result: 'ok' });
    const detail = store.getSession(session.id)!;
    expect(detail.messages[0]!.content).toBe('final');
    expect(detail.messages[0]!.meta).toMatchObject({ model: 'm1' });
    expect(detail.messages[0]!.toolCalls[0]!.messageId).toBe(message.id);
    expect(store.getToolCall(tool.id)!.status).toBe('success');
    expect(store.updateMessage('missing', { content: 'x' })).toBeNull();
    expect(store.updateToolCall('missing', { status: 'success' })).toBeNull();
  });

  it('lists sessions newest-first with counts', async () => {
    const a = store.createSession({ title: 'A' });
    // ISO timestamps have ms precision; sleep so update timestamps differ
    // deterministically instead of relying on same-ms tie-breaking.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const b = store.createSession({ title: 'B' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    store.appendMessage(a.id, 'user', 'hi');
    const sessions = store.listSessions();
    expect(sessions[0]!.id).toBe(a.id);
    expect(sessions[1]!.id).toBe(b.id);
    expect(sessions.find((item) => item.id === a.id)!.messageCount).toBe(1);
  });

  it('supports partial patches and fallbacks', () => {
    const session = store.createSession();
    expect(store.updateSession('missing-session', { title: 'x' })).toBeNull();
    store.updateSession(session.id, { systemPrompt: 'custom prompt' });
    expect(store.getSession(session.id)!.systemPrompt).toBe('custom prompt');

    const message = store.appendMessage(session.id, 'assistant', 'draft');
    store.updateMessage(message.id, { content: 'content-only' });
    expect(store.getSession(session.id)!.messages[0]!.content).toBe('content-only');
    store.updateMessage(message.id, { meta: { model: 'meta-only' } });
    const detail = store.getSession(session.id)!;
    expect(detail.messages[0]!.content).toBe('content-only');
    expect(detail.messages[0]!.meta.model).toBe('meta-only');

    const tool = store.addToolCall({ sessionId: session.id, messageId: message.id, tool: 'bash' });
    expect(tool.args).toEqual({});
    store.updateToolCall(tool.id, { result: 'done' });
    expect(store.getToolCall(tool.id)).toMatchObject({ status: 'running', result: 'done' });

    store.setTodos('missing-session', []);
    store.mergeStats(session.id, {});
    const stats = store.getSession(session.id)!.stats;
    expect(stats).toMatchObject({ promptTokens: 0, completionTokens: 0, toolCalls: 0, turns: 0 });
  });

  it('survives corrupted stats payloads', () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'hello');
    const raw = store.getSession(session.id)!;
    expect(raw.stats).toBeDefined();
    // Corrupt the stored JSON directly to exercise the parser fallback.
    store['db']
      .prepare('UPDATE sessions SET stats_json = ? WHERE id = ?')
      .run('not-json{', session.id);
    const detail = store.getSession(session.id)!;
    expect(detail.stats.totalTokens).toBe(0);
  });

  it('cascades deletes to messages and tool calls', () => {
    const session = store.createSession();
    const message = store.appendMessage(session.id, 'user', 'hello');
    store.addToolCall({ sessionId: session.id, messageId: message.id, tool: 'bash', args: {} });
    store.deleteSession(session.id);
    expect(store.getSession(session.id)).toBeNull();
    expect(store.listSessions()).toHaveLength(0);
  });
});

describe('HarnessStore permission rules', () => {
  it('adds, dedupes and lists project rules', () => {
    const first = store.addPermissionRule({
      tool: 'bash',
      pattern: 'git status*',
      effect: 'allow',
    });
    expect(first).toMatchObject({
      tool: 'bash',
      pattern: 'git status*',
      effect: 'allow',
      scope: 'project',
      sessionId: null,
    });

    const duplicate = store.addPermissionRule({
      tool: 'bash',
      pattern: 'git status*',
      effect: 'allow',
    });
    expect(duplicate.id).toBe(first.id);
    expect(store.listPermissionRules()).toHaveLength(1);

    store.addPermissionRule({ tool: 'fetch_url', pattern: '', effect: 'deny' });
    const rules = store.listPermissionRules();
    expect(rules).toHaveLength(2);
    expect(rules.map((rule) => rule.tool)).toEqual(['bash', 'fetch_url']);
  });

  it('separates session-scoped rules from project rules', () => {
    const sessionA = store.createSession();
    const sessionB = store.createSession();
    store.addPermissionRule({ tool: 'bash', pattern: 'npm*', effect: 'allow' });
    store.addPermissionRule({
      tool: 'write_file',
      pattern: 'docs/**',
      effect: 'allow',
      scope: 'session',
      sessionId: sessionA.id,
    });

    expect(store.listPermissionRules()).toHaveLength(1);
    const forA = store.listPermissionRules(sessionA.id);
    expect(forA).toHaveLength(2);
    const forB = store.listPermissionRules(sessionB.id);
    expect(forB).toHaveLength(1);
    expect(forB[0]!.pattern).toBe('npm*');
  });

  describe('compactSession', () => {
    it('refuses to compact while the session is running', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'original prompt');
      for (let index = 0; index < 6; index += 1) {
        store.appendMessage(session.id, 'user', `old-${index}`);
      }
      expect(store.claimSessionRun(session.id, {}, 'owner-1')).toBe(true);
      const blocked = store.compactSession(session.id, { keep: 3, summary: 'should not land' });
      expect(blocked.compacted).toBe(false);
      expect(store.getSession(session.id)!.messages).toHaveLength(7);
      store.releaseSessionRun(session.id, 'owner-1', 'idle');
      const allowed = store.compactSession(session.id, { keep: 3, summary: 'now it lands' });
      expect(allowed.compacted).toBe(true);
    });

    it('refuses a stale compaction boundary instead of clamping it', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'original prompt');
      for (let index = 0; index < 15; index += 1) {
        store.appendMessage(session.id, 'user', `old-${index}`);
      }
      const before = store.getSession(session.id)!.messages;
      const first = store.compactSession(session.id, {
        keep: 12,
        cutIndex: 4,
        expectedTailId: before[4]!.id,
        summary: 'first summary',
      });
      expect(first.compacted).toBe(true);
      const afterFirst = store.getSession(session.id)!.messages;
      expect(afterFirst).toHaveLength(14);
      // A concurrent second request replays the same boundary: the tail
      // row at that index is no longer the summarized snapshot's row.
      const replay = store.compactSession(session.id, {
        keep: 12,
        cutIndex: 4,
        expectedTailId: before[4]!.id,
        summary: 'stale summary',
      });
      expect(replay.compacted).toBe(false);
      expect(replay.stale).toBe(true);
      const intact = store.getSession(session.id)!.messages;
      expect(intact.map((message) => message.id)).toEqual(afterFirst.map((message) => message.id));
    });

    it('reports a deleted session as missing instead of a stale boundary', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'original prompt');
      for (let index = 0; index < 15; index += 1) {
        store.appendMessage(session.id, 'user', `old-${index}`);
      }
      const before = store.getSession(session.id)!.messages;
      expect(store.deleteSession(session.id)).toBe(true);
      const result = store.compactSession(session.id, {
        keep: 12,
        cutIndex: 4,
        expectedTailId: before[4]!.id,
        summary: 'gone summary',
      });
      expect(result.compacted).toBe(false);
      expect(result.stale).toBeUndefined();
    });

    it('keeps the first message and the newest tail, storing the summary between them', () => {
      const session = store.createSession();
      const first = store.appendMessage(session.id, 'user', 'original prompt');
      const dropped: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        dropped.push(store.appendMessage(session.id, 'user', `old-${index}`).id);
      }
      for (const id of dropped.slice(0, 3)) {
        store.addToolCall({ sessionId: session.id, messageId: id, tool: 'bash', args: {} });
      }
      const tail = ['tail-0', 'tail-1', 'tail-2'].map(
        (content) => store.appendMessage(session.id, 'user', content).id,
      );

      const result = store.compactSession(session.id, { keep: 3, summary: 'dropped work summary' });
      expect(result).toMatchObject({
        compacted: true,
        droppedMessages: 6,
        droppedToolCalls: 3,
      });

      const messages = store.getSession(session.id)!.messages;
      expect(messages.map((message) => message.content)).toEqual([
        'original prompt',
        'dropped work summary',
        'tail-0',
        'tail-1',
        'tail-2',
      ]);
      expect(messages[0]!.id).toBe(first.id);
      // The kept tail's tool calls survive.
      const tailTools = store
        .getSession(session.id)!
        .messages.filter((message) => tail.includes(message.id));
      expect(tailTools).toHaveLength(3);
    });

    it('returns compacted: false when there is nothing to drop', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'only prompt');
      store.appendMessage(session.id, 'assistant', 'answer');
      const result = store.compactSession(session.id, { keep: 12, summary: 'unused' });
      expect(result.compacted).toBe(false);
      expect(result.droppedMessages).toBe(0);
      expect(store.getSession(session.id)!.messages).toHaveLength(2);
    });

    it('drops orphan tool calls with the summarized window', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'original prompt');
      store.appendMessage(session.id, 'assistant', 'dropped work');
      store.appendMessage(session.id, 'user', 'still dropped');
      store.appendMessage(session.id, 'assistant', 'kept tail');
      const orphan = store.addToolCall({
        sessionId: session.id,
        messageId: null,
        tool: 'bash',
        args: {},
        status: 'success',
      });
      store.updateToolCall(orphan.id, { result: 'orphan output' });
      const result = store.compactSession(session.id, { keep: 1, summary: 'summary' });
      expect(result.compacted).toBe(true);
      expect(store.getToolCall(orphan.id)).toBeNull();
      const detail = store.getSession(session.id)!;
      for (const message of detail.messages) {
        expect(message.toolCalls.map((call) => call.id)).not.toContain(orphan.id);
      }
    });

    it('refuses non-finite compaction windows without throwing', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'prompt');
      store.appendMessage(session.id, 'assistant', 'answer');
      store.appendMessage(session.id, 'user', 'next');
      const result = store.compactSession(session.id, { keep: Number.NaN, summary: 'unused' });
      expect(result.compacted).toBe(false);
      expect(store.getSession(session.id)!.messages).toHaveLength(3);
    });

    it('handles keep: 0 by keeping only the first message', () => {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'prompt');
      store.appendMessage(session.id, 'user', 'second');
      store.appendMessage(session.id, 'assistant', 'third');
      const result = store.compactSession(session.id, { keep: 0, summary: 'all summarized' });
      expect(result.compacted).toBe(true);
      expect(result.droppedMessages).toBe(2);
      const messages = store.getSession(session.id)!.messages;
      expect(messages.map((message) => message.content)).toEqual(['prompt', 'all summarized']);
    });
  });

  it('deletes rules by id', () => {
    const rule = store.addPermissionRule({ tool: 'bash', pattern: '', effect: 'allow' });
    expect(store.deletePermissionRule(rule.id)).toBe(true);
    expect(store.listPermissionRules()).toHaveLength(0);
    expect(store.deletePermissionRule(rule.id)).toBe(false);
  });
});

describe('store singleton reset', () => {
  it('closes the abandoned store instead of leaking its connection and sweeper', () => {
    // Resetting with no store in flight must be a no-op, not a crash.
    expect(() => resetStoreForTests()).not.toThrow();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reset-'));
    const previous = process.env.HARNESS_DATA;
    process.env.HARNESS_DATA = dir;
    try {
      const first = getStore();
      const closeSpy = vi.spyOn(first, 'close');
      first.createSession({ title: 'leak probe' });
      resetStoreForTests();
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // A clean close of the last connection checkpoints and removes the WAL
      // side files; their absence proves the old handle no longer holds locks.
      expect(fs.existsSync(path.join(dir, 'harness.db-wal'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'harness.db-shm'))).toBe(false);

      const second = getStore();
      expect(second).not.toBe(first);
      // Reopening the same file after the clean close sees the checkpointed
      // row: the old connection really was closed, not left half-alive.
      expect(second.listSessions().map((session) => session.title)).toEqual(['leak probe']);
      resetStoreForTests();
    } finally {
      process.env.HARNESS_DATA = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tolerates closing the same store twice', () => {
    store.close();
    expect(() => store.close()).not.toThrow();
  });
});

describe('resolveDataDir deployment defaults', () => {
  const KEYS = ['VERCEL', 'VERCEL_ENV', 'HARNESS_DATA', 'HARNESS_DB', 'TMPDIR'] as const;

  function withEnv(
    overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>,
    fn: () => void,
  ): void {
    const saved = KEYS.map((key) => ({
      key,
      value: process.env[key],
      present: key in process.env,
    }));
    try {
      for (const key of KEYS) {
        const next = overrides[key];
        if (next === undefined) delete process.env[key];
        else process.env[key] = next;
      }
      fn();
    } finally {
      for (const { key, value, present } of saved) {
        if (present) process.env[key] = value;
        else delete process.env[key];
      }
    }
  }

  it('uses the tmpdir root under the Vercel predicate', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-resolve-'));
    try {
      withEnv(
        {
          VERCEL: '1',
          VERCEL_ENV: 'production',
          HARNESS_DATA: undefined,
          HARNESS_DB: undefined,
          TMPDIR: tmpRoot,
        },
        () => {
          expect(resolveDataDir()).toBe(path.join(tmpRoot, 'forge-data'));
        },
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prefers an explicit HARNESS_DATA over the Vercel default', () => {
    withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        HARNESS_DATA: '/explicit/data',
        HARNESS_DB: undefined,
        TMPDIR: undefined,
      },
      () => {
        expect(resolveDataDir()).toBe('/explicit/data');
      },
    );
  });

  it('keeps the cwd default locally and under vercel dev', () => {
    withEnv(
      {
        VERCEL: undefined,
        VERCEL_ENV: undefined,
        HARNESS_DATA: undefined,
        HARNESS_DB: undefined,
        TMPDIR: undefined,
      },
      () => {
        expect(resolveDataDir()).toBe(path.join(process.cwd(), 'data'));
      },
    );
    withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'development',
        HARNESS_DATA: undefined,
        HARNESS_DB: undefined,
        TMPDIR: undefined,
      },
      () => {
        expect(resolveDataDir()).toBe(path.join(process.cwd(), 'data'));
      },
    );
  });

  it('boots a fresh store under the tmpdir root in Vercel mode', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-boot-'));
    try {
      withEnv(
        {
          VERCEL: '1',
          VERCEL_ENV: 'production',
          HARNESS_DATA: undefined,
          HARNESS_DB: undefined,
          TMPDIR: tmpRoot,
        },
        () => {
          resetStoreForTests();
          try {
            getStore();
            expect(fs.existsSync(path.join(tmpRoot, 'forge-data', 'harness.db'))).toBe(true);
          } finally {
            resetStoreForTests();
          }
        },
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('repository fallback arms', () => {
  it('returns null when updating a missing tool call', () => {
    expect(store.updateToolCall('missing-id', { status: 'running' })).toBeNull();
  });

  it('stores a null session id for a session-scoped rule without a session', () => {
    const rule = store.addPermissionRule({
      tool: 'bash',
      pattern: 'git *',
      effect: 'allow',
      scope: 'session',
    });
    expect(rule.sessionId).toBeNull();
  });

  it('does not derive a session title from a blank first user message', () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', '   ');
    expect(store.getSession(session.id)!.title).toBe('New session');
  });
});
