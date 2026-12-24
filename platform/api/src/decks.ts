import { lookupFolder } from './folders.js';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { canPublishAtAll } from './auth.js';
import { cognito, s3 } from './aws-clients.js';
import { isCustomerValue } from './customer.js';
import { reconcileRoute } from './deck-route.js';
import { canEdit, canReadVersion, forbidden, isOwner, isPrivileged, loadDeck, loadVisibleDeck, notFound, staleBase } from './deck-access.js';
import type { EdgeMap } from './edge-map.js';
import { requiredEnv } from './env.js';
import { HttpError } from './http-error.js';
import { publishListings } from './listings.js';
import { readManifest } from './manifest.js';
import { isSlideRuntime } from './mobile-viewer.js';
import { badRequest, isStringArray, objectBody, type RouteContext, type RouteResult } from './route.js';
import { validateSlug } from './slug.js';
import {
  allOf,
  DECK_NOT_DELETED,
  DECK_NOT_TAKEN_DOWN,
  editorsUnchanged,
  getDeck,
  getVersion,
  headRevIs,
  listUndeletedDecks,
  listVersions,
  putNewDeck,
  updateDeck,
  type DeckItem,
  type DeckPatch,
} from './store.js';

const PRESIGN_SECONDS = 15 * 60;

function deckView(d: DeckItem, privileged: boolean) {
  const { ownerSub, editors, deleted: _deleted, ...pub } = d;
  return privileged ? { ...pub, ownerSub, editors } : pub;
}

export async function getMe({ caller }: RouteContext): Promise<RouteResult> {
  const all = await listUndeletedDecks();
  const slugs = (pick: (d: DeckItem) => boolean) => all.filter(pick).map((d) => d.slug).sort();
  return {
    status: 200,
    body: {
      sub: caller.sub,
      name: caller.name,
      isAdmin: caller.isAdmin,
      owned: slugs((d) => isOwner(d, caller)),
      editing: slugs((d) => !isOwner(d, caller) && d.editors.includes(caller.sub)),
    },
  };
}

/** A customer name that is a well-formed slug and a customer in the KVS, else 400 unknown_customer. */
async function knownCustomer(v: unknown, edgeMap: EdgeMap): Promise<string> {
  if (typeof v !== 'string' || !validateSlug(v).ok || !isCustomerValue(await edgeMap.get(v))) {
    throw new HttpError(400, 'unknown_customer');
  }
  return v;
}

export async function prepareDeck({ caller, body, deps }: RouteContext): Promise<DeckItem> {
  if (!canPublishAtAll(caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  const b = objectBody(body);
  if (typeof b.slug !== 'string') throw badRequest('slug is required');
  if (b.title !== undefined && typeof b.title !== 'string') throw badRequest('title must be a string');
  if (b.unreleased !== undefined && typeof b.unreleased !== 'boolean') throw badRequest('unreleased must be a boolean');
  const check = validateSlug(b.slug);
  if (!check.ok) throw new HttpError(400, check.reason === 'reserved' ? 'reserved' : 'invalid_slug');
  if (isCustomerValue(await deps.edgeMap.get(b.slug))) throw new HttpError(400, 'reserved');
  // `!== undefined`, not truthiness: `''` or `null` must fail, never fall back to a public deck.
  const customer = b.customer === undefined ? undefined : await knownCustomer(b.customer, deps.edgeMap);
  if (b.folderRevision !== undefined || (customer && b.folderId !== undefined)) throw badRequest();
  const folder = b.folderId == null ? undefined : await lookupFolder(b.folderId);
  const now = new Date().toISOString();
  const item: DeckItem = {
    slug: b.slug,
    ownerSub: caller.sub,
    editors: [],
    title: b.title || b.slug,
    tags: [],
    entry: 'index.html',
    headRev: 0,
    ...(folder && { folderId: folder.id, folderName: folder.name }),
    createdAt: now,
    updatedAt: now,
    ...(customer === undefined ? {} : { customer }),
    ...(b.unreleased ? { unreleased: true } : {}),
  };
  return item;
}

export async function createDeck(ctx: RouteContext): Promise<RouteResult> {
  const item = await prepareDeck(ctx);
  await putNewDeck(item);
  return { status: 201, body: deckView(item, true) };
}

export async function getDeckDetail({ caller, params }: RouteContext): Promise<RouteResult> {
  const deck = await loadVisibleDeck(params.slug, caller);
  const versions = (await listVersions(deck.slug)).filter(({ rev }) => canReadVersion(deck, caller, rev));
  return {
    status: 200,
    body: { ...deckView(deck, isPrivileged(deck, caller)), versions: versions.map(({ rev, createdAt }) => ({ rev, createdAt })) },
  };
}

export async function getDeckFiles({ caller, params, query }: RouteContext): Promise<RouteResult> {
  const deck = await loadVisibleDeck(params.slug, caller);
  let rev = deck.headRev;
  if (query.rev !== undefined) {
    if (!/^\d+$/.test(query.rev)) throw badRequest('rev must be a positive integer');
    rev = Number(query.rev);
  } else if (rev === 0) {
    throw new HttpError(404, 'no_versions');
  }
  const version = canReadVersion(deck, caller, rev) ? await getVersion(deck.slug, rev) : null;
  if (!version) throw notFound();

  const bucket = requiredEnv('BUCKET');
  const manifest = await readManifest(deck.slug, version.vid);

  const files = await Promise.all(
    manifest.map(async ({ path, sha256, size }) => ({
      path,
      sha256,
      size,
      // Runtime objects in decks/ carry the viewer. Pull the exact bytes in this authorised manifest.
      url: await getSignedUrl(s3(), new GetObjectCommand({
        Bucket: bucket,
        Key: isSlideRuntime(path) ? `blobs/${sha256}` : `decks/${deck.slug}/${version.vid}/${path}`,
      }), {
        expiresIn: PRESIGN_SECONDS,
      }),
    })),
  );
  return { status: 200, body: { rev, vid: version.vid, files } };
}

/** Relative path inside the deck folder: no leading `/`, no `\`, no empty or `..` segments. */
export function isDeckRelativePath(p: string): boolean {
  if (p === '' || p.startsWith('/') || p.includes('\\')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '..' && seg !== '.');
}

const PATCH_FIELDS: Record<string, (v: unknown) => boolean> = {
  title: (v) => typeof v === 'string' && v.trim() !== '',
  description: (v) => typeof v === 'string',
  tags: isStringArray,
  icon: (v) => typeof v === 'string',
  duration: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  entry: (v) => typeof v === 'string' && isDeckRelativePath(v),
};

export async function patchDeck({ caller, params, body, deps }: RouteContext): Promise<RouteResult> {
  const b = objectBody(body);
  const deck = await loadDeck(params.slug);
  if (!canEdit(deck, caller)) throw forbidden();
  const keys = Object.keys(b);
  if (keys.length === 0) throw badRequest('nothing to update');
  for (const k of keys) {
    // hasOwn: keys like `constructor` or `__proto__` must not resolve to Object.prototype.
    if (!Object.hasOwn(PATCH_FIELDS, k)) throw badRequest(`unknown field: ${k}`);
    if (!PATCH_FIELDS[k](b[k])) throw badRequest(`invalid ${k}`);
  }
  // SAFETY: every key was checked against PATCH_FIELDS, whose validators match DeckItem's field types.
  const patch = b as DeckPatch;
  const updated = await updateDeck(deck.slug, { ...patch, updatedAt: new Date().toISOString() }, DECK_NOT_DELETED);
  await publishListings(deps.edgeMap);
  return { status: 200, body: deckView(updated, true) };
}

/** Only a verified e-mail identifies a user: anyone can sign up or change to an unverified copy of it. */
async function subForEmail(email: string): Promise<string> {
  const subs: string[] = [];
  let token: string | undefined;
  do {
    // ListUsers cannot filter on email_verified, so page through every e-mail match.
    const r = await cognito().send(
      new ListUsersCommand({
        UserPoolId: requiredEnv('USER_POOL_ID'),
        Filter: `email = "${email}"`,
        Limit: 60,
        PaginationToken: token,
      }),
    );
    for (const u of r.Users ?? []) {
      const attr = (name: string) => u.Attributes?.find((a) => a.Name === name)?.Value;
      const sub = attr('sub');
      if (sub && attr('email_verified') === 'true') subs.push(sub);
    }
    token = r.PaginationToken;
  } while (token && subs.length < 2);
  if (subs.length !== 1) throw new HttpError(400, 'unknown_user', `unknown user: ${email}`);
  return subs[0];
}

export async function putEditors({ caller, params, body }: RouteContext): Promise<RouteResult> {
  const b = objectBody(body);
  const add = b.add ?? [];
  const remove = b.remove ?? [];
  if (!isStringArray(add) || !isStringArray(remove)) throw badRequest('add and remove must be string arrays');
  // These characters would escape the ListUsers filter string.
  if (add.some((e) => e.includes('"') || e.includes('\\'))) throw badRequest('invalid e-mail');
  const deck = await loadDeck(params.slug);
  if (!isOwner(deck, caller)) throw forbidden();

  const added: string[] = [];
  for (const email of add) added.push(await subForEmail(email));
  const drop = new Set(remove);
  const editors = [...new Set([...deck.editors, ...added])].filter((s) => !drop.has(s) && s !== deck.ownerSub);
  // Conditional on the list we read, so a concurrent edit (e.g. a removal) is never silently overwritten.
  const updated = await updateDeck(
    deck.slug,
    { editors, updatedAt: new Date().toISOString() },
    allOf(DECK_NOT_DELETED, editorsUnchanged(deck.editors)),
  );
  return { status: 200, body: { editors: updated.editors } };
}

/** Idempotent (R15): the owner or an admin may repeat it, so a retry clears a key a failed reconcile left. */
export async function deleteDeck({ caller, params, query, body, deps }: RouteContext, cleanupOnly = false): Promise<RouteResult> {
  if (!validateSlug(params.slug).ok) throw notFound();
  const deck = await getDeck(params.slug);
  if (!deck) throw notFound();
  if (!isOwner(deck, caller) && !caller.isAdmin) throw deck.deleted ? notFound() : forbidden();
  if (body !== undefined) throw badRequest('DELETE expects no body');
  const baseRev = query.baseRev === undefined ? undefined : Number(query.baseRev);
  if (query.baseRev !== undefined && (!/^\d+$/.test(query.baseRev) || !Number.isSafeInteger(baseRev))) {
    throw badRequest('invalid baseRev');
  }
  if (cleanupOnly) {
    if (baseRev === undefined) throw badRequest('baseRev is required for cleanup');
    if (deck.deleted !== true) throw new HttpError(409, 'not_deleted');
    if (baseRev !== deck.headRev) throw staleBase(deck.headRev);
  } else if (!deck.deleted) {
    if (baseRev !== undefined && baseRev !== deck.headRev) throw staleBase(deck.headRev);
    const guard = baseRev === undefined ? undefined : allOf(DECK_NOT_DELETED, headRevIs(baseRev));
    try {
      await updateDeck(deck.slug, { deleted: true, updatedAt: new Date().toISOString() }, guard);
    } catch (error) {
      if (!(error instanceof HttpError && error.code === 'conflict')) throw error;
      const latest = await getDeck(deck.slug);
      if (!latest) throw notFound();
      // A concurrent deletion still needs reconciliation, even if its response was lost.
      if (!latest.deleted) throw staleBase(latest.headRev);
    }
  }
  await reconcileRoute(deck.slug, deps);
  await publishListings(deps.edgeMap);
  return { status: 204 };
}

export async function takedownDeck({ caller, params, body, deps }: RouteContext): Promise<RouteResult> {
  if (!caller.isAdmin) throw forbidden();
  const b = objectBody(body);
  if (typeof b.hidden !== 'boolean') throw badRequest('hidden must be a boolean');
  const deck = await loadDeck(params.slug);
  // State first, then the edge follows DynamoDB (a deck deleted since the read fails here with 409).
  // Repeating the current state skips the write but still reconciles (R16), so a retry clears a failed KVS step.
  if ((deck.takenDown ?? false) !== b.hidden) {
    await updateDeck(deck.slug, { takenDown: b.hidden, updatedAt: new Date().toISOString() }, DECK_NOT_DELETED);
  }
  await reconcileRoute(deck.slug, deps);
  await publishListings(deps.edgeMap);
  return { status: 200, body: { slug: deck.slug, takenDown: b.hidden } };
}

/**
 * Makes an unreleased deck live at the address and audience it was created with. One way: nothing makes a released
 * deck unreleased again. `baseRev` is the version the owner looked at, so a newer one is never released unseen.
 * Repeating it reconciles again, so a retry finishes a failed KVS or listing step.
 */
export async function releaseDeck({ caller, params, body, deps }: RouteContext): Promise<RouteResult> {
  const { baseRev } = objectBody(body);
  if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 1) throw badRequest('invalid baseRev');
  let deck = await loadVisibleDeck(params.slug, caller);
  if (!isOwner(deck, caller) || !canPublishAtAll(caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  if (deck.takenDown) throw new HttpError(403, 'taken_down');
  if (deck.headRev !== baseRev) throw staleBase(deck.headRev);
  if (deck.unreleased) {
    deck = await updateDeck(
      deck.slug,
      { unreleased: false, releasedRev: baseRev, updatedAt: new Date().toISOString() },
      allOf(DECK_NOT_DELETED, DECK_NOT_TAKEN_DOWN, headRevIs(baseRev)),
    );
  }
  await reconcileRoute(deck.slug, deps);
  await publishListings(deps.edgeMap);
  return { status: 200, body: deckView(deck, true) };
}
