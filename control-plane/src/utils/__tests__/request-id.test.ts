// @vitest-environment node
import { describe, it, expect } from 'vitest';

import { MAX_REQUEST_ID_LENGTH, normalizeRequestId } from '../request-id.js';

describe('normalizeRequestId (#342)', () => {
  it('keeps a valid id unchanged', () => {
    expect(normalizeRequestId('abc-123.A_b:C')).toBe('abc-123.A_b:C');
    expect(normalizeRequestId('a'.repeat(MAX_REQUEST_ID_LENGTH))).toBe(
      'a'.repeat(MAX_REQUEST_ID_LENGTH),
    );
  });

  it('rejects absent and non-string values', () => {
    expect(normalizeRequestId(undefined)).toBeUndefined();
    expect(normalizeRequestId(null)).toBeUndefined();
    expect(normalizeRequestId(42)).toBeUndefined();
  });

  it('takes the first value of a repeated header, like every other adoption edge', () => {
    expect(normalizeRequestId(['abc-123', 'other'])).toBe('abc-123');
    expect(normalizeRequestId(['has space', 'abc-123'])).toBeUndefined();
  });

  it('rejects an over-long id instead of truncating it', () => {
    expect(normalizeRequestId('a'.repeat(MAX_REQUEST_ID_LENGTH + 1))).toBeUndefined();
  });

  it('rejects an illegal character set', () => {
    expect(normalizeRequestId('')).toBeUndefined();
    expect(normalizeRequestId('has space')).toBeUndefined();
    expect(normalizeRequestId('<script>')).toBeUndefined();
    expect(normalizeRequestId('id\u0007ctrl')).toBeUndefined();
    expect(normalizeRequestId('é')).toBeUndefined();
  });
});
