import type { DeckItem } from './store.js';

export type CatalogEntry = Pick<
  DeckItem,
  'slug' | 'title' | 'description' | 'tags' | 'icon' | 'entry' | 'duration' | 'level' | 'date' | 'updatedAt' | 'folderId' | 'folderName'
>;

// Explicit pick: owner, editors, event, audience and customer must never reach a catalog.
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
  ...(!d.customer && d.folderId && { folderId: d.folderId, folderName: d.folderName }),
});

/** Newest `date` first (undated last), then slug. */
function compareEntries(a: CatalogEntry, b: CatalogEntry): number {
  const da = a.date ?? '';
  const db = b.date ?? '';
  if (da !== db) return da < db ? 1 : -1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

/** Decks with a head version in one listing (`undefined` is the public one), newest first. */
export function catalogEntries(decks: DeckItem[], customer: string | undefined): CatalogEntry[] {
  return decks
    .filter((d) => d.headVid && d.customer === customer)
    .map(toEntry)
    .sort(compareEntries);
}
