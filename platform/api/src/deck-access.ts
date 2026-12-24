import { canPublishAtAll, type Caller } from './auth.js';
import { HttpError } from './http-error.js';
import { validateSlug } from './slug.js';
import { getDeck, type DeckItem } from './store.js';

export const notFound = () => new HttpError(404, 'not_found');
export const forbidden = () => new HttpError(403, 'forbidden');
export const staleBase = (headRev: number) => new HttpError(409, 'stale_base', 'base revision is not the head', { headRev });

// The API bypasses the viewer password and can issue direct S3 download URLs.
export function requireCustomerReader(caller: Caller): void {
  if (!caller.isAdmin && !canPublishAtAll(caller, process.env.PUBLISHER_GROUP)) throw forbidden();
}

export const isOwner = (d: DeckItem, c: Caller) => d.ownerSub === c.sub;
export const isEditor = (d: DeckItem, c: Caller) => d.editors.includes(c.sub);
export const canEdit = (d: DeckItem, c: Caller) => isOwner(d, c) || isEditor(d, c);
/** Owner, editors and admins see a deck's private fields, and the deck while it is taken down or unreleased. */
export const isPrivileged = (d: DeckItem, c: Caller) => canEdit(d, c) || c.isAdmin;

/** Versions from before a release were never public, so releasing a later one does not show them. */
export const canReadVersion = (d: DeckItem, c: Caller, rev: number) => rev >= (d.releasedRev ?? 0) || isPrivileged(d, c);

/** A deck that exists and is not deleted, else 404. */
export async function loadDeck(slug: string): Promise<DeckItem> {
  if (!validateSlug(slug).ok) throw notFound();
  const deck = await getDeck(slug);
  if (!deck || deck.deleted) throw notFound();
  return deck;
}

/** As loadDeck, but a taken-down or unreleased deck is 404 for anyone without privileges. */
export async function loadVisibleDeck(slug: string, caller: Caller): Promise<DeckItem> {
  const deck = await loadDeck(slug);
  if ((deck.takenDown || deck.unreleased) && !isPrivileged(deck, caller)) throw notFound();
  if (deck.customer) requireCustomerReader(caller);
  return deck;
}
