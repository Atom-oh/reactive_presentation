import type { EdgeMap } from './edge-map.js';
import { HttpError } from './http-error.js';
import { getDeck, type DeckItem } from './store.js';

export type ReconcileDeps = {
  edgeMap: EdgeMap;
  /** Must be a consistent read. */
  readDeck?: (slug: string) => Promise<DeckItem | null>;
};

const MAX_PASSES = 3;

/** The KVS value a deck should have while live: `p:<customer>:<headVid>` or `d:<headVid>`; else no key. */
export function desiredRoute(deck: DeckItem | null): string | undefined {
  if (!deck || deck.deleted || deck.takenDown || deck.unreleased || !deck.headVid) return undefined;
  return deck.customer ? `p:${deck.customer}:${deck.headVid}` : `d:${deck.headVid}`;
}

/**
 * Makes the edge key for `slug` match DynamoDB. Callers write deck state first, then call this.
 * Each pass applies the desired value and re-reads; a concurrent writer's change shows up in the
 * re-read, so whichever reconcile writes KVS last also verifies against the final state.
 */
export async function reconcileRoute(slug: string, deps: ReconcileDeps): Promise<void> {
  const read = deps.readDeck ?? getDeck;
  let want = desiredRoute(await read(slug));
  for (let pass = 1; ; pass++) {
    if (want === undefined) await deps.edgeMap.remove(slug);
    else await deps.edgeMap.put(slug, want);
    const now = desiredRoute(await read(slug));
    if (now === want) return;
    if (pass >= MAX_PASSES) {
      // Fail the request so its idempotent retry reconciles again (R17); HttpErrors are not logged upstream.
      console.warn(`reconcileRoute(${slug}): state still changing after ${MAX_PASSES} passes`);
      throw new HttpError(500, 'route_unsettled', 'edge route did not settle; retry');
    }
    want = now;
  }
}
