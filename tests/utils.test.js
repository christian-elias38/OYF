import { describe, it, expect } from 'vitest';
import {
  ethiopianToGregorian,
  validateGregorianDate,
  normalizeCalendarDate,
  normalizeCompletionYear,
} from '../src/utils/dates.js';
import {
  signValue,
  verifySignedValue,
  encryptSecret,
  decryptSecret,
  generateTotpSecret,
  generateTotpCode,
  verifyTotp,
  canonicalJson,
} from '../src/utils/crypto.js';
import { detectAllowedFile } from '../src/middleware/upload.js';

describe('Ethiopian and Gregorian calendar conversions', () => {
  it('converts Meskerem 1, 2016 EC (non-leap) to 2023-09-12 GC', () => {
    expect(ethiopianToGregorian('2016-01-01')).toBe('2023-09-12');
  });

  it('converts Pagume 6, 2015 EC (leap year) to 2023-09-11 GC', () => {
    expect(ethiopianToGregorian('2015-13-06')).toBe('2023-09-11');
  });

  it('rejects Pagume 6 in a non-leap Ethiopian year', () => {
    expect(ethiopianToGregorian('2016-13-06')).toBeNull();
  });

  it('validates Gregorian dates strictly', () => {
    expect(validateGregorianDate('2024-02-29')).toBe('2024-02-29');
    expect(validateGregorianDate('2023-02-29')).toBeNull();
  });

  it('preserves exact entered date and calendar in normalizeCalendarDate', () => {
    const res = normalizeCalendarDate('1995-05-15', 'ethiopian');
    expect(res.calendar).toBe('ethiopian');
    expect(res.entered).toBe('1995-05-15');
    expect(res.gregorian).toBe('2003-01-23');
    expect(res.age).toBeGreaterThanOrEqual(20);
  });

  it('normalizes completion year across calendars', () => {
    const ec = normalizeCompletionYear('2016', 'ethiopian');
    expect(ec).toEqual({ entered: '2016', calendar: 'ethiopian', gregorianYear: 2024 });
  });
});

describe('Crypto, HMAC signing, AES-GCM and TOTP MFA', () => {
  it('signs and verifies session cookie values with tamper rejection', () => {
    const signed = signValue('abc-123');
    expect(verifySignedValue(signed)).toBe('abc-123');
    expect(verifySignedValue(`${signed}x`)).toBeNull();
  });

  it('encrypts and decrypts MFA secrets with AES-256-GCM', () => {
    const secret = generateTotpSecret();
    const enc = encryptSecret(secret);
    expect(enc).not.toContain(secret);
    expect(decryptSecret(enc)).toBe(secret);
  });

  it('generates and verifies 6-digit TOTP codes', () => {
    const secret = generateTotpSecret();
    const now = Date.now();
    const code = generateTotpCode(secret, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(verifyTotp(secret, code, 1, now)).toBe(true);
    expect(verifyTotp(secret, '000000', 0, now)).toBe(code === '000000');
  });

  it('canonicalizes JSON deterministically for idempotency hashing', () => {
    expect(canonicalJson({ b: 2, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":2}');
  });
});

describe('File magic-byte detection', () => {
  it('accepts PDF, PNG, and JPEG magic bytes and rejects HTML/scripts', () => {
    expect(detectAllowedFile(Buffer.from('%PDF-1.7\n...'), 'doc.pdf', 'application/pdf')?.mime).toBe('application/pdf');
    expect(
      detectAllowedFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'pic.png', 'image/png')?.mime
    ).toBe('image/png');
    expect(detectAllowedFile(Buffer.from('<html><script>alert(1)</script></html>'), 'evil.txt', 'text/plain')).toBeNull();
  });
});
