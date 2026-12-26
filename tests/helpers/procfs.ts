import fs from 'node:fs';

/**
 * True only when /proc/self/fd is actually readable on this host: opening
 * a descriptor and readlink-ing it is the same proof the skill loader
 * relies on, so the check cannot drift from the capability it gates.
 */
export function hasReadableProcfs(): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync('.', fs.constants.O_RDONLY);
    fs.readlinkSync(`/proc/self/fd/${fd}`);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close of the probe descriptor.
      }
    }
  }
}

export const procfsAvailable = hasReadableProcfs();
