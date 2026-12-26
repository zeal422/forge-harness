/**
 * Bounded reads shared by global, nested, and rule instruction loading.
 * Global and root instruction reads stay platform-independent path reads.
 * Workspace-contained reads (nested files, rule files, and every
 * directory enumeration for them) are descriptor-bound instead: the
 * opened descriptor must link exactly to its expected canonical path
 * through readable /proc/self/fd, and anything unprovable fails closed
 * as `unverified` before any byte or entry is read. That mirrors runtime
 * skills and custom commands; Node has no portable descriptor-to-path
 * binding without procfs, so pathname rechecks alone cannot prove which
 * file a swapped open actually bound. Directory enumeration reads
 * through handles capped at the caller's budget plus one probe entry and
 * closes every handle on every path.
 */
import fs from 'node:fs';
import path from 'node:path';
import { closeGuarded, fdLinkPath, resolveLink } from './skill-walk';

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export type BoundedHeadRead =
  | { kind: 'ok'; text: string; byteLength: number; truncated: boolean }
  | { kind: 'missing' }
  | { kind: 'not-regular' }
  | { kind: 'outside' }
  | { kind: 'unverified' }
  | { kind: 'error'; message: string };

/**
 * Reads at most capBytes from one file with a byte-safe head cut. Every
 * read request stays within the cap, O_NONBLOCK keeps a FIFO from blocking
 * the open, and the fstat check rejects non-regular files. `followFinal`
 * permits a final-component symlink (the user-owned global dotfile case);
 * otherwise O_NOFOLLOW refuses the swap at open time.
 *
 * `expectedPath` binds the opened descriptor to one canonical workspace
 * path, verified after open and before any byte is read: the descriptor
 * link through readable /proc/self/fd must resolve exactly to it, a
 * mismatch is `outside`, and an unreadable descriptor link is
 * `unverified`. Reads without `expectedPath` (the global file) keep the
 * plain platform-independent behavior.
 */
export function readBoundedHeadFile(
  absolutePath: string,
  capBytes: number,
  options: { followFinal?: boolean; expectedPath?: string } = {},
): BoundedHeadRead {
  let fd: number;
  try {
    fd = fs.openSync(
      /*turbopackIgnore: true*/ absolutePath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (options.followFinal ? 0 : NO_FOLLOW),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', message: (error as Error).message };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { kind: 'not-regular' };
    if (options.expectedPath !== undefined) {
      const expected = options.expectedPath;
      const link = fdLinkPath(fd);
      if (link === null) return { kind: 'unverified' };
      if (resolveLink(link, path.dirname(expected)) !== expected) {
        return { kind: 'outside' };
      }
    }
    const readRange = (start: number, length: number): Buffer => {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
        if (read === 0) break;
        offset += read;
      }
      return buffer.subarray(0, offset);
    };
    let truncated = stat.size > capBytes;
    let buffer: Buffer;
    if (!truncated) {
      buffer = readRange(0, capBytes);
      // A file that grew past the cap after fstatSync must take the
      // truncation path instead of returning a partial read as whole.
      if (buffer.length === capBytes && readRange(capBytes, 1).length === 1) {
        truncated = true;
      }
    } else {
      buffer = readRange(0, capBytes);
      // A short read means the file shrank under the cap after the size
      // check, so the bytes just read are the whole current file.
      if (buffer.length < capBytes) truncated = false;
      else if (readRange(capBytes, 1).length === 0) truncated = false;
    }
    const text = truncated
      ? trimIncompleteUtf8Tail(buffer).toString('utf8')
      : buffer.toString('utf8');
    return { kind: 'ok', text, byteLength: buffer.length, truncated };
  } catch (error) {
    return { kind: 'error', message: (error as Error).message };
  } finally {
    closeGuarded(fd);
  }
}

/**
 * Drops only an incomplete trailing UTF-8 sequence from a truncated
 * buffer. Scans back over at most three continuation bytes to the lead
 * byte, derives its expected sequence length, and cuts from the lead
 * when fewer bytes than expected remain. Complete sequences (including
 * a literal U+FFFD, EF BF BD) are left untouched, unlike a post-decode
 * replacement-char strip which would eat legitimate characters.
 */
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  let leadIndex = buffer.length - 1;
  let continuations = 0;
  while (leadIndex >= 0 && continuations < 3 && (buffer[leadIndex]! & 0xc0) === 0x80) {
    leadIndex -= 1;
    continuations += 1;
  }
  if (leadIndex < 0) return buffer;
  const lead = buffer[leadIndex]!;
  let expected: number;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buffer.subarray(0, leadIndex);
  return buffer.length - leadIndex < expected ? buffer.subarray(0, leadIndex) : buffer;
}

export type DirEnumeration =
  | { kind: 'ok'; entries: fs.Dirent[]; truncated: boolean }
  | { kind: 'outside' }
  | { kind: 'unverified' }
  | { kind: 'error'; message: string };

function closeDirHandle(handle: fs.Dir): void {
  try {
    handle.closeSync();
  } catch {
    // Close guard: a close failure must not mask the listing result.
  }
}

function readBoundedEntries(
  handle: fs.Dir,
  limit: number,
): { entries: fs.Dirent[]; truncated: boolean } {
  const entries: fs.Dirent[] = [];
  for (;;) {
    const entry = handle.readSync();
    if (!entry) return { entries, truncated: false };
    entries.push(entry);
    if (entries.length > limit) return { entries, truncated: true };
  }
}

/**
 * Enumerates one directory through its opened descriptor, reading at
 * most `limit + 1` entries (the extra entry only proves overflow). The
 * directory descriptor must stat as a directory and its link through
 * readable /proc/self/fd must resolve exactly to `expectedDir`; entries
 * are then read through `/proc/self/fd/<fd>` so the listing cannot be
 * redirected by a path swap. A link mismatch is `outside`, an unreadable
 * link is `unverified`, and neither reads any entry, so no entry name
 * from an unproven directory can reach caller diagnostics. A null
 * `expectedDir` (the workspace root itself could not be resolved) still
 * opens the descriptor first: an open failure keeps the caller's
 * unreadable-directory diagnostic, and a successful open is `unverified`
 * without enumerating. Both handles close on every path.
 */
export function enumerateDirectoryBounded(
  dirAbs: string,
  expectedDir: string | null,
  limit: number,
): DirEnumeration {
  let fd: number;
  try {
    fd = fs.openSync(
      /*turbopackIgnore: true*/ dirAbs,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NONBLOCK | NO_FOLLOW,
    );
  } catch (error) {
    return { kind: 'error', message: (error as Error).message };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory()) return { kind: 'outside' };
    if (expectedDir === null) return { kind: 'unverified' };
    const link = fdLinkPath(fd);
    if (link === null) return { kind: 'unverified' };
    if (resolveLink(link, path.dirname(expectedDir)) !== expectedDir) {
      return { kind: 'outside' };
    }
    try {
      const handle = fs.opendirSync(`/proc/self/fd/${fd}`);
      try {
        return { kind: 'ok', ...readBoundedEntries(handle, limit) };
      } finally {
        closeDirHandle(handle);
      }
    } catch (error) {
      return { kind: 'error', message: (error as Error).message };
    }
  } catch (error) {
    return { kind: 'error', message: (error as Error).message };
  } finally {
    closeGuarded(fd);
  }
}
