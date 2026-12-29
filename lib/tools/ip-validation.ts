import { isIP } from 'node:net';

/**
 * IP literal validation for the web tools: private-range checks for IPv4
 * answers and for IPv6 literals, including transition forms that embed an
 * IPv4 address in the last 32 bits.
 */

/** Expands an IPv6 literal (compressed or with a dotted tail) to eight groups. */
function parseIpv6Groups(address: string): number[] | null {
  const dottedMatch = address.match(/(\d+\.\d+\.\d+\.\d+)$/);
  const dottedTail = dottedMatch?.[1];
  let rest = address;
  let tailGroups: number[] = [];
  if (dottedTail !== undefined) {
    const [o0, o1, o2, o3] = dottedTail.split('.').map(Number);
    if (
      o0 === undefined ||
      o1 === undefined ||
      o2 === undefined ||
      o3 === undefined ||
      o0 > 255 ||
      o1 > 255 ||
      o2 > 255 ||
      o3 > 255
    ) {
      return null;
    }
    tailGroups = [o0 * 256 + o1, o2 * 256 + o3];
    // Drop the single separator colon before the dotted tail, but keep a
    // trailing `::` compression intact.
    const prefix = address.slice(0, address.length - dottedTail.length);
    rest = prefix.endsWith('::') ? prefix : prefix.replace(/:$/, '');
  }
  const halves = rest.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':').map((group) => parseInt(group, 16));
    return groups.some((group) => Number.isNaN(group) || group < 0 || group > 0xffff)
      ? null
      : groups;
  };
  // split always yields at least one element, and halves[1] exists when
  // length is 2, so both indexes are defined here.
  const head = parsePart(halves[0]!);
  const tail = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length - tailGroups.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  return [...head, ...Array(missing).fill(0), ...tail, ...tailGroups];
}

function ipv4FromGroups(first: number, second: number): string {
  return `${first >> 8}.${first & 0xff}.${second >> 8}.${second & 0xff}`;
}

function isPrivateIpv4(address: string): boolean {
  return (
    /^127\./.test(address) ||
    /^10\./.test(address) ||
    /^192\.168\./.test(address) ||
    /^169\.254\./.test(address) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address) ||
    address === '0.0.0.0'
  );
}

/**
 * The IPv4 address embedded in IPv6 transition forms whose last 32 bits are
 * a plain IPv4 address: IPv4-compatible ::/96 and well-known NAT64
 * 64:ff9b::/96. Returns null for other layouts.
 */
function embeddedIpv4(groups: number[] | null): string | null {
  if (groups === null || groups.length !== 8) return null;
  const compatible = groups.slice(0, 6).every((group) => group === 0);
  const nat64 =
    groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  if (!compatible && !nat64) return null;
  // Length is exactly 8 above, so both groups exist.
  return ipv4FromGroups(groups[6]!, groups[7]!);
}

function isLocalNat64Prefix(groups: number[] | null): boolean {
  // Only the local-use /48 translation prefix is excluded outright. The
  // well-known /96 prefix stays fetchable for public embedded addresses
  // because DNS64 networks synthesize exactly those addresses from public
  // IPv4 answers; private embedded addresses are refused below.
  return (
    groups !== null &&
    groups.length === 8 &&
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups[2] === 1
  );
}

/**
 * True for IPv6 literals that must not be fetched even though their text
 * does not look local: local-use NAT64 translation prefixes and transition
 * forms embedding a private IPv4 address.
 */
export function isBlockedIpv6Literal(hostname: string): boolean {
  const groups = parseIpv6Groups(hostname);
  const embedded = embeddedIpv4(groups);
  return isLocalNat64Prefix(groups) || (embedded !== null && isPrivateIpv4(embedded));
}

export function isPrivateIpAddress(rawAddress: string): boolean {
  const address = rawAddress.toLowerCase().replace(/^\[|\]$/g, '');
  if (address.startsWith('::ffff:')) return true;
  if (isIP(address) === 4) {
    return isPrivateIpv4(address);
  }
  return (
    address === '::' ||
    address === '::1' ||
    address.startsWith('fe') ||
    address.startsWith('fc') ||
    address.startsWith('fd') ||
    isBlockedIpv6Literal(address)
  );
}
