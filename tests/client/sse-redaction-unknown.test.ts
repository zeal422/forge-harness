import { describe, expect, it } from 'vitest';
import { createStreamIntakeState, sanitizeAgentEvent } from '@/lib/client/run-event-redaction';
import type { AgentEvent } from '@/lib/agent/types';

describe('sanitizeAgentEvent unknown event types', () => {
  it('shape-redacts an unknown payload instead of passing it through raw', () => {
    const intake = createStreamIntakeState();
    const event = {
      type: 'future_event_kind',
      payload: 'password=hunter2hunter2',
      nested: { password: 'hunter2hunter2', keep: 'benign' },
      list: ['token=abc123456789'],
    } as unknown as AgentEvent;
    const sanitized = sanitizeAgentEvent(event, intake);
    expect(sanitized).not.toBe(event);
    expect(sanitized.type).toBe('future_event_kind');
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('hunter2hunter2');
    expect(serialized).not.toContain('abc123456789');
    expect(serialized).toContain('[redacted]');
    expect(serialized).toContain('benign');
    // The caller's original object is left untouched.
    expect(JSON.stringify(event)).toContain('hunter2hunter2');
  });

  it('preserves benign unknown payloads structurally', () => {
    const intake = createStreamIntakeState();
    const event = {
      type: 'future_event_kind',
      payload: 'plain text',
      count: 3,
    } as unknown as AgentEvent;
    const sanitized = sanitizeAgentEvent(event, intake);
    expect(sanitized).toMatchObject({ type: 'future_event_kind', payload: 'plain text', count: 3 });
  });
});
