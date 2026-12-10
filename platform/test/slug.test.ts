import { describe, expect, it } from 'vitest';
import { META_FILES, RESERVED_SLUGS, STATIC_PREFIXES, validateSlug } from '../api/src/slug.js';

describe('validateSlug', () => {
  it('accepts a normal slug', () => {
    expect(validateSlug('eks-hybrid-nodes-1h')).toEqual({ ok: true });
  });
  it('rejects bad formats', () => {
    for (const s of ['Eks', 'a', '-ab', 'a_b', '', 'x'.repeat(64)]) {
      expect(validateSlug(s)).toEqual({ ok: false, reason: 'format' });
    }
  });
  it('accepts the length bounds', () => {
    expect(validateSlug('ab')).toEqual({ ok: true });
    expect(validateSlug('a'.repeat(63))).toEqual({ ok: true });
  });
  it('rejects reserved words and static prefixes', () => {
    expect(validateSlug('api')).toEqual({ ok: false, reason: 'reserved' });
    expect(validateSlug('common')).toEqual({ ok: false, reason: 'reserved' });
    for (const p of STATIC_PREFIXES) {
      if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(p)) expect(RESERVED_SLUGS.has(p)).toBe(true);
    }
  });
  it('exposes meta files', () => {
    expect(META_FILES).toEqual(['robots.txt', 'sitemap.xml']);
  });
});
