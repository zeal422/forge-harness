import { describe, expect, it } from 'vitest';
import { isPrivateIpAddress } from '@/lib/tools/ip-validation';

describe('IPv6 dotted-tail compression', () => {
  it('keeps a trailing :: compression before the dotted tail (::/96 form)', () => {
    // Prefix before the dotted tail is exactly '::', exercising the
    // endsWith('::') keep-intact path in parseIpv6Groups.
    expect(isPrivateIpAddress('::127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('::10.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('::8.8.8.8')).toBe(false);
  });

  it('parses the mapped ::ffff: dotted form through the single-colon drop', () => {
    expect(isPrivateIpAddress('::ffff:127.0.0.1')).toBe(true);
    // The mapped range is blocked as a transition form regardless of the
    // embedded address.
    expect(isPrivateIpAddress('::ffff:8.8.8.8')).toBe(true);
  });
});

describe('IPv6 dotted-tail single-colon drop', () => {
  it('parses a full-form IPv6 address with a dotted tail', async () => {
    const { isBlockedIpv6Literal } = await import('@/lib/tools/ip-validation');
    expect(isBlockedIpv6Literal('1:2:3:4:5:6:127.0.0.1')).toBe(false);
    expect(isPrivateIpAddress('1:2:3:4:5:6:127.0.0.1')).toBe(false);
    expect(isBlockedIpv6Literal('::ffff:127.0.0.1')).toBe(false);
  });
});
