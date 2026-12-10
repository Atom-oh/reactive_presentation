import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { listDecks, type DeckItem } from './store.js';

export type CatalogEntry = Pick<
  DeckItem,
  'slug' | 'title' | 'description' | 'tags' | 'icon' | 'entry' | 'duration' | 'level' | 'date' | 'updatedAt'
>;

// Explicit pick: owner, editors, event and audience must never reach the public catalog.
const toEntry = (d: DeckItem): CatalogEntry => ({
  slug: d.slug,
  title: d.title,
  description: d.description,
  tags: d.tags,
  icon: d.icon,
  entry: d.entry,
  duration: d.duration,
  level: d.level,
  date: d.date,
  updatedAt: d.updatedAt,
});

/** Newest `date` first (undated last), then slug. */
function compareEntries(a: CatalogEntry, b: CatalogEntry): number {
  const da = a.date ?? '';
  const db = b.date ?? '';
  if (da !== db) return da < db ? 1 : -1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

export async function buildCatalog(): Promise<CatalogEntry[]> {
  const live = await listDecks();
  return live.filter((d) => d.headVid).map(toEntry).sort(compareEntries);
}

export async function publishCatalog(): Promise<void> {
  const body = JSON.stringify(await buildCatalog());
  await s3().send(
    new PutObjectCommand({
      Bucket: requiredEnv('BUCKET'),
      Key: 'meta/catalog.json',
      Body: body,
      ContentType: 'application/json',
      CacheControl: 'public, max-age=60',
    }),
  );
}
