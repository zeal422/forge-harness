import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  assertSqliteTransactionSupport,
  assertSupportedRuntime,
  isSupportedNodeVersion,
  SUPPORTED_NODE_RANGE,
} from '@/lib/runtime-support';

describe('isSupportedNodeVersion', () => {
  it.each([
    ['v22.13.0', false],
    ['v22.15.1', false],
    ['v22.16.0', true],
    ['v22.20.0', true],
    ['v23.0.0', false],
    ['v23.11.1', false],
    ['v24.0.0', true],
    ['v24.5.0', true],
    ['v25.0.0', true],
    ['v26.15.0', true],
    ['v21.9.0', false],
    ['22.16.0', true],
    ['not-a-version', false],
    ['', false],
    ['v22.x', false],
  ])('isSupportedNodeVersion(%j) === %j', (version, expected) => {
    expect(isSupportedNodeVersion(version)).toBe(expected);
  });

  it('matches the engines range declared in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toBe(SUPPORTED_NODE_RANGE);
  });
});

describe('assertSqliteTransactionSupport', () => {
  it('accepts a real DatabaseSync handle', () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(() => assertSqliteTransactionSupport(db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('throws when isTransaction is missing or non-boolean', () => {
    expect(() => assertSqliteTransactionSupport({})).toThrow(/isTransaction/);
    expect(() => assertSqliteTransactionSupport({ isTransaction: 'yes' })).toThrow(/isTransaction/);
    expect(() => assertSqliteTransactionSupport({ isTransaction: 0 })).toThrow(/isTransaction/);
  });
});

describe('assertSupportedRuntime', () => {
  it('throws with an actionable message for Node 23', () => {
    expect(() => assertSupportedRuntime('v23.11.1')).toThrow(/Unsupported Node\.js runtime/);
    expect(() => assertSupportedRuntime('v23.11.1')).toThrow(/22\.16/);
  });

  it('accepts supported versions and rejects unsupported ones without a db', () => {
    expect(() => assertSupportedRuntime('v22.16.0')).not.toThrow();
    expect(() => assertSupportedRuntime('v24.0.0')).not.toThrow();
    expect(() => assertSupportedRuntime('v22.13.0')).toThrow(/Unsupported/);
    expect(() => assertSupportedRuntime('garbage')).toThrow(/Unsupported/);
  });

  it('checks the sqlite handle when one is provided', () => {
    expect(() => assertSupportedRuntime('v24.0.0', {})).toThrow(/isTransaction/);
    expect(() => assertSupportedRuntime('v24.0.0', { isTransaction: false })).not.toThrow();
  });
});
