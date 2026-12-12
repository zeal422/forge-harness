import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneOutputLogs } from '@/lib/tools/bash-run';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outputs-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function log(name: string, size: number, ageSeconds: number): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'x'.repeat(size));
  const stamp = new Date(Date.now() - ageSeconds * 1000);
  fs.utimesSync(file, stamp, stamp);
}

describe('bash output retention', () => {
  it('keeps the newest files within the count budget', () => {
    log('bash-1.log', 10, 50);
    log('bash-2.log', 10, 40);
    log('bash-3.log', 10, 30);
    log('bash-4.log', 10, 20);
    log('notes.txt', 10, 10);

    pruneOutputLogs(dir, { maxFiles: 2 });

    expect(fs.readdirSync(dir).sort()).toEqual(['bash-3.log', 'bash-4.log', 'notes.txt']);
  });

  it('enforces the total byte budget', () => {
    log('bash-old.log', 60, 30);
    log('bash-new.log', 60, 10);

    pruneOutputLogs(dir, { maxFiles: 10, maxBytes: 100 });

    expect(fs.readdirSync(dir)).toEqual(['bash-new.log']);
  });

  it('ignores directories and missing folders', () => {
    fs.mkdirSync(path.join(dir, 'bash-dir.log'));
    expect(() => pruneOutputLogs(path.join(dir, 'missing'))).not.toThrow();
    expect(fs.existsSync(path.join(dir, 'bash-dir.log'))).toBe(true);
  });
});
