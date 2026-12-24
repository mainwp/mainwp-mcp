/**
 * Security Utilities Tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  validateInput,
  sanitizeError,
  sanitizeErrorKeepingEnd,
  appPasswordSecret,
  canRegisterKnownSecrets,
  registerKnownSecrets,
  clearKnownSecrets,
  createSecretRedactor,
  redactStringsDeep,
  DEPTH_LIMIT_MARKER,
  RateLimiter,
  isValidId,
  MAX_DECLARED_STRING_LENGTH,
} from './security.js';
import { McpError } from './errors.js';

describe('validateInput', () => {
  it('should accept valid input', () => {
    expect(() => validateInput({ name: 'test', count: 5 })).not.toThrow();
  });

  it.each([
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['NaN', NaN],
  ])('should reject %s wherever a number appears', (_label, value) => {
    expect(() => validateInput({ target: value })).toThrow(/must be a finite number/);
    expect(() => validateInput({ targets: [value] })).toThrow(/must be a finite number/);
    expect(() => validateInput({ nested: { target: value } })).toThrow(/must be a finite number/);
    expect(() => validateInput({ matrix: [[value]] })).toThrow(/must be a finite number/);
  });

  it('should accept finite numbers of any sign or magnitude', () => {
    expect(() =>
      validateInput({ a: 0, b: -1.5, c: Number.MAX_VALUE, d: [1e308], e: { f: 2 ** 53 } })
    ).not.toThrow();
  });

  it('should reject strings exceeding MAX_STRING_LENGTH', () => {
    const longString = 'a'.repeat(10001);
    expect(() => validateInput({ field: longString })).toThrow(/exceeds maximum length/);
  });

  it('should accept strings at MAX_STRING_LENGTH', () => {
    const maxString = 'a'.repeat(10000);
    expect(() => validateInput({ field: maxString })).not.toThrow();
  });

  it('should reject arrays exceeding MAX_ARRAY_ELEMENTS', () => {
    const largeArray = new Array(1001).fill('item');
    expect(() => validateInput({ items: largeArray })).toThrow(/too many elements/);
  });

  it('should accept arrays at MAX_ARRAY_ELEMENTS', () => {
    const maxArray = new Array(1000).fill('item');
    expect(() => validateInput({ items: maxArray })).not.toThrow();
  });

  it('should reject long strings in array elements', () => {
    const longString = 'a'.repeat(10001);
    expect(() => validateInput({ items: [longString] })).toThrow(/exceeds maximum length/);
  });

  it('should reject objects exceeding MAX_OBJECT_DEPTH', () => {
    // MAX_OBJECT_DEPTH is 5, so we need more than 5 levels
    // The nested parameter itself adds 1 level, so we need 6+ levels in deepObject
    const deepObject = { a: { b: { c: { d: { e: { f: { g: 'too deep' } } } } } } };
    expect(() => validateInput({ nested: deepObject })).toThrow(/maximum nesting depth/);
  });

  it('should accept objects at MAX_OBJECT_DEPTH', () => {
    // MAX_OBJECT_DEPTH is 5, nested adds 1 level, so 4 more levels should be ok
    const validDepth = { a: { b: { c: { d: 'valid' } } } };
    expect(() => validateInput({ nested: validDepth })).not.toThrow();
  });

  it('should validate positive integer IDs for *_id fields', () => {
    expect(() => validateInput({ site_id: 123 })).not.toThrow();
    expect(() => validateInput({ site_id: '123' })).not.toThrow();
  });

  it('should reject non-positive IDs', () => {
    expect(() => validateInput({ site_id: 0 })).toThrow(/must be a positive integer/);
    expect(() => validateInput({ site_id: -1 })).toThrow(/must be a positive integer/);
  });

  it('should reject non-integer IDs', () => {
    expect(() => validateInput({ site_id: 1.5 })).toThrow(/must be a positive integer/);
  });

  it('should reject non-string/non-number _id values', () => {
    expect(() => validateInput({ site_id: null })).toThrow(/must be a string or number/);
    expect(() => validateInput({ site_id: true })).toThrow(/must be a string or number/);
    expect(() => validateInput({ site_id: {} })).toThrow(/must be a string or number/);
    expect(() => validateInput({ site_id: [1] })).toThrow(/must be a string or number/);
  });

  it('should reject _id strings with trailing non-numeric characters', () => {
    expect(() => validateInput({ site_id: '12abc' })).toThrow(/must be a positive integer/);
  });

  it('should reject _id strings with non-decimal numeric syntax', () => {
    expect(() => validateInput({ site_id: '1e3' })).toThrow(/must be a positive integer/);
    expect(() => validateInput({ site_id: '0x10' })).toThrow(/must be a positive integer/);
  });

  it('should accept valid plural ID arrays', () => {
    expect(() => validateInput({ site_ids: [1, 2, 3] })).not.toThrow();
    expect(() => validateInput({ site_ids: ['1', '2', '3'] })).not.toThrow();
  });

  it('should reject non-array values for plural ID fields', () => {
    expect(() => validateInput({ site_ids: '123' })).toThrow(/must be an array/);
    expect(() => validateInput({ site_ids: 123 })).toThrow(/must be an array/);
    expect(() => validateInput({ site_ids: { id: 1 } })).toThrow(/must be an array/);
  });

  it('should reject non-positive elements in plural ID arrays', () => {
    expect(() => validateInput({ site_ids: [0] })).toThrow(/must be a positive integer/);
    expect(() => validateInput({ site_ids: [-1] })).toThrow(/must be a positive integer/);
    expect(() => validateInput({ site_ids: [1.5] })).toThrow(/must be a positive integer/);
  });

  it('should reject non-string/non-number elements in plural ID arrays', () => {
    expect(() => validateInput({ site_ids: [null] })).toThrow(/must be a string or number/);
    expect(() => validateInput({ site_ids: [undefined] })).toThrow(/must be a string or number/);
    expect(() => validateInput({ site_ids: [true] })).toThrow(/must be a string or number/);
    expect(() => validateInput({ site_ids: [{ id: 1 }] })).toThrow(/must be a string or number/);
  });

  it('should reject non-numeric strings in plural ID arrays', () => {
    expect(() => validateInput({ site_ids: ['abc'] })).toThrow(/must be a positive integer/);
    expect(() => validateInput({ site_ids: ['1abc'] })).toThrow(/must be a positive integer/);
  });

  it('should accept valid nested objects', () => {
    expect(() =>
      validateInput({
        config: {
          settings: {
            enabled: true,
          },
        },
      })
    ).not.toThrow();
  });
});

describe('sanitizeError', () => {
  it('should remove Unix file paths', () => {
    const message = 'Error at /Users/john/project/file.ts';
    expect(sanitizeError(message)).toContain('[path]');
    expect(sanitizeError(message)).not.toContain('/Users');
  });

  it('should remove various Unix paths', () => {
    expect(sanitizeError('File: /home/user/test')).toContain('[path]');
    expect(sanitizeError('File: /var/log/error.log')).toContain('[path]');
    expect(sanitizeError('File: /tmp/temp.txt')).toContain('[path]');
    expect(sanitizeError('File: /opt/app/run')).toContain('[path]');
  });

  it('should remove Windows paths', () => {
    const message = 'Error at C:\\Users\\john\\project\\file.ts';
    expect(sanitizeError(message)).toContain('[path]');
    expect(sanitizeError(message)).not.toContain('C:\\');
  });

  it('should redact credentials in URLs', () => {
    const message = 'Connecting to https://user:password@example.com';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]@');
    expect(sanitized).not.toContain('password');
  });

  it('should redact Bearer tokens', () => {
    const message = 'Authorization: Bearer abc123xyz456';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('abc123xyz456');
  });

  it('should redact HTTP Basic credentials in an Authorization header', () => {
    const message = 'Request failed: Authorization: Basic dXNlcjphcHAtcGFzc3dvcmQ=';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('dXNlcjphcHAtcGFzc3dvcmQ=');
  });

  it('should redact a standalone HTTP Basic credential blob', () => {
    const message = 'Upstream echoed header Basic YWRtaW46c2VjcmV0cGFzc3dvcmQxMjM0';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('Basic [redacted]');
    expect(sanitized).not.toContain('YWRtaW46c2VjcmV0cGFzc3dvcmQxMjM0');
  });

  it('should redact a PHP $_SERVER HTTP_AUTHORIZATION dump', () => {
    const message = 'HTTP_AUTHORIZATION => Basic dXNlcjphcHAtcGFzc3dvcmQ=';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('dXNlcjphcHAtcGFzc3dvcmQ=');
  });

  it('should redact a spaced WordPress app password without leaking past the first space', () => {
    // WordPress application passwords display as six space-separated groups of 4.
    const message = 'app_password: abcd efgh ijkl mnop qrst uvwx';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should not over-redact ordinary "Basic <word>" prose', () => {
    const message = 'Basic authentication failed for the request';
    const sanitized = sanitizeError(message);
    expect(sanitized).toBe('Basic authentication failed for the request');
  });

  it('should redact sensitive key-value patterns', () => {
    const message = 'MAINWP_TOKEN=secret123';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('secret123');
  });

  it('should redact quoted values', () => {
    const message = 'password: "mysecret"';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('mysecret');
  });

  it('should redact an Authorization value inside a JSON error body', () => {
    // Remote error bodies are commonly JSON; the quoted key must not dodge the rule.
    const message = '{"Authorization":"Digest response=SUPERSECRET"}';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('SUPERSECRET');
  });

  it('should redact a spaced app password inside a JSON error body', () => {
    const message = '{"appPassword":"abcd efgh ijkl mnop qrst uvwx"}';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact a PHP-style arrow dump of a spaced app password', () => {
    const message = "appPassword => 'abcd efgh ijkl mnop qrst uvwx'";
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact a spaced app password inside an escaped (nested) JSON body', () => {
    const message = JSON.stringify({
      detail: JSON.stringify({ appPassword: 'abcd efgh ijkl mnop qrst uvwx' }),
    });
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact a URL-encoded app password value', () => {
    const message = encodeURIComponent(
      JSON.stringify({ appPassword: 'abcd efgh ijkl mnop qrst uvwx' })
    );
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should preserve short-word diagnostics after a secret-ish key', () => {
    // Partial password groups are only a truncation artifact; on untruncated
    // input only the first value token is redacted, never a run of short words.
    expect(sanitizeError('API key: must be set')).toBe('API key=[redacted] be set');
    expect(sanitizeError('api_key: must be non empty')).toBe('api_key=[redacted] be non empty');
  });

  it('should not leak trailing password groups when the input cap splits the value', () => {
    // Padding pushes the spaced password across the MAX_SANITIZE_INPUT_LENGTH cut,
    // so the exact six-group form never survives truncation intact; the keyed rule
    // must swallow however many groups remain.
    const message = '/tmp/' + 'a'.repeat(1960) + ' app_password: abcd efgh ijkl mnop qrst uvwx';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('ijkl');
    expect(sanitized).not.toContain('mnop');
  });

  it('should redact a twice-nested JSON app password', () => {
    const p = 'abcd efgh ijkl mnop qrst uvwx';
    const message = JSON.stringify({
      detail: JSON.stringify({ detail: JSON.stringify({ appPassword: p }) }),
    });
    const sanitized = sanitizeError(message);
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact a URLSearchParams-serialized app password (spaces become +)', () => {
    const p = 'abcd efgh ijkl mnop qrst uvwx';
    const message = new URLSearchParams({ detail: JSON.stringify({ appPassword: p }) }).toString();
    const sanitized = sanitizeError(message);
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact an encodeURI-serialized app password (colon stays raw)', () => {
    const p = 'abcd efgh ijkl mnop qrst uvwx';
    const message = encodeURI(JSON.stringify({ appPassword: p }));
    const sanitized = sanitizeError(message);
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact a print_r-style bracketed-key dump', () => {
    const message = 'Array\n(\n    [app_password] => abcd efgh ijkl mnop qrst uvwx\n)';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
    expect(sanitized).not.toContain('uvwx');
  });

  it('should redact an escaped (nested-JSON) Authorization value', () => {
    const message = JSON.stringify({
      detail: JSON.stringify({ Authorization: 'Digest response=SUPERSECRET' }),
    });
    expect(sanitizeError(message)).not.toContain('SUPERSECRET');
  });

  it('should redact a URL-encoded Authorization value', () => {
    const message = encodeURIComponent(
      JSON.stringify({ Authorization: 'Digest response=SUPERSECRET' })
    );
    expect(sanitizeError(message)).not.toContain('SUPERSECRET');
  });

  it('should redact a print_r bracketed Authorization header', () => {
    const message = 'Array\n(\n  [Authorization] => Digest response=SUPERSECRET\n)';
    const sanitized = sanitizeError(message);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('SUPERSECRET');
  });

  it('should leave bracketed Authorization prose alone', () => {
    // Brackets are dump syntax only when paired with '=>'; bracketed prose with
    // ':' or '=' is documentation, not a header dump.
    expect(sanitizeError('See [Authorization]: required header syntax')).toBe(
      'See [Authorization]: required header syntax'
    );
    expect(sanitizeError('The [Authorization] = permission model is described here')).toBe(
      'The [Authorization] = permission model is described here'
    );
  });

  it('should preserve raw diagnostic text after the first value token', () => {
    // The widened encoded-value class applies only where serializer evidence
    // exists (%-escaped separator or key quote); plain key=value diagnostics
    // keep everything past the first token.
    expect(sanitizeError('api_token=placeholder(must_be_64_chars); retry later')).toContain(
      'must_be_64_chars'
    );
    expect(sanitizeError('api_token=missing!must_be_64_chars; retry later')).toContain(
      'must_be_64_chars'
    );
  });

  it('should redact URL-encoded values past raw token punctuation (JWT shapes)', () => {
    // encodeURIComponent and URLSearchParams leave . - _ ~ raw, so a JWT-style
    // value must not leak everything after its first dot.
    const jwt = 'aaa.BBB-ccc_ddd~EEE';
    const viaAuth = encodeURIComponent(JSON.stringify({ Authorization: `Bearer ${jwt}` }));
    const viaToken = new URLSearchParams({ detail: JSON.stringify({ api_token: jwt }) }).toString();
    for (const message of [viaAuth, viaToken]) {
      const sanitized = sanitizeError(message);
      expect(sanitized).not.toContain('BBB');
      expect(sanitized).not.toContain('EEE');
    }
  });

  it('should remove stack traces', () => {
    const message = 'Error occurred at Function.name (/path/to/file.js:10:5)';
    expect(sanitizeError(message)).not.toContain('at Function.name');
  });

  it('should strip a real V8 stack frame line', () => {
    const message = 'Boom\n    at Object.foo (/path/to/file.js:10:5)';
    const sanitized = sanitizeError(message);
    expect(sanitized).not.toContain('Object.foo');
    expect(sanitized).not.toContain(':10:5');
    expect(sanitized).toContain('Boom');
  });

  it('should not catastrophically backtrack on a pathological error body', () => {
    // Pre-fix, the stack-trace regex had two adjacent greedy `.+` groups and
    // ran on the uncapped (up to 64KB) remote error body: this input drove it
    // into quadratic backtracking that stalled the event loop for seconds. The
    // fix caps the input and makes the pattern linear, so this returns in ~ms.
    const evil = ' at ' + '('.repeat(60000);
    const start = performance.now();
    const sanitized = sanitizeError(evil);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(sanitized.length).toBeLessThanOrEqual(500);
  });

  it('should truncate to 500 characters', () => {
    const longMessage = 'a'.repeat(600);
    expect(sanitizeError(longMessage).length).toBeLessThanOrEqual(500);
  });

  it('should handle empty string', () => {
    expect(sanitizeError('')).toBe('');
  });

  it('should trim whitespace', () => {
    expect(sanitizeError('  message  ')).toBe('message');
  });
});

describe('sanitizeErrorKeepingEnd', () => {
  const filler = 'Some detail about the request. '.repeat(30);
  const last = 'Ask the administrator to change the rule.';

  it('matches sanitizeError for a short message', () => {
    const message = '  Blocked in /home/site/wp-config.php. Ask again.  ';
    expect(sanitizeErrorKeepingEnd(message)).toBe(sanitizeError(message));
  });

  it('keeps the start and the last sentence of a long message', () => {
    const result = sanitizeErrorKeepingEnd(`Request blocked. ${filler}${last}`);
    expect(result.length).toBeLessThanOrEqual(500);
    expect(result).toMatch(/^Request blocked\. Some detail/);
    expect(result).toContain(' \u2026 ');
    expect(result.endsWith(` ${last}`)).toBe(true);
  });

  it('redacts the kept end', () => {
    const result = sanitizeErrorKeepingEnd(
      `${filler}See /home/site/debug.log. Retry with password: hunter2abc.`
    );
    expect(result).not.toContain('/home/site');
    expect(result).not.toContain('hunter2abc');
    expect(result).toContain('[path]');
  });

  it('keeps all of a message that fits once trimmed', () => {
    const message = `${' '.repeat(20)}${'a'.repeat(490)} ${last}`.slice(0, 520);
    expect(sanitizeErrorKeepingEnd(message)).toBe(message.trim());
  });

  it('keeps a long closing instruction with its link whole', () => {
    const instruction = `To allow it, open https://dash.test/wp-admin/admin.php?page=mainwp-agent-approvals&site=${'a'.repeat(280)} and change the rule.`;
    expect(instruction.length).toBeGreaterThan(300);
    const result = sanitizeErrorKeepingEnd(
      `Agent access is off for this site. ${filler}${instruction}`
    );
    expect(result.length).toBeLessThanOrEqual(500);
    expect(result).toMatch(/^Agent access is off/);
    expect(result.endsWith(` \u2026 ${instruction}`)).toBe(true);
  });

  it('does not split a surrogate pair at either cut', () => {
    const result = sanitizeErrorKeepingEnd('\u{1F600}'.repeat(300));
    expect(result.length).toBeLessThanOrEqual(500);
    expect(() => encodeURIComponent(result)).not.toThrow();
  });

  it('cuts a long message without sentences at a word', () => {
    const result = sanitizeErrorKeepingEnd('word '.repeat(200) + 'final');
    expect(result.length).toBeLessThanOrEqual(500);
    expect(result.endsWith(' final')).toBe(true);
  });

  it('shortens a message past the input bound like sanitizeError', () => {
    const message = `${'x'.repeat(2100)} ${last}`;
    expect(sanitizeErrorKeepingEnd(message)).toBe(sanitizeError(message));
    expect(sanitizeErrorKeepingEnd(message)).not.toContain(last);
  });
});

describe('registered known secrets', () => {
  const p = 'abcd efgh ijkl mnop qrst uvwx';

  afterEach(() => {
    clearKnownSecrets();
  });

  it('should redact a form-encoded registered secret containing punctuation', () => {
    // URLSearchParams keeps '=' raw but percent-escapes '!', '(', ')', '~' -
    // characters encodeURIComponent leaves alone - so the registry needs the
    // exact application/x-www-form-urlencoded variant.
    const token = 'missing!must_be_64_chars';
    registerKnownSecrets([token]);
    const body = new URLSearchParams({ api_token: token }).toString();
    const sanitized = sanitizeError(body);
    expect(sanitized).not.toContain('must_be_64_chars');
  });

  it('should fully redact a secret that another registered secret prefixes', () => {
    // Sequential replacement must run longest-first, or replacing the shorter
    // prefix first breaks the longer match and leaks its suffix.
    const prefix = 'SharedPrefix-1234567890';
    const longer = prefix + '-RemainingCredentialMaterial';
    registerKnownSecrets([prefix]);
    registerKnownSecrets([longer]);
    const sanitized = sanitizeError('echo ' + longer);
    expect(sanitized).not.toContain('RemainingCredentialMaterial');
  });

  it('should keep earlier registrations when registering again', () => {
    // A second server instance in the same process must not strip the first
    // instance's credentials from the registry.
    registerKnownSecrets(['SENTINEL-SERVER-A-SECRET-12345']);
    registerKnownSecrets(['SENTINEL-SERVER-B-SECRET-67890']);
    const sanitized = sanitizeError('echo SENTINEL-SERVER-A-SECRET-12345');
    expect(sanitized).not.toContain('SENTINEL-SERVER-A-SECRET-12345');
    expect(sanitizeError('echo SENTINEL-SERVER-B-SECRET-67890')).not.toContain(
      'SENTINEL-SERVER-B-SECRET-67890'
    );
  });

  it('should redact a registered secret with no key context at all', () => {
    // No secret-ish key anywhere, so every pattern rule skips this; only the
    // value registry can catch it.
    registerKnownSecrets([p]);
    const sanitized = sanitizeError(`The dashboard echoed ${p} back`);
    expect(sanitized).toContain('[redacted]');
    expect(sanitized).not.toContain('efgh');
  });

  it('should redact registered-secret encodings that survive serialization', () => {
    registerKnownSecrets([p]);
    expect(sanitizeError('x=' + encodeURIComponent(p))).not.toContain('efgh');
    expect(sanitizeError(new URLSearchParams({ x: p }).toString())).not.toContain('efgh');
  });

  it('should redact a registered secret that straddles the input cap', () => {
    // Value redaction runs on the full message before the cap, so the secret
    // never reaches the truncation seam in the first place.
    registerKnownSecrets([p]);
    const sanitized = sanitizeError('x'.repeat(1990) + ' echoed ' + p);
    expect(sanitized).not.toContain('efgh');
  });

  it('should ignore registered values too short to redact safely', () => {
    registerKnownSecrets(['abc']);
    expect(sanitizeError('abc def')).toBe('abc def');
  });

  it('should ignore a derived variant that falls under the length floor', () => {
    // The submitted value clears the floor; its space-free form does not, and
    // the registry keeps what it is given for the life of the process.
    registerKnownSecrets(['ab cd ef g']);
    expect(sanitizeError('abcdefg is a word here')).toContain('abcdefg');
  });

  it('should redact the compact form of an Application Password only', () => {
    // WordPress compares an Application Password with every non-alphanumeric
    // removed, so the compact form of a hyphen-separated password is the same
    // credential. A token is not: stripping its punctuation yields a string
    // that never authenticated and could match ordinary text.
    registerKnownSecrets([appPasswordSecret('abcd-efgh-ijkl-mnop-qrst-uvwx')]);
    registerKnownSecrets(['api-token-abcdefghijkl']);

    expect(sanitizeError('echo abcdefghijklmnopqrstuvwx')).not.toContain('abcdefghijkl');
    expect(sanitizeError('echo apitokenabcdefghijkl')).toContain('apitokenabcdefghijkl');
  });

  it('should report saturation instead of dropping a secret silently', () => {
    // The caller has to learn that a credential it is about to use will never
    // be scrubbed; discovering it in a leaked diagnostic is too late.
    const name = (i: number) => `registered-secret-value-${String(i).padStart(4, '0')}`;
    for (let i = 0; i < 64; i++) {
      expect(registerKnownSecrets([name(i)])).toBe(true);
    }

    expect(canRegisterKnownSecrets([name(64)])).toBe(false);
    expect(registerKnownSecrets([name(64)])).toBe(false);
    expect(sanitizeError(`echo ${name(64)}`)).toContain(name(64));
  });

  it('should keep the ceiling while one secret is being added', () => {
    // The old check ran once per secret, so a secret that started under the
    // ceiling added every variant it had and left the registry over it.
    const name = (i: number) => `registered-secret-value-${String(i).padStart(4, '0')}`;
    for (let i = 0; i < 63; i++) {
      registerKnownSecrets([name(i)]);
    }
    // Four distinct variants: the raw value, the plus-joined and
    // percent-escaped encodings of its spaces, and its space-free form. One
    // free slot takes the raw value and the ceiling stops the rest, so the
    // call reports failure with the secret only partly covered.
    expect(registerKnownSecrets(['multi variant secret value'])).toBe(false);
    expect(sanitizeError('echo multivariantsecretvalue')).toContain('multivariantsecretvalue');
  });

  it('should stop growing once the registry is full', () => {
    // The registry lives for the whole process and every entry is scanned by
    // every redaction, so a caller that registers per request must not be able
    // to grow it without limit.
    // Fixed-width names so no value is a prefix of another.
    const name = (i: number) => `registered-secret-value-${String(i).padStart(4, '0')}`;
    for (let i = 0; i < 500; i++) {
      registerKnownSecrets([name(i)]);
    }

    expect(sanitizeError(`echo ${name(0)}`)).not.toContain(name(0));
    expect(sanitizeError(`echo ${name(499)}`)).toContain(name(499));
  });
});

describe('createSecretRedactor', () => {
  afterEach(() => {
    clearKnownSecrets();
  });

  it('redacts a value the global registry refuses, without registering it', () => {
    const redact = createSecretRedactor(['abc']);

    expect(redact('the dashboard echoed abc back')).toBe('the dashboard echoed [redacted] back');
    // Nothing joined the process-wide registry.
    expect(sanitizeError('the dashboard echoed abc back')).toContain('abc');
  });

  it('redacts the JSON-escaped form of a value', () => {
    const secret = 'abcdefgh"ijkl';
    const redact = createSecretRedactor([secret]);

    expect(redact(JSON.stringify({ error: secret }))).not.toContain('ijkl');
  });

  it('is a no-op when there is nothing to redact', () => {
    expect(createSecretRedactor([undefined, ''])('untouched text')).toBe('untouched text');
  });
});

describe('redactStringsDeep', () => {
  it('survives hostile nesting and still redacts above the cap', () => {
    // JSON.parse takes nesting this deep without complaint, and a body that
    // carries it fits well inside maxResponseSize, so an execution result can
    // reach the walk in this shape. Uncapped, one stack frame per level throws
    // RangeError long before this depth.
    const depth = 20000;
    const parsed: unknown = JSON.parse(
      `{"secret":"topsecretvalue","deep":${'['.repeat(depth)}${']'.repeat(depth)}}`
    );

    const redacted = redactStringsDeep(parsed, text =>
      text.split('topsecretvalue').join('[redacted]')
    ) as { secret: string; deep: unknown };

    expect(redacted.secret).toBe('[redacted]');
    let node: unknown = redacted.deep;
    let levels = 0;
    while (Array.isArray(node)) {
      node = node[0];
      levels++;
    }
    expect(node).toBe(DEPTH_LIMIT_MARKER);
    expect(levels).toBeLessThan(depth);
  });
});

describe('RateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should allow requests within rate limit', async () => {
    const limiter = new RateLimiter(60);

    // Should allow first request immediately
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });

  it('should be disabled when maxTokens is 0', async () => {
    const limiter = new RateLimiter(0);

    // Multiple rapid calls should complete immediately when disabled
    const start = Date.now();
    await limiter.acquire();
    await limiter.acquire();
    await limiter.acquire();
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(10);
  });

  it('should throttle requests exceeding rate limit', async () => {
    const limiter = new RateLimiter(2); // 2 requests per minute

    // Consume both tokens
    await limiter.acquire();
    await limiter.acquire();

    // Third request should wait
    const acquirePromise = limiter.acquire();

    // Advance time to allow refill
    vi.advanceTimersByTime(30000); // 30 seconds

    await acquirePromise;
  });

  it('should refill tokens over time', async () => {
    const limiter = new RateLimiter(60); // 1 per second

    // Consume all tokens
    for (let i = 0; i < 60; i++) {
      await limiter.acquire();
    }

    // Advance time by 1 second (should refill 1 token)
    vi.advanceTimersByTime(1000);

    // Should be able to acquire another token
    await limiter.acquire();
  });
});

describe('isValidId', () => {
  it('should return true for valid positive integers', () => {
    expect(isValidId(1)).toBe(true);
    expect(isValidId(123)).toBe(true);
    expect(isValidId(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('should return true for numeric strings', () => {
    expect(isValidId('1')).toBe(true);
    expect(isValidId('123')).toBe(true);
  });

  it('should return false for zero', () => {
    expect(isValidId(0)).toBe(false);
    expect(isValidId('0')).toBe(false);
  });

  it('should return false for negative numbers', () => {
    expect(isValidId(-1)).toBe(false);
    expect(isValidId('-5')).toBe(false);
  });

  it('should return false for non-numbers', () => {
    expect(isValidId('abc')).toBe(false);
    expect(isValidId(null)).toBe(false);
    expect(isValidId(undefined)).toBe(false);
    expect(isValidId({})).toBe(false);
    expect(isValidId([])).toBe(false);
  });

  it('should return false for strings with trailing non-numeric characters', () => {
    expect(isValidId('12abc')).toBe(false);
    expect(isValidId('1 2')).toBe(false);
  });

  it('should return false for non-decimal numeric syntax', () => {
    expect(isValidId('1e3')).toBe(false);
    expect(isValidId('0x10')).toBe(false);
    expect(isValidId('0b10')).toBe(false);
    expect(isValidId('+7')).toBe(false);
    expect(isValidId(' 8 ')).toBe(false);
  });

  it('should return false for floats', () => {
    expect(isValidId(1.5)).toBe(false);
  });

  it('should handle edge cases', () => {
    expect(isValidId(NaN)).toBe(false);
    expect(isValidId(Infinity)).toBe(false);
  });
});

describe('validateInput - recursive nested validation', () => {
  it('should reject nested string exceeding MAX_STRING_LENGTH', () => {
    expect(() => validateInput({ nested: { long_string: 'A'.repeat(10001) } })).toThrow(
      /exceeds maximum length/
    );
  });

  it('should reject nested negative ID', () => {
    expect(() => validateInput({ nested: { site_id: -1 } })).toThrow(/must be a positive integer/);
  });

  it('should accept valid nested objects with short strings', () => {
    expect(() => validateInput({ nested: { valid: 'short' } })).not.toThrow();
  });

  it('should reject nested objects inside arrays with invalid IDs', () => {
    expect(() => validateInput({ arr: [{ site_id: 0 }] })).toThrow(/must be a positive integer/);
  });
});

describe('validateInput - nullable IDs', () => {
  const schemaFor = (fieldSchema: unknown) => ({
    type: 'object',
    properties: { after_site_id: fieldSchema },
  });
  const input = { after_site_id: null };
  const integerType = { type: ['integer', 'null'], minimum: 1 };
  const stringOrNumberError = 'Parameter "after_site_id" must be a string or number, got object';

  it.each([integerType, { type: ['string', 'null'] }, { type: 'null' }])(
    'accepts a null scalar ID with declared type $type',
    fieldSchema => {
      expect(() => validateInput(input, schemaFor(fieldSchema))).not.toThrow();
    }
  );

  it.each([
    ['no schema', undefined],
    ['no declared type', schemaFor({})],
    ['an inherited type', schemaFor(Object.create(integerType))],
    ['an integer type', schemaFor({ type: 'integer' })],
    ['an invalid type name', schemaFor({ type: ['null', 'bogus'] })],
    ['a non-string type', schemaFor({ type: ['null', 1] })],
    ['anyOf without a declared type', schemaFor({ anyOf: [{ type: 'null' }] })],
    ['oneOf without a declared type', schemaFor({ oneOf: [{ type: 'null' }] })],
  ])('rejects a null scalar ID with %s', (_case, schema) => {
    expect(() => validateInput(input, schema)).toThrow(stringOrNumberError);
  });

  it('rejects a null ID with a string-only type', () => {
    expect(() => validateInput(input, schemaFor({ type: 'string' }))).toThrow(
      'Parameter "after_site_id" must be a non-empty string'
    );
  });

  it('rejects a null element in an ID array with nullable items', () => {
    const schema = {
      type: 'object',
      properties: { site_ids: { type: 'array', items: integerType } },
    };
    expect(() => validateInput({ site_ids: [null] }, schema)).toThrow(
      'Element in "site_ids" must be a string or number, got object'
    );
  });

  it.each([0, -1, 1.5, true, {}, 'abc'])('rejects %j as a nullable integer ID', after_site_id => {
    expect(() => validateInput({ after_site_id }, schemaFor(integerType))).toThrow();
  });
});

describe('validateInput - declared maxLength', () => {
  const schemaFor = (fieldSchema: unknown, key = 'field') => ({
    type: 'object',
    properties: { [key]: fieldSchema },
  });

  const thrown = (fn: () => void): McpError => {
    try {
      fn();
    } catch (error) {
      return error as McpError;
    }
    throw new Error('expected validateInput to throw');
  };

  it('accepts a UUID in a string-typed request_id', () => {
    const schema = schemaFor({ type: 'string' }, 'request_id');
    expect(() =>
      validateInput({ request_id: '550e8400-e29b-41d4-a716-446655440000' }, schema)
    ).not.toThrow();
  });

  it.each([
    ['empty', ''],
    ['over 255 characters', 'a'.repeat(256)],
    ['containing a control character', 'abc\u0000def'],
  ])('rejects a %s string-typed request_id', (_case, request_id) => {
    const schema = schemaFor({ type: 'string' }, 'request_id');
    expect(thrown(() => validateInput({ request_id }, schema)).message).toContain(
      'Parameter "request_id" must be a non-empty string of at most 255 characters without control characters'
    );
  });

  it('rejects a number in a string-only request_id', () => {
    const schema = schemaFor({ type: 'string' }, 'request_id');
    expect(thrown(() => validateInput({ request_id: 7 }, schema)).message).toContain(
      'Parameter "request_id" must be a non-empty string'
    );
  });

  it('keeps the positive-integer rule for integer-typed site_id', () => {
    const schema = schemaFor({ type: 'integer' }, 'site_id');
    expect(thrown(() => validateInput({ site_id: 'abc-uuid' }, schema)).message).toContain(
      'Parameter "site_id" must be a positive integer'
    );
  });

  it.each([{ type: {} }, { type: ['string', 7] }, { type: ['string', 'bogus'] }, { type: 42 }])(
    'falls back to the positive-integer rule for malformed type $type',
    fieldSchema => {
      const schema = schemaFor(fieldSchema, 'request_id');
      expect(thrown(() => validateInput({ request_id: 'abc-uuid' }, schema)).message).toContain(
        'Parameter "request_id" must be a positive integer'
      );
    }
  );

  it('accepts numbers and strings in an integer/string id union', () => {
    const schema = schemaFor({ type: ['integer', 'string'] }, 'request_id');
    expect(() => validateInput({ request_id: 7 }, schema)).not.toThrow();
    expect(() => validateInput({ request_id: 'abc' }, schema)).not.toThrow();
  });

  it('uses string-typed items for plural ids', () => {
    const schema = schemaFor({ type: 'array', items: { type: 'string' } }, 'request_ids');
    expect(() => validateInput({ request_ids: ['abc-uuid', 'def-uuid'] }, schema)).not.toThrow();
    expect(
      thrown(() => validateInput({ request_ids: ['abc\u0000def'] }, schema)).message
    ).toContain(
      'Element in "request_ids" must be a non-empty string of at most 255 characters without control characters'
    );
  });

  it('falls back to the positive-integer rule for malformed plural id item type', () => {
    const schema = schemaFor(
      { type: 'array', items: { type: ['string', 'bogus'] } },
      'request_ids'
    );
    expect(thrown(() => validateInput({ request_ids: ['abc-uuid'] }, schema)).message).toContain(
      'Element in "request_ids" must be a positive integer'
    );
  });

  it('enforces a declared maxLength below 255 on a string id', () => {
    const schema = schemaFor({ type: 'string', maxLength: 10 }, 'request_id');
    expect(() => validateInput({ request_id: 'a'.repeat(10) }, schema)).not.toThrow();
    expect(thrown(() => validateInput({ request_id: 'a'.repeat(11) }, schema)).message).toContain(
      '10 characters, from the tool schema'
    );
  });

  it('keeps the positive-integer rule for a format-only id schema', () => {
    const schema = schemaFor({ format: 'uuid' }, 'request_id');
    expect(
      thrown(() => validateInput({ request_id: '550e8400-e29b-41d4-a716-446655440000' }, schema))
        .message
    ).toContain('Parameter "request_id" must be a positive integer');
  });

  it('accepts a UUID in a string-typed uuid-format request_id', () => {
    const schema = schemaFor({ type: 'string', format: 'uuid' }, 'request_id');
    expect(() =>
      validateInput({ request_id: '550e8400-e29b-41d4-a716-446655440000' }, schema)
    ).not.toThrow();
  });

  it('keeps the 10000 default when the property declares no maxLength', () => {
    const schema = schemaFor({ type: 'string' });
    expect(() => validateInput({ field: 'a'.repeat(10000) }, schema)).not.toThrow();
    const error = thrown(() => validateInput({ field: 'a'.repeat(10001) }, schema));
    expect(error.message).toContain('10000 characters, default limit');
    expect(error.data).toEqual({ parameter: 'field', maxLength: 10000, limitSource: 'default' });
  });

  it('honors a declared maxLength above the default, up to the limit', () => {
    const schema = schemaFor({ type: 'string', maxLength: 20000 });
    expect(() => validateInput({ field: 'a'.repeat(20000) }, schema)).not.toThrow();
    const error = thrown(() => validateInput({ field: 'a'.repeat(20001) }, schema));
    expect(error.message).toContain('20000 characters, from the tool schema');
    expect(error.data).toEqual({ parameter: 'field', maxLength: 20000, limitSource: 'schema' });
  });

  it('honors a declared maxLength below the default', () => {
    const schema = schemaFor({ type: 'string', maxLength: 100 });
    expect(() => validateInput({ field: 'a'.repeat(100) }, schema)).not.toThrow();
    expect(() => validateInput({ field: 'a'.repeat(101) }, schema)).toThrow(
      /100 characters, from the tool schema/
    );
  });

  it('accepts the base64 plugin package size from issue #74', () => {
    const schema = schemaFor({ type: 'string', maxLength: 34952536 });
    expect(() => validateInput({ field: 'a'.repeat(34952536) }, schema)).not.toThrow();
  });

  it.each([
    ['a numeric string', '20000'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['a negative number', -20000],
    ['zero', 0],
    ['a fraction', 20000.5],
    ['a number above MAX_SAFE_INTEGER', 2 ** 53],
    ['null', null],
    ['a boolean', true],
    ['an object', { value: 20000 }],
    ['an array', [20000]],
  ])('falls back to the default when maxLength is %s', (_label, maxLength) => {
    const schema = schemaFor({ type: 'string', maxLength });
    expect(() => validateInput({ field: 'a'.repeat(10000) }, schema)).not.toThrow();
    const error = thrown(() => validateInput({ field: 'a'.repeat(10001) }, schema));
    expect(error.data).toEqual({ parameter: 'field', maxLength: 10000, limitSource: 'default' });
  });

  it.each([
    ['a null schema', null],
    ['a string schema', 'object'],
    ['an array schema', [{ maxLength: 20000 }]],
    ['non-object properties', { properties: 'field' }],
    ['array properties', { properties: [{ maxLength: 20000 }] }],
    ['a non-object property schema', { properties: { field: 20000 } }],
    [
      'an inherited property schema',
      { properties: Object.create({ field: { maxLength: 20000 } }) },
    ],
    ['an inherited maxLength', { properties: { field: Object.create({ maxLength: 20000 }) } }],
  ])('falls back to the default for %s', (_label, schema) => {
    expect(() => validateInput({ field: 'a'.repeat(10001) }, schema)).toThrow(
      /10000 characters, default limit/
    );
  });

  it('clamps a declared maxLength above the ceiling', () => {
    const schema = schemaFor({ type: 'string', maxLength: 2 ** 40 });
    expect(() =>
      validateInput({ field: 'a'.repeat(MAX_DECLARED_STRING_LENGTH) }, schema)
    ).not.toThrow();
    const error = thrown(() =>
      validateInput({ field: 'a'.repeat(MAX_DECLARED_STRING_LENGTH + 1) }, schema)
    );
    expect(error.message).toContain(`${MAX_DECLARED_STRING_LENGTH} characters, server ceiling`);
    expect(error.data).toEqual({
      parameter: 'field',
      maxLength: MAX_DECLARED_STRING_LENGTH,
      limitSource: 'ceiling',
    });
  });

  it('honors items.maxLength for array elements', () => {
    const schema = schemaFor({ type: 'array', items: { type: 'string', maxLength: 20000 } });
    expect(() => validateInput({ field: ['a'.repeat(20000)] }, schema)).not.toThrow();
    const error = thrown(() => validateInput({ field: ['a'.repeat(20001)] }, schema));
    expect(error.message).toContain('Element in "field"');
    expect(error.data).toEqual({ parameter: 'field', maxLength: 20000, limitSource: 'schema' });
  });

  it.each([
    ['missing items', { type: 'array' }],
    ['tuple items', { type: 'array', items: [{ maxLength: 20000 }] }],
    ['items with an invalid maxLength', { type: 'array', items: { maxLength: '20000' } }],
    ['maxLength on the array instead of items', { type: 'array', maxLength: 20000 }],
  ])('keeps the default for array elements with %s', (_label, fieldSchema) => {
    expect(() => validateInput({ field: ['a'.repeat(10001)] }, schemaFor(fieldSchema))).toThrow(
      /10000 characters, default limit/
    );
  });

  it('honors maxLength on nested object properties', () => {
    const schema = schemaFor({
      type: 'object',
      properties: { inner: { type: 'string', maxLength: 20000 } },
    });
    expect(() => validateInput({ field: { inner: 'a'.repeat(20000) } }, schema)).not.toThrow();
    expect(() => validateInput({ field: { inner: 'a'.repeat(20001) } }, schema)).toThrow(
      /20000 characters, from the tool schema/
    );
    // A sibling the nested schema does not declare keeps the default.
    expect(() => validateInput({ field: { other: 'a'.repeat(10001) } }, schema)).toThrow(
      /10000 characters, default limit/
    );
  });

  it('honors maxLength on properties of objects inside arrays', () => {
    const schema = schemaFor({
      type: 'array',
      items: { type: 'object', properties: { inner: { type: 'string', maxLength: 20000 } } },
    });
    expect(() => validateInput({ field: [{ inner: 'a'.repeat(20000) }] }, schema)).not.toThrow();
    expect(() => validateInput({ field: [{ inner: 'a'.repeat(20001) }] }, schema)).toThrow(
      /20000 characters, from the tool schema/
    );
  });

  it('does not apply a top-level maxLength to a same-named nested key', () => {
    const schema = {
      type: 'object',
      properties: {
        field: { type: 'string', maxLength: 20000 },
        nested: { type: 'object' },
      },
    };
    expect(() => validateInput({ nested: { field: 'a'.repeat(10001) } }, schema)).toThrow(
      /10000 characters, default limit/
    );
  });

  it('applies the default limit to strings inside nested arrays', () => {
    expect(() => validateInput({ field: [['a'.repeat(10000)]] })).not.toThrow();
    expect(() => validateInput({ field: [['a'.repeat(10001)]] })).toThrow(
      /10000 characters, default limit/
    );
  });

  it('honors items.items.maxLength for nested arrays', () => {
    const schema = schemaFor({
      type: 'array',
      items: { type: 'array', items: { type: 'string', maxLength: 20000 } },
    });
    expect(() => validateInput({ field: [['a'.repeat(20000)]] }, schema)).not.toThrow();
    expect(() => validateInput({ field: [['a'.repeat(20001)]] }, schema)).toThrow(
      /20000 characters, from the tool schema/
    );
  });

  it('enforces element count and depth limits on nested arrays', () => {
    expect(() => validateInput({ field: [new Array(1001).fill('x')] })).toThrow(
      /too many elements/
    );
    // Same accounting as objects: the property itself is level 1, so five
    // nested arrays fit and a sixth does not.
    let deep: unknown = 'x';
    for (let i = 0; i < 5; i++) deep = [deep];
    expect(() => validateInput({ field: deep })).not.toThrow();
    expect(() => validateInput({ field: [deep] })).toThrow(/maximum nesting depth/);
  });
});

describe('RateLimiter - AbortSignal support', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should abort immediately when signal is already aborted', async () => {
    const limiter = new RateLimiter(2);

    // Exhaust tokens so acquire() must wait
    await limiter.acquire();
    await limiter.acquire();

    const controller = new AbortController();
    controller.abort();

    await expect(limiter.acquire(controller.signal)).rejects.toThrow(
      'Rate limiter acquire aborted'
    );
  });

  it('should abort a pending acquire when signal fires during wait', async () => {
    const limiter = new RateLimiter(2);

    // Exhaust tokens
    await limiter.acquire();
    await limiter.acquire();

    const controller = new AbortController();
    const acquirePromise = limiter.acquire(controller.signal);

    // Abort while waiting for token refill
    controller.abort();

    await expect(acquirePromise).rejects.toThrow('Rate limiter acquire aborted');
  });
});
