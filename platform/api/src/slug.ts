export const STATIC_PREFIXES: readonly string[] = [
  'common',
  'favicon.png',
  'CallOps',
  'architecture-diagrams',
  'eks-capabilities',
];

export const META_FILES = ['robots.txt', 'sitemap.xml'];

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'api',
  'assets',
  'hub',
  'download',
  'static',
  'meta',
  'decks',
  'blobs',
  'login',
  'admin',
  'mac',
  'relay',
  ...STATIC_PREFIXES,
]);

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

export type SlugCheck = { ok: true } | { ok: false; reason: 'format' | 'reserved' };

export function validateSlug(slug: string): SlugCheck {
  if (!SLUG_PATTERN.test(slug)) return { ok: false, reason: 'format' };
  if (RESERVED_SLUGS.has(slug)) return { ok: false, reason: 'reserved' };
  return { ok: true };
}
