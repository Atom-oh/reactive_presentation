import { afterEach, describe, expect, it, vi } from 'vitest';
import { desiredRoute, reconcileRoute } from '../api/src/deck-route.js';
import type { DeckItem } from '../api/src/store.js';

const deck = (d: Partial<DeckItem> = {}): DeckItem => ({
  slug: 'deck-a',
  ownerSub: 'o',
  editors: [],
  title: 't',
  tags: [],
  entry: 'index.html',
  headRev: 1,
  headVid: 'v1-aaaaaaaa',
  createdAt: 'c',
  updatedAt: 'u',
  ...d,
});

/** A KVS stand-in plus a scripted sequence of consistent reads (the last one repeats). */
function harness(reads: (DeckItem | null)[], onApply?: (n: number) => void) {
  const kvs = new Map<string, string>([['deck-a', 'd:v0-stale']]);
  const ops: string[] = [];
  let i = 0;
  let applies = 0;
  const edgeMap = {
    get: vi.fn(async () => undefined),
    list: vi.fn(async () => []),
    put: vi.fn(async (k: string, v: string) => {
      kvs.set(k, v);
      ops.push(`put ${v}`);
      onApply?.(++applies);
    }),
    remove: vi.fn(async (k: string) => {
      kvs.delete(k);
      ops.push('remove');
      onApply?.(++applies);
    }),
  };
  const readDeck = vi.fn(async () => structuredClone(reads[Math.min(i++, reads.length - 1)]));
  return { kvs, ops, edgeMap, readDeck };
}

afterEach(() => vi.restoreAllMocks());

describe('desiredRoute', () => {
  it('is d:<headVid> only for a live deck with a head version', () => {
    expect(desiredRoute(deck())).toBe('d:v1-aaaaaaaa');
    expect(desiredRoute(deck({ deleted: true }))).toBeUndefined();
    expect(desiredRoute(deck({ takenDown: true }))).toBeUndefined();
    expect(desiredRoute(deck({ headVid: undefined }))).toBeUndefined();
    expect(desiredRoute(null)).toBeUndefined();
  });

  it('is p:<customer>:<headVid> for a live customer deck, else no key', () => {
    expect(desiredRoute(deck({ customer: 'acme', headVid: 'v2-bbbbbbbb' }))).toBe('p:acme:v2-bbbbbbbb');
    expect(desiredRoute(deck({ customer: 'acme', takenDown: true }))).toBeUndefined();
    expect(desiredRoute(deck({ customer: 'acme', deleted: true }))).toBeUndefined();
    expect(desiredRoute(deck({ customer: 'acme', headVid: undefined }))).toBeUndefined();
  });
});

describe('reconcileRoute for a customer deck', () => {
  it('puts p:<customer>:<headVid>', async () => {
    const h = harness([deck({ customer: 'acme' })]);
    await reconcileRoute('deck-a', h);
    expect(h.kvs.get('deck-a')).toBe('p:acme:v1-aaaaaaaa');
  });
});

describe('reconcileRoute', () => {
  it('puts d:<headVid> for a live deck and stops once a re-read agrees', async () => {
    const h = harness([deck()]);
    await reconcileRoute('deck-a', h);
    expect(h.kvs.get('deck-a')).toBe('d:v1-aaaaaaaa');
    expect(h.ops).toEqual(['put d:v1-aaaaaaaa']);
    expect(h.readDeck).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['deleted', deck({ deleted: true })],
    ['taken down', deck({ takenDown: true })],
    ['unreleased', deck({ unreleased: true })],
    ['missing', null],
  ])('removes the key for a %s deck', async (_, d) => {
    const h = harness([d]);
    await reconcileRoute('deck-a', h);
    expect(h.kvs.has('deck-a')).toBe(false);
  });

  it('ends absent when a DELETE lands between its read and its put', async () => {
    const h = harness([deck(), deck({ deleted: true })]);
    await reconcileRoute('deck-a', h);
    expect(h.ops).toEqual(['put d:v1-aaaaaaaa', 'remove']);
    expect(h.kvs.has('deck-a')).toBe(false);
  });

  it('ends on the newest vid when headVid changes during reconcile', async () => {
    const h = harness([deck(), deck({ headRev: 2, headVid: 'v2-bbbbbbbb' })]);
    await reconcileRoute('deck-a', h);
    expect(h.kvs.get('deck-a')).toBe('d:v2-bbbbbbbb');
  });

  it('throws route_unsettled after 3 passes on a flapping deck', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const flap = [deck(), deck({ deleted: true })];
    const h = harness(Array.from({ length: 10 }, (_, n) => flap[n % 2]));
    await expect(reconcileRoute('deck-a', h)).rejects.toMatchObject({ status: 500, code: 'route_unsettled' });
    expect(h.ops).toEqual(['put d:v1-aaaaaaaa', 'remove', 'put d:v1-aaaaaaaa']);
    expect(h.readDeck).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledOnce();
  });
});
