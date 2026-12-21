import { describe, expect, it } from 'vitest';
import { maskUrlPasswords, redactDeep, redactText } from '@/lib/security/redact-shapes';
import { redactIncompleteCredentialTail as helper } from '@/lib/security/redact-incomplete-tail';
import { redactIncompleteCredentialTail } from '@/lib/security/redact';

const VECTORS: Array<[string, string]> = [
  ['', ''],
  ['note https://user:pass', 'note [redacted]'],
  ['note https://user:pass/path', 'note [redacted]'],
  ['http://localhost:3000', 'http://localhost:3000'],
  ['https://example.com:8080/path', 'https://example.com:8080/path'],
  ['https://example.com:8080', '[redacted]'],
  ['https://127.0.0.1:3000', 'https://127.0.0.1:3000'],
  ['visit http://localhost:3000.', 'visit http://localhost:3000.'],
  ['visit http://localhost:3000,', 'visit http://localhost:3000,'],
  ['visit http://localhost:3000;', 'visit http://localhost:3000;'],
  ['visit http://localhost:3000!', 'visit http://localhost:3000!'],
  ['visit http://localhost:3000?', 'visit http://localhost:3000?'],
  ['visit http://localhost:3000)', 'visit http://localhost:3000)'],
  ['visit http://localhost:3000]', 'visit http://localhost:3000]'],
  ['visit http://localhost:3000}', 'visit http://localhost:3000}'],
  ['visit http://localhost:3000>', 'visit http://localhost:3000>'],
  ['visit http://localhost:3000"', 'visit http://localhost:3000"'],
  ["visit http://localhost:3000'", "visit http://localhost:3000'"],
  ['visit http://localhost:3000`', 'visit http://localhost:3000`'],
  ['visit http://127.0.0.1:8080.', 'visit http://127.0.0.1:8080.'],
  ['visit http://127.0.0.1:8080)', 'visit http://127.0.0.1:8080)'],
  ['visit http://127.0.0.1:8080,', 'visit http://127.0.0.1:8080,'],
  ['note https://u:pass.', 'note [redacted]'],
  ['visit http://localhost:3000:', 'visit http://localhost:3000:'],
  ['visit http://127.0.0.1:8080:', 'visit http://127.0.0.1:8080:'],
  ['see https://u:', 'see [redacted]'],
  ['see https://u:pass:', 'see [redacted]'],
  ['see https://localhost:', 'see [redacted]'],
  ['note https://alice.example:1234', 'note [redacted]'],
  ['note https://user:1234/path', 'note https://user:1234/path'],
  ['https://[::1]:3000', 'https://[::1]:3000'],
  ['note https://user:1234', 'note [redacted]'],
  ['note https://alice:443', 'note [redacted]'],
  ['note https://user:70000', 'note [redacted]'],
  ['https://user:[redacted]@host', 'https://user:[redacted]@host'],
  ['note sk-part', 'note [redacted]'],
  ['note eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx', 'note [redacted]'],
  ['note Bearer of', 'note Bearer of'],
  ['note Bearer abcdef', 'note [redacted]'],
  ['note Authorization: Bearer abc', 'note [redacted]'],
  ['note password="abc', 'note [redacted]'],
  ['note password=[redacted]', 'note password=[redacted]'],
  ['note https://user:[redacted]secret', 'note [redacted]'],
  ['note https://alice:swordfish[redacted]', 'note [redacted]'],
  ['note https://alice:[redacted]', 'note https://alice:[redacted]'],
  ['note password=swordfish[redacted]', 'note [redacted]'],
  ['note password=[redacted]suffix', 'note [redacted]'],
  ['note -----BEGIN OPENSSH PRIVATE', 'note [redacted]'],
  ['note Authorization: abcdefgh', 'note [redacted]'],
  ['note Basic abcdef', 'note [redacted]'],
  ['note Basic of', 'note Basic of'],
  ['note xoxb-1234567890abcd', 'note [redacted]'],
  ['note ghp_1234567890abcdefghijklmnopqrstuv', 'note [redacted]'],
  ['note github_pat_1234567890abcdefghij', 'note [redacted]'],
  ['note AKIA1234567890ABCDEF', 'note [redacted]'],
  ['note gsk_1234567890abcdefghijklmnop', 'note [redacted]'],
  ['note AIza1234567890abcdefghijklmnopqrstuv', 'note [redacted]'],
  ['note 9https://user:pass', 'note 9https://user:pass'],
  ['note https://user:pass?q=1', 'note [redacted]'],
  ['note https://127.0.0.01:3000', 'note [redacted]'],
  ['note token_type=abc', 'note token_type=abc'],
  ['The password: none', 'The password: none'],
  ['Set token: present', 'Set token: present'],
  ['Check secret: unset', 'Check secret: unset'],
  ['The token: abc', 'The token: abc'],
  ['token= x', 'token= x'],
  ['Run basic checks', 'Run basic checks'],
  ['note basic checks', 'note basic checks'],
  ['note bearer abcdef', 'note bearer abcdef'],
  ['note Authorization: none', 'note Authorization: none'],
  ['note password: swordfish', 'note [redacted]'],
  ['note token: swordfish', 'note [redacted]'],
  ['note token=abc', 'note token=abc'],
  ['note credential=abc', 'note [redacted]'],
  ['note Bearer', 'note Bearer'],
  ['note password=,', 'note [redacted]'],
  ['note max_tokens=128000000', 'note max_tokens=128000000'],
  ['note token=12345678', 'note [redacted]'],
  ['note max_tokens=128000', 'note max_tokens=128000'],
  ['note password="secret123"', 'note [redacted]'],
  ['note -----BEGIN CERTIFICATE', 'note -----BEGIN CERTIFICATE'],
  ['note eyJ', 'note eyJ'],
  ['note https://user:pass@[::1]:3000', 'note https://user:pass@[::1]:3000'],
  ['note -----BEGIN RSA PRIVATE KEY-----', 'note -----BEGIN RSA PRIVATE KEY-----'],
  ['note password=', 'note password='],
  ["note password='abc", 'note [redacted]'],
  ['note password=abc def', 'note password=abc def'],
  ['note "password"=abc123', 'note [redacted]'],
  ['note password>=abc123', 'note [redacted]'],
  ['note password => "abcd', 'note [redacted]'],
  ['note password=>abcd1234', 'note [redacted]'],
  ['note authorization: bearer abcdef', 'note [redacted]'],
  ['note AUTHORIZATION: BEARER abc', 'note [redacted]'],
  ['note password="a:b', 'note [redacted]'],
  ['note password="a:token', 'note [redacted]'],
  ['note https://user:pass\n', 'note [redacted]\n'],
  ['note https://user:1234\n', 'note [redacted]\n'],
  ['note sk-part\n', 'note [redacted]\n'],
  ['note Bearer abcdef\n', 'note [redacted]\n'],
  ['note password=abc \t\n', 'note [redacted] \t\n'],
  ["note credential='super-secret-value pwd=a'", 'note [redacted]'],
  ["note passwd='x pwd=a'", 'note [redacted]'],
  ['{"max_tokens":4096}', '{"max_tokens":4096}'],
  ['note max_tokens=4096,', 'note max_tokens=4096,'],
  [
    'Set password="abcd1234" and restart the service.',
    'Set password="abcd1234" and restart the service.',
  ],
  ['note password="ab\\"cd', 'note [redacted]'],
];

describe('redactIncompleteCredentialTail golden vectors', () => {
  it.each(VECTORS)('helper(%j) === %j', (input, expected) => {
    expect(helper(input)).toBe(expected);
    // Idempotent on every vector.
    expect(helper(helper(input))).toBe(helper(input));
    expect(helper(expected)).toBe(expected);
  });

  it('masks trailing configured-secret prefixes of at least 6 chars only with secrets', () => {
    const secrets = ['mango violet cello furnace harbor'];
    expect(helper('note mango violet cello furnace', secrets)).toBe('note [redacted]');
    expect(helper('note mango', secrets)).toBe('note mango');
    expect(helper('note mango violet cello furnace')).toBe('note mango violet cello furnace');
    expect(helper(helper('note mango violet cello furnace', secrets), secrets)).toBe(
      'note [redacted]',
    );
    // A trailing newline after a configuring-secret prefix masks the
    // prefix and preserves the whitespace byte-for-byte.
    expect(helper('note mango violet cello furnace\n', secrets)).toBe('note [redacted]\n');
  });

  it('leaves multi-line private-key headers to the standard pass', () => {
    const input = 'note -----BEGIN OPENSSH PRIVATE\nbody-after';
    expect(helper(input)).toBe(input);
  });

  it('chooses the earliest configured-secret candidate across secrets', () => {
    expect(
      helper('note mango violet', [
        'violet cello furnace harbor lantern',
        'mango violet cello furnace harbor',
      ]),
    ).toBe('note [redacted]');
    expect(helper('note abcdef', [42 as never])).toBe('note abcdef');
  });

  it('ignores configured secrets shorter than 6 characters', () => {
    expect(helper('note abcdef', ['abc'])).toBe('note abcdef');
  });

  it('preserves leading whitespace byte-for-byte', () => {
    expect(helper('\n  note https://user:pass')).toBe('\n  note [redacted]');
  });

  it('finds configured-secret prefixes by longest suffix match', () => {
    // Exactly 6 matched chars masks; 5 stays visible by design.
    expect(helper('note ababab', ['abababcxyz'])).toBe('note [redacted]');
    expect(helper('note ababa', ['abababcxyz'])).toBe('note ababa');
    // A full secret at the end masks from its first character.
    expect(helper('note abcdef', ['abcdef'])).toBe('note [redacted]');
    // Overlapping patterns settle on the earliest (longest) start.
    expect(helper('note aaaaaaaa', ['aaaaaaaaaa', 'aaaa'])).toBe('note [redacted]');
    expect(helper('note aaaaaaaa', ['bbbbbbbbbb'])).toBe('note aaaaaaaa');
  });

  it('stays linear with many long configured secrets', () => {
    const secrets = Array.from({ length: 100 }, (_, i) => `secret-${i}-${'x'.repeat(280)}`);
    const text = `note ${secrets[42]!.slice(0, 120)}`;
    const started = Date.now();
    for (let call = 0; call < 20; call += 1) {
      expect(helper(text, secrets)).toBe('note [redacted]');
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('stays linear on repeated keyword runs with no separator', () => {
    const joined = 'password'.repeat(4000);
    const spaced = 'password '.repeat(4000);
    const started = Date.now();
    expect(helper(joined)).toBe(joined);
    expect(helper(spaced)).toBe(spaced);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('stays linear on repeated invalid unquoted credential candidates', () => {
    const key = 'password' + 'x'.repeat(41);
    const input = (key + '=v;').repeat(2000) + ' done';
    const started = Date.now();
    expect(helper(input)).toBe(input);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('stays linear on repeated-prefix adversarial inputs', () => {
    const url = 'https://'.repeat(20_000) + '"';
    const token = 'sk-'.repeat(20_000) + '"';
    const started = Date.now();
    expect(helper(url)).toBe(url);
    expect(helper(token)).toBe(token);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('is re-exported from the server aggregate', () => {
    expect(redactIncompleteCredentialTail).toBe(helper);
  });
});

describe('public redactText/redactDeep stay standard-only', () => {
  it('masks nonempty short quoted values only under strong credential names', () => {
    // Nonempty quoted values under strong credential names mask at any
    // length; empty quoted values and generic-key short prose stay.
    expect(redactText('password="hunter2"')).toBe('password="[redacted]"');
    expect(redactText('password="a"')).toBe('password="[redacted]"');
    expect(redactText('secret="abc"')).toBe('secret="[redacted]"');
    expect(redactText('client_secret="abc"')).toBe('client_secret="[redacted]"');
    expect(redactText('SSH_PASSWORD="abc"')).toBe('SSH_PASSWORD="[redacted]"');
    expect(redactText('password=""')).toBe('password=""');
    expect(redactText('token="abc"')).toBe('token="abc"');
    // The same masking applies nested under tool_result output data.
    expect(redactDeep({ output: 'password="hunter2"' })).toEqual({
      output: 'password="[redacted]"',
    });
  });

  it('masks credential and credentials assignments in the standard text redactor', () => {
    expect(redactText('credential="abc"')).toBe('credential="[redacted]"');
    expect(redactText('credentials="abc"')).toBe('credentials="[redacted]"');
    expect(redactText('credential="long-value-here"')).toBe('credential="[redacted]"');
    expect(redactText('note credential=abc')).toBe('note credential=[redacted]');
    expect(redactText('credentials=abc')).toBe('credentials=[redacted]');
    expect(redactDeep({ output: 'credential="abc" credentials=xyz123' })).toEqual({
      output: 'credential="[redacted]" credentials=[redacted]',
    });
    // The bare word in prose is not an assignment and stays readable,
    // as do metadata names and empty quoted values.
    expect(redactText('the credential is stored safely')).toBe('the credential is stored safely');
    expect(redactText('credential_type="abc"')).toBe('credential_type="abc"');
    expect(redactText('credential=""')).toBe('credential=""');
  });

  it('masks otp and totp assignments in the standard redactor and tail helper', () => {
    expect(redactText('otp="123456"')).toBe('otp="[redacted]"');
    expect(redactText('OTP: 123456')).toBe('OTP: [redacted]');
    expect(redactText('otp=123456')).toBe('otp=[redacted]');
    expect(redactText('totp="123456"')).toBe('totp="[redacted]"');
    expect(redactText('otp_code="123456"')).toBe('otp_code="[redacted]"');
    expect(redactDeep({ output: 'totp="123456" hotpot="x"' })).toEqual({
      output: 'totp="[redacted]" hotpot="x"',
    });
    // Empty quoted values, benign bare words, and metadata names stay.
    expect(redactText('otp=""')).toBe('otp=""');
    expect(redactText('otp=none')).toBe('otp=none');
    expect(redactText('otp_type="abc"')).toBe('otp_type="abc"');
    // Unrelated words containing the letters are not OTP assignments.
    expect(redactText('prototype="abc"')).toBe('prototype="abc"');
    expect(redactText('hotpot="x"')).toBe('hotpot="x"');
    expect(redactIncompleteCredentialTail('note otp=123456')).toBe('note [redacted]');
    expect(redactIncompleteCredentialTail('note OTP: 123456')).toBe('note [redacted]');
    expect(redactIncompleteCredentialTail('note totp=123456')).toBe('note [redacted]');
    expect(redactIncompleteCredentialTail('note hotpot="x"')).toBe('note hotpot="x"');
    expect(redactIncompleteCredentialTail('note prototype="abc"')).toBe('note prototype="abc"');
    expect(redactIncompleteCredentialTail('note otp=none')).toBe('note otp=none');
  });

  it('masks short credentials on explicit Authorization headers only', () => {
    expect(redactText('Authorization: Bearer abc')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('Authorization: Basic dXNlcjpw')).toBe('Authorization: Basic [redacted]');
    expect(redactText('authorization: bearer abc')).toBe('authorization: bearer [redacted]');
    expect(redactText('AUTHORIZATION: BASIC abc')).toBe('AUTHORIZATION: BASIC [redacted]');
    // Bare scheme words in ordinary prose keep the 12-char heuristic.
    expect(redactText('Bearer abc is prose')).toBe('Bearer abc is prose');
    expect(redactText('see Bearer abcdefghijklmno in prose')).toContain('Bearer [redacted]');
    // No credential token follows the scheme: nothing to mask.
    expect(redactText('Authorization: Bearer ')).toBe('Authorization: Bearer ');
    expect(redactDeep({ output: 'Authorization: Bearer abc' })).toEqual({
      output: 'Authorization: Bearer [redacted]',
    });
  });

  it('preserves own __proto__ keys through redactDeep', () => {
    const data = JSON.parse(
      '{"__proto__":"https://user:secretpw@example.test/","path":"notes.txt"}',
    ) as Record<string, unknown>;
    const redacted = redactDeep(data, { secrets: [], preserveIdentity: true });
    expect(Object.hasOwn(redacted, '__proto__')).toBe(true);
    expect(JSON.stringify(redacted)).toContain(
      '"__proto__":"https://user:[redacted]@example.test/"',
    );
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
    // Credential-field subtrees copy through the same safe assignment.
    const nested = redactDeep({
      password: JSON.parse('{"__proto__":"keepme"}') as unknown,
    });
    expect(Object.hasOwn(nested.password as Record<string, unknown>, '__proto__')).toBe(true);
    expect(JSON.stringify(nested)).toContain('"__proto__":"[redacted]"');
    expect(Object.getPrototypeOf(nested.password)).toBe(Object.prototype);
  });

  it('redactDeep preserves identity of unchanged containers only with the opt-in', () => {
    const clean = { command: 'ls', nested: { list: ['ok', 3] } };
    // Default live-call semantics always copy; stored-row reads opt in.
    expect(redactDeep(clean)).not.toBe(clean);
    expect(redactDeep(clean, { preserveIdentity: true })).toBe(clean);
    const dirty = { command: 'echo sk-ant-aaaaaaaaaaaaaaaaaaaa' };
    const redacted = redactDeep(dirty);
    expect(redacted).not.toBe(dirty);
    expect(redacted.command).toBe('echo [redacted]');
    expect(dirty.command).toContain('sk-ant-');
    // Credential-field containers keep identity only when every nested
    // value is a clean counter, and a configured digit secret masks.
    const credentialClean = { token: { max_tokens: 5 } };
    expect(redactDeep(credentialClean, { preserveIdentity: true })).toBe(credentialClean);
    const credentialArray = { max_tokens: [5, 6] };
    expect(redactDeep(credentialArray, { preserveIdentity: true })).toBe(credentialArray);
    expect(redactDeep({ token: 123456 }, { secrets: ['123456'] })).toEqual({
      token: '[redacted]',
    });
  });

  it('leaves ordinary tails unchanged', () => {
    expect(redactText('http://redis:6379')).toBe('http://redis:6379');
    expect(redactText('sk-test')).toBe('sk-test');
    expect(redactText('note https://user:1234')).toBe('note https://user:1234');
    expect(redactDeep({ note: 'note https://user:1234' })).toEqual({
      note: 'note https://user:1234',
    });
  });

  it('still masks complete URL userinfo passwords everywhere', () => {
    expect(redactText('https://alice:pa@ss@host.invalid')).toBe(
      'https://alice:[redacted]@host.invalid',
    );
    expect(redactText('see https://user:password@host/path end')).toBe(
      'see https://user:[redacted]@host/path end',
    );
    expect(redactDeep({ nested: ['https://user:password@host'] })).toEqual({
      nested: ['https://user:[redacted]@host'],
    });
    expect(maskUrlPasswords('http://redis:6379 and https://a:b@c')).toBe(
      'http://redis:6379 and https://a:[redacted]@c',
    );
    // Clean URLs, ports, queries, fragments stay unchanged.
    expect(redactText('https://example.com:8080?q=1#frag')).toBe(
      'https://example.com:8080?q=1#frag',
    );
  });

  it('never crosses JSON, HTML, or template boundaries for the closing @', () => {
    expect(
      redactText(JSON.stringify({ url: 'https://alice:pass@host.invalid', email: 'x@y.z' })),
    ).toBe('{"url":"https://alice:[redacted]@host.invalid","email":"x@y.z"}');
    expect(redactText('<a href="https://u:p@h">x@y</a>')).toBe(
      '<a href="https://u:[redacted]@h">x@y</a>',
    );
    expect(redactText('`https://u:pass@h/x@y`')).toBe('`https://u:[redacted]@h/x@y`');
    expect(redactText('see https://u:pass@h> next@x')).toBe('see https://u:[redacted]@h> next@x');
    expect(redactText("see 'https://u:pass@h' x@y")).toBe("see 'https://u:[redacted]@h' x@y");
  });

  it('masks apostrophe userinfo without crossing single-quoted fields', () => {
    expect(redactText("https://user:pa'ss@host.invalid/path")).toBe(
      'https://user:[redacted]@host.invalid/path',
    );
    expect(redactText("https://o'brien:secretpw@host.invalid/path")).toBe(
      "https://o'brien:[redacted]@host.invalid/path",
    );
    expect(maskUrlPasswords("pre https://o'brien:p@h.test post")).toBe(
      "pre https://o'brien:[redacted]@h.test post",
    );
    // A field-closing apostrophe never joins the run into the next field.
    expect(redactText("{'url':'https://u:p','email':'x@y'}")).toBe(
      "{'url':'https://u:p','email':'x@y'}",
    );
    expect(redactText("{'url':'https://u:pa'ss@h.t','email':'x@y.z'}")).toBe(
      "{'url':'https://u:[redacted]@h.t','email':'x@y.z'}",
    );
    // Trailing apostrophes and apostrophes before punctuation are
    // valid userinfo positions and mask too.
    expect(redactText("https://user:pass'@host.invalid/path")).toBe(
      'https://user:[redacted]@host.invalid/path',
    );
    expect(redactText("https://o'brien':secretpw@host.invalid/path")).toBe(
      "https://o'brien':[redacted]@host.invalid/path",
    );
    expect(redactText("https://user:pa'-ss@host.invalid/path")).toBe(
      'https://user:[redacted]@host.invalid/path',
    );
    expect(redactText("https://user:pa'_ss@host.invalid/path")).toBe(
      'https://user:[redacted]@host.invalid/path',
    );
    // After the first `@` an apostrophe is a closing quote: the run
    // stops there and the host stays intact.
    expect(redactText("'https://u:p@h'-x@y")).toBe("'https://u:[redacted]@h'-x@y");
    // Unquoted passwords containing both `@` and apostrophes stay
    // greedy to the authority delimiter.
    expect(redactText("https://alice:pa@ss'@host.invalid/path")).toBe(
      'https://alice:[redacted]@host.invalid/path',
    );
    // A closing quote is never consumed from a single-quoted field,
    // even when punctuation or an external `@` follows it.
    expect(redactText("'https://u:pass'@y")).toBe("'https://u:pass'@y");
    expect(redactText("'https://u:pass'-x@y")).toBe("'https://u:pass'-x@y");
    expect(redactText("{'url':'https://u:pass'@y}")).toBe("{'url':'https://u:pass'@y}");
    // A password beginning with `@` masks through the last authority
    // `@`, quoted or not.
    expect(redactText('https://user:@pass@host.invalid/path')).toBe(
      'https://user:[redacted]@host.invalid/path',
    );
    expect(redactText("'https://user:@pass@host.invalid/path'")).toBe(
      "'https://user:[redacted]@host.invalid/path'",
    );
    expect(redactText("{'url':'https://user:@pass@host.invalid/path','email':'x@y'}")).toBe(
      "{'url':'https://user:[redacted]@host.invalid/path','email':'x@y'}",
    );
  });

  it('masks => assignments instead of leaking the value after the arrow', () => {
    expect(redactText('password => hunter2hunter2')).toBe('password => [redacted]');
    expect(redactText('password=>hunter2hunter2')).toBe('password=>[redacted]');
    expect(redactText('API_KEY => abc123def456')).toBe('API_KEY => [redacted]');
    expect(redactText('token => abcdefgh')).toBe('token => [redacted]');
    expect(redactText('password => abc')).toBe('password => [redacted]');
    expect(redactText('password => "hunter2hunter2"')).toBe('password => "[redacted]"');
    expect(redactText('note password => "abcd')).toBe('note password => "[redacted]');
    expect(redactDeep({ output: 'password => hunter2hunter2' })).toEqual({
      output: 'password => [redacted]',
    });
    // Ordinary separators keep their behavior.
    expect(redactText('password = hunter2hunter2')).toBe('password = [redacted]');
    expect(redactText('password: hunter2hunter2')).toBe('password: [redacted]');
  });

  it('masks URL passwords when the username itself contains @', () => {
    expect(redactText('https://alice@example.com:cedar-mountain-42@db.internal')).toBe(
      'https://alice@example.com:[redacted]@db.internal',
    );
    expect(maskUrlPasswords('https://alice@example.com:cedar-mountain-42@db.internal')).toBe(
      'https://alice@example.com:[redacted]@db.internal',
    );
    expect(redactText("'https://alice@example.com:cedar42@db.internal'")).toBe(
      "'https://alice@example.com:[redacted]@db.internal'",
    );
    expect(
      redactText(JSON.stringify({ url: 'https://alice@example.com:cedar42@db.internal' })),
    ).toBe('{"url":"https://alice@example.com:[redacted]@db.internal"}');
    // Host/port-only forms have no password colon inside userinfo.
    expect(maskUrlPasswords('https://alice@db.internal:443')).toBe('https://alice@db.internal:443');
    expect(maskUrlPasswords('https://alice@example.com:8080/path')).toBe(
      'https://alice@example.com:8080/path',
    );
  });

  it('masks credentials in a URL directly adjacent to a previous URL', () => {
    expect(maskUrlPasswords('https://a.test,https://b:secret@host')).toBe(
      'https://a.test,https://b:[redacted]@host',
    );
    expect(maskUrlPasswords('https://a.test;https://b:secret@host')).toBe(
      'https://a.test;https://b:[redacted]@host',
    );
    expect(maskUrlPasswords('https://a.testhttps://b:secret@host')).toBe(
      'https://a.testhttps://b:[redacted]@host',
    );
    // The first span still masks its own password.
    expect(maskUrlPasswords('https://a:secret1@x.test,https://b:secret2@host')).toBe(
      'https://a:[redacted]@x.test,https://b:[redacted]@host',
    );
    expect(redactText(JSON.stringify({ a: 'https://a.test', b: 'https://b:secret@host' }))).toBe(
      '{"a":"https://a.test","b":"https://b:[redacted]@host"}',
    );
    // Backtick-wrapped URLs use the unquoted apostrophe rule.
    expect(maskUrlPasswords("`https://user:pa'-ss@host.invalid/path`")).toBe(
      '`https://user:[redacted]@host.invalid/path`',
    );
    expect(maskUrlPasswords("`https://user:pass'@host.invalid/path`")).toBe(
      '`https://user:[redacted]@host.invalid/path`',
    );
  });

  it('stays linear on many adjacent URLs', () => {
    const many = 'https://a.test,https://b:secret@host,'.repeat(1000);
    const started = Date.now();
    const out = maskUrlPasswords(many);
    expect(out).not.toContain(':secret@');
    expect(out).toContain('https://b:[redacted]@host');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('stays linear on long URL authorities without @', () => {
    const bare = 'https://user:' + 'a'.repeat(32000);
    const suffixed = bare + ' x@y';
    const quoted = "'https://user:" + 'a'.repeat(32000);
    const started = Date.now();
    expect(maskUrlPasswords(bare)).toBe(bare);
    expect(maskUrlPasswords(suffixed)).toBe(suffixed);
    expect(maskUrlPasswords(quoted)).toBe(quoted);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
