import { folderWrites, listFolders, lookupFolder, normalizeFolderName, resolvePublicFolder } from './folders.js';
import { createHash, randomUUID } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, type QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { canPublishAtAll } from './auth.js';
import { dynamo, s3 } from './aws-clients.js';
import { isCustomerValue } from './customer.js';
import { canEdit, forbidden, loadVisibleDeck, notFound } from './deck-access.js';
import { createDeck, prepareDeck } from './decks.js';
import { requiredEnv } from './env.js';
import { HttpError } from './http-error.js';
import { readManifest } from './manifest.js';
import { badRequest, objectBody, type RouteContext, type RouteResult } from './route.js';
import { validateSlug } from './slug.js';
import { getDeck, getVersion, listUndeletedDecks, type FirstPublication } from './store.js';
import { commitVersion } from './versions.js';

type Draft = {
  ownerSub: string;
  slug: string;
  title: string;
  text: string;
  notes: string;
  updatedAt: string;
  revision: number;
  deckName?: string;
  publicPath?: string;
  pathRequestId?: string;
};

const table = () => requiredEnv('TABLE_DRAFTS');
const conflict = () => new HttpError(409, 'draft_changed');

function key({ caller, params }: RouteContext) {
  if (!validateSlug(params.slug).ok) throw new HttpError(400, 'invalid_slug');
  return { ownerSub: caller.sub, slug: params.slug };
}

async function readDraft(ctx: RouteContext): Promise<Draft> {
  const { Item } = await dynamo().send(new GetCommand({ TableName: table(), Key: key(ctx), ConsistentRead: true }));
  if (!Item) throw notFound();
  return Item as Draft;
}

export async function workspace({ caller }: RouteContext): Promise<RouteResult> {
  const drafts = [];
  let cursor: QueryCommandOutput['LastEvaluatedKey'];
  do {
    const page = await dynamo().send(new QueryCommand({
      TableName: table(), ConsistentRead: true, ExclusiveStartKey: cursor,
      KeyConditionExpression: 'ownerSub = :owner',
      ExpressionAttributeValues: { ':owner': caller.sub },
      ProjectionExpression: 'slug, title, updatedAt, revision',
    }));
    drafts.push(...(page.Items ?? []));
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  const canPublish = canPublishAtAll(caller, process.env.PUBLISHER_GROUP);
  const decks = (await listUndeletedDecks())
    .filter(d => caller.isAdmin || (canEdit(d, caller) && (!d.customer || canPublish)))
    .map(d => ({
      slug: d.slug, title: d.title, headRev: d.headRev, customer: d.customer, takenDown: d.takenDown,
      unreleased: d.unreleased,
      folderId: d.folderId, folderRevision: d.folderRevision,
      editable: canEdit(d, caller), owned: d.ownerSub === caller.sub,
    }));
  // `unreleasedDecks`: POST /decks takes `unreleased` here. An older API ignores the field and makes a public deck.
  return { status: 200, body: { drafts, decks, canPublish, unreleasedDecks: true, folders: canPublish ? await listFolders() : [] } };
}

export async function getDraft(ctx: RouteContext): Promise<RouteResult> {
  const { pathRequestId: _request, ...draft } = await readDraft(ctx);
  return { status: 200, body: draft };
}

// Keep in sync with dashboard/deck-name.js and PublishDirectory.swift.
function normalizedSlug(raw: string) {
  const name = raw.trim().normalize('NFC');
  if (!name || name.length > 256 || /[\/\\\p{Cc}]/u.test(name) || name === '.' || name === '..') return null;
  const legacy = name.replaceAll('_', '-');
  if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(legacy)) return legacy;
  const stem = name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().slice(0, 38).replace(/^-|-$/g, '');
  return (stem || 'deck') + '-' + createHash('sha256').update(name).digest('hex').slice(0, 24);
}

export function deckSlug(raw: string) {
  const slug = normalizedSlug(raw);
  if (!slug) throw badRequest();
  return slug;
}

function pathFolder(slug: string, raw: string) {
  if (raw.length > 256) throw badRequest();
  const parts = raw.split('/');
  if (parts.length !== 2 || !parts[0].trim() || normalizedSlug(parts[1]) !== slug) {
    throw new HttpError(400, 'invalid_public_path');
  }
  return normalizeFolderName(parts[0]);
}

async function resolvePath(ctx: RouteContext, slug: string, raw: string) {
  if (!canPublishAtAll(ctx.caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  const name = pathFolder(slug, raw);
  if (await getDeck(slug)) throw new HttpError(409, 'slug_taken');
  if (isCustomerValue(await ctx.deps.edgeMap.get(slug))) throw new HttpError(409, 'reserved');
  return resolvePublicFolder(ctx, name);
}

export async function savePathDraft(ctx: RouteContext): Promise<RouteResult> {
  const { publicPath, revision } = objectBody(ctx.body);
  if (typeof publicPath !== 'string') throw badRequest();
  const { slug } = key(ctx);
  // A later route collision must not prevent saving edits to a private draft.
  if (revision === 0) await resolvePath(ctx, slug, publicPath);
  else pathFolder(slug, publicPath);
  return saveDraft(ctx, publicPath);
}

export async function saveDraft(ctx: RouteContext, publicPath?: string): Promise<RouteResult> {
  const body = objectBody(ctx.body);
  if (body.publicPath !== publicPath) throw new HttpError(400, 'invalid_public_path');
  const { title, text, notes, revision } = body;
  if (typeof title !== 'string' || !title.trim() || title.length > 160 ||
      typeof text !== 'string' || typeof notes !== 'string' ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) throw badRequest();
  if (Buffer.byteLength(text) + Buffer.byteLength(notes) > 350_000) throw new HttpError(413, 'too_large');
  if (body.deckName !== undefined && (typeof body.deckName !== 'string' || body.deckName.length > 256 ||
      deckSlug(body.deckName) !== ctx.params.slug)) throw badRequest();
  const item: Draft = {
    ...(typeof body.deckName === 'string' && { deckName: body.deckName }),
    ...(publicPath && { publicPath, deckName: publicPath.split('/')[1].trim(), pathRequestId: randomUUID() }),
    ...key(ctx), title: title.trim(), text, notes, revision: revision + 1, updatedAt: new Date().toISOString(),
  };
  if (!revision && !publicPath) {
    const existing = await getDeck(item.slug);
    if (existing && (existing.deleted || !canEdit(existing, ctx.caller) || existing.entry !== 'index.html')) {
      throw new HttpError(409, 'wrong_target');
    }
    if (!existing && isCustomerValue(await ctx.deps.edgeMap.get(item.slug))) throw new HttpError(409, 'reserved');
  }
  try {
    await dynamo().send(new PutCommand({
      TableName: table(), Item: item,
      ConditionExpression: revision
        ? 'revision = :prior AND ' + (publicPath ? 'attribute_exists(publicPath)' : 'attribute_not_exists(publicPath)')
        : 'attribute_not_exists(slug)',
      ExpressionAttributeValues: revision ? { ':prior': revision } : undefined,
    }));
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      throw revision ? conflict() : new HttpError(409, 'draft_exists');
    }
    throw error;
  }
  const { pathRequestId: _request, ...draft } = item;
  return { status: 200, body: draft };
}

const escapeText = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Only plain slide text and the title cross the publication boundary.
export function renderSlides({ title, text }: Pick<Draft, 'title' | 'text'>) {
  const slides = text.split(/^---\s*$/m).map(part => part.trim()).filter(Boolean);
  if (!slides.length || slides.length > 300) throw badRequest('invalid slide count');
  return `<!doctype html><html lang="ko" data-rp-web-slides="1"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<title>${escapeText(title)}</title><style>
html{scroll-snap-type:y proximity;background:#0f1117;color:#e8eaf0;font:clamp(18px,2.2vw,42px)/1.55 system-ui}
body{margin:0}section{min-height:100svh;padding:8vw;box-sizing:border-box;scroll-snap-align:start;
display:flex;flex-direction:column;justify-content:center;overflow-wrap:anywhere;background:linear-gradient(145deg,#242748,#10121c)}
h1{font-size:1.9em;line-height:1.2;margin:.4em 0}p{white-space:pre-wrap;margin:0}small{color:#b4afff}
@media (pointer:coarse) and (hover:none) {
  html { font-size:clamp(14pt,2.2vw,42px); height:100%; overflow:hidden; scroll-snap-type:none; }
  body {
    display:flex;
    height:100vh;
    height:100dvh;
    overflow-x:auto;
    overflow-y:hidden;
    scroll-snap-type:x mandatory;
    overscroll-behavior-x:contain;
    scrollbar-width:none;
  }
  section {
    flex:0 0 100%;
    min-width:0;
    height:100%;
    min-height:0;
    overflow-y:auto;
    scroll-snap-stop:always;
    justify-content:flex-start;
    padding:calc(6vmin + env(safe-area-inset-top)) calc(7vmin + env(safe-area-inset-right))
            calc(6vmin + env(safe-area-inset-bottom)) calc(7vmin + env(safe-area-inset-left));
  }
  section > * { flex-shrink:0; }
  small { display:none; }
  h1 { margin-top:auto; }
  p { margin-bottom:auto; }
}
</style>${slides.map((slide, i) => {
    const [heading, ...body] = escapeText(slide).split('\n');
    return `<section><small>${i + 1} / ${slides.length}</small><h1>${heading}</h1><p>${body.join('\n')}</p></section>`;
  }).join('')}</html>`;
}

export async function preview(ctx: RouteContext): Promise<RouteResult> {
  const { title, text } = objectBody(ctx.body);
  if (typeof title !== 'string' || typeof text !== 'string' || title.length > 160 || Buffer.byteLength(text) > 350_000) {
    throw badRequest();
  }
  return { status: 200, body: { html: renderSlides({ title, text }) } };
}

function target(ctx: RouteContext) {
  if (!canPublishAtAll(ctx.caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  const { customer, baseRev, requestId, folderId, folderRevision, unreleased } = objectBody(ctx.body);
  if (customer !== null && (typeof customer !== 'string' || !validateSlug(customer).ok)) throw badRequest();
  if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0 ||
      typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw badRequest();
  }
  if (customer && (folderId !== undefined || folderRevision !== undefined)) throw badRequest();
  // commitVersion checks `unreleased`: the caller saw a deck that is not public and expects it to stay so.
  return { customer: customer ?? undefined, baseRev, requestId, folderId, folderRevision, unreleased };
}

export async function previewPath(ctx: RouteContext): Promise<RouteResult> {
  if (!canPublishAtAll(ctx.caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  const draft = await readDraft(ctx);
  if (draft.revision !== objectBody(ctx.body).revision) throw conflict();
  if (!draft.publicPath) {
    // The transaction may have finished in another tab or before a lost response.
    if (!draft.pathRequestId) throw conflict();
    const first = await getVersion(draft.slug, 1);
    if (first?.requestId !== draft.pathRequestId || first.createdBy !== ctx.caller.sub) throw conflict();
    const deck = await loadVisibleDeck(draft.slug, ctx.caller);
    if (!canEdit(deck, ctx.caller) || deck.customer || deck.takenDown) throw conflict();
    return { status: 200, body: { slug: draft.slug, alreadyPublished: true } };
  }
  renderSlides(draft);
  const plan = await resolvePath(ctx, draft.slug, draft.publicPath);
  return { status: 200, body: { ...plan, slug: draft.slug, publicPath: draft.publicPath, requestId: draft.pathRequestId } };
}

async function commitSlides(ctx: RouteContext, draft: Draft, html: string, destination: object, initial?: FirstPublication) {
  const sha256 = createHash('sha256').update(html).digest('hex');
  await s3().send(new PutObjectCommand({ Bucket: requiredEnv('BUCKET'), Key: `blobs/${sha256}`, Body: html }));
  const files = [{ path: 'index.html', sha256 }];
  return commitVersion({ ...ctx, body: { ...destination, files } }, draft.title, initial);
}

export async function publishPath(ctx: RouteContext): Promise<RouteResult> {
  const destination = target(ctx);
  const body = objectBody(ctx.body);
  if (destination.customer || destination.baseRev !== 0 || destination.folderId !== undefined ||
      destination.folderRevision !== undefined) throw badRequest();
  const draft = await readDraft(ctx);
  if (draft.revision !== body.revision || draft.pathRequestId !== destination.requestId) throw conflict();
  const html = renderSlides(draft);
  if (!draft.publicPath) {
    // A response may have been lost after the transaction cleared the pending path.
    const version = await getVersion(draft.slug, 1);
    if (version?.requestId !== destination.requestId || version.createdBy !== ctx.caller.sub) throw conflict();
    return commitSlides(ctx, draft, html, destination);
  }
  const { folder, create } = await resolvePath(ctx, draft.slug, draft.publicPath);
  if (body.publicPath !== draft.publicPath || body.expectedId !== folder.id || body.create !== create) {
    throw new HttpError(409, 'folder_changed');
  }
  const deck = await prepareDeck({ ...ctx, body: { slug: draft.slug, title: draft.title } });
  return commitSlides(ctx, draft, html, destination, {
    deck: { ...deck, folderId: folder.id, folderName: folder.name },
    revision: draft.revision,
    folderWrites: create ? folderWrites(folder) : [],
  });
}

export async function publishDraft(ctx: RouteContext): Promise<RouteResult> {
  const destination = target(ctx);
  const draft = await readDraft(ctx);
  if (draft.publicPath || objectBody(ctx.body).publicPath !== undefined) throw new HttpError(409, 'wrong_target');
  if (draft.revision !== objectBody(ctx.body).revision) throw conflict();
  const html = renderSlides(draft);
  const { slug, title } = draft;
  const deck = await getDeck(slug);
  if (!deck) {
    if (destination.baseRev !== 0 || destination.unreleased !== undefined) throw conflict();
    if (destination.folderId !== undefined || destination.folderRevision !== undefined) {
      if (destination.folderRevision !== 0 || destination.folderId === undefined) throw badRequest();
      if (destination.folderId !== null) await lookupFolder(destination.folderId);
    }
    await createDeck({ ...ctx, body: { slug, title, customer: destination.customer } });
  } else {
    if (!canEdit(deck, ctx.caller) || deck.deleted || deck.takenDown) throw forbidden();
    if (deck.customer !== destination.customer || deck.entry !== 'index.html') throw new HttpError(409, 'wrong_target');
  }
  return commitSlides(ctx, draft, html, destination);
}

export async function restoreVersion(ctx: RouteContext): Promise<RouteResult> {
  const destination = target(ctx);
  const deck = await loadVisibleDeck(ctx.params.slug, ctx.caller);
  if (!canEdit(deck, ctx.caller) || deck.takenDown) throw forbidden();
  if (deck.customer !== destination.customer) throw new HttpError(409, 'wrong_target');
  const { rev } = objectBody(ctx.body);
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw badRequest();
  const version = await getVersion(deck.slug, rev);
  if (!version) throw notFound();
  const files = await readManifest(deck.slug, version.vid);
  return commitVersion({ ...ctx, body: { ...destination, files } }, version.titleAtCommit);
}
