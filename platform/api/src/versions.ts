import { folderChange } from './folders.js';
import { createHash } from 'node:crypto';
import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { canPublishAtAll, type Caller } from './auth.js';
import { httpStatus, s3 } from './aws-clients.js';
import { contentTypeFor } from './content-type.js';
import { canEdit, forbidden, loadVisibleDeck, notFound, staleBase } from './deck-access.js';
import { reconcileRoute } from './deck-route.js';
import { isDeckRelativePath } from './decks.js';
import { requiredEnv } from './env.js';
import { HttpError } from './http-error.js';
import { publishListings } from './listings.js';
import { manifestKey, readManifest, readManifestText, type ManifestEntry } from './manifest.js';
import { mapLimit } from './map-limit.js';
import { parsePresentationMd } from './metadata.js';
import { requestPdf } from './pdf.js';
import { isSlideRuntime, withMobileViewer } from './mobile-viewer.js';
import { badRequest, objectBody, type Deps, type RouteContext, type RouteResult } from './route.js';
import { STATIC_PREFIXES } from './slug.js';
import {
  allOf,
  commitFirst,
  commitHead,
  type FirstPublication,
  DECK_NOT_DELETED,
  findVersionByRequestId,
  getDeck,
  headVidIs,
  updateDeck,
  type DeckItem,
  type VersionItem,
} from './store.js';

const S3_CONCURRENCY = 32;
const PRESIGN_SECONDS = 15 * 60;
// Only the edge key carries the vid; browsers see the stable /<slug>/ URL, so they must revalidate.
const DECK_OBJECT_CACHE = 'public, max-age=0, must-revalidate, s-maxage=31536000';
// Even a private browser cache must go through the password gate on the next visit.
const CUSTOMER_DECK_OBJECT_CACHE = 'private, no-store';
const SHORT_CACHE = 'public, max-age=300';
const SHA256_HEX = /^[0-9a-f]{64}$/;
// v4 only: its leading 8 hex are random, which the vid relies on (v7 starts with a timestamp).
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const blobKey = (sha256: string) => `blobs/${sha256}`;
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const tooLarge = (message: string) => new HttpError(413, 'too_large', message);
const badPath = (path: string) => new HttpError(400, 'bad_path', `bad path: ${JSON.stringify(path)}`);

function envLimit(name: string, fallback: number): number {
  const n = Number(process.env[name] || NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

const limits = () => ({
  files: envLimit('MAX_FILES', 2000),
  fileBytes: envLimit('MAX_FILE_BYTES', 100 * 1024 * 1024),
  versionBytes: envLimit('MAX_VERSION_BYTES', 1024 * 1024 * 1024),
});

type FileRef = { path: string; sha256: string; size: number };

// One file or folder on a normalisation- or case-insensitive filesystem (macOS, Windows).
const foldSegment = (s: string) => s.normalize('NFC').toUpperCase().toLowerCase();

/** False when `path` or one of its folders matches an earlier path that is spelled differently. */
function claimSpelling(spelled: Map<string, string>, path: string): boolean {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join('/');
    const key = parts.slice(0, i).map(foldSegment).join('/');
    const other = spelled.get(key);
    if (other !== undefined && other !== prefix) return false;
    spelled.set(key, prefix);
  }
  return true;
}

/** Validates `files`; sizes are read (and must be non-negative integers) only when `withSize`. */
function parseFiles(raw: unknown, withSize: boolean): FileRef[] {
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('files must be a non-empty array');
  if (raw.length > limits().files) throw tooLarge(`more than ${limits().files} files`);
  const seen = new Set<string>();
  const spelled = new Map<string, string>();
  return raw.map((f: unknown) => {
    const e = objectBody(f);
    if (typeof e.path !== 'string') throw badRequest('path must be a string');
    if (!isDeckRelativePath(e.path) || CONTROL_CHARS.test(e.path) || seen.has(e.path)) throw badPath(e.path);
    if (!claimSpelling(spelled, e.path)) throw badPath(e.path);
    seen.add(e.path);
    if (typeof e.sha256 !== 'string' || !SHA256_HEX.test(e.sha256)) throw badRequest('sha256 must be 64 lowercase hex');
    let size = 0;
    if (withSize) {
      if (typeof e.size !== 'number' || !Number.isSafeInteger(e.size) || e.size < 0) throw badRequest('invalid size');
      size = e.size;
    }
    return { path: e.path, sha256: e.sha256, size };
  });
}

function checkSizes(sizes: number[]): void {
  const lim = limits();
  if (sizes.some((s) => s > lim.fileBytes)) throw tooLarge(`a file is over ${lim.fileBytes} bytes`);
  if (sizes.reduce((a, b) => a + b, 0) > lim.versionBytes) throw tooLarge(`version is over ${lim.versionBytes} bytes`);
}

/** Owner or editor of a live deck who may publish; a taken-down deck is refused (R13). */
async function loadWritableDeck(slug: string, caller: Caller): Promise<DeckItem> {
  const deck = await loadVisibleDeck(slug, caller);
  if (!canEdit(deck, caller) || !canPublishAtAll(caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  if (deck.takenDown) throw new HttpError(403, 'taken_down');
  return deck;
}

const isNotFound = (e: unknown) =>
  e instanceof Error && (e.name === 'NotFound' || e.name === 'NoSuchKey' || httpStatus(e) === 404);

/** Stored size per blob hash; absent hashes map to undefined. */
async function blobSizes(hashes: string[]): Promise<Map<string, number | undefined>> {
  const bucket = requiredEnv('BUCKET');
  const sizes = await mapLimit(hashes, S3_CONCURRENCY, async (h) => {
    try {
      const r = await s3().send(new HeadObjectCommand({ Bucket: bucket, Key: blobKey(h) }));
      return r.ContentLength ?? 0;
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
  });
  return new Map(hashes.map((h, i) => [h, sizes[i]]));
}

/** Presigned PUTs for the blobs not yet stored, one per hash. */
async function presignMissingBlobs(files: FileRef[]) {
  const declared = new Map(files.map((f) => [f.sha256, f.size]));
  const stored = await blobSizes([...declared.keys()]);
  const bucket = requiredEnv('BUCKET');
  return Promise.all(
    [...declared]
      .filter(([h]) => stored.get(h) === undefined)
      .map(async ([sha256, size]) => {
        const checksum = Buffer.from(sha256, 'hex').toString('base64');
        const put = new PutObjectCommand({
          Bucket: bucket,
          Key: blobKey(sha256),
          ChecksumSHA256: checksum,
          ContentLength: size,
        });
        // Kept as signed headers so S3 rejects a body whose SHA-256 or length differs from the key.
        const url = await getSignedUrl(s3(), put, {
          expiresIn: PRESIGN_SECONDS,
          unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
        });
        return { sha256, url, headers: { 'x-amz-checksum-sha256': checksum } };
      }),
  );
}

export async function requestUploads({ caller, params, body }: RouteContext): Promise<RouteResult> {
  const files = parseFiles(objectBody(body).files, true);
  checkSizes(files.map((f) => f.size));
  await loadWritableDeck(params.slug, caller);
  return { status: 200, body: { uploads: await presignMissingBlobs(files) } };
}

/** Pairs each file with its stored blob size, or 400 `missing_blob` listing the absent hashes. */
async function storedEntries(files: FileRef[]): Promise<ManifestEntry[]> {
  const stored = await blobSizes([...new Set(files.map((f) => f.sha256))]);
  const missing = new Set<string>();
  const entries: ManifestEntry[] = [];
  for (const { path, sha256 } of files) {
    const size = stored.get(sha256);
    if (size === undefined) missing.add(sha256);
    else entries.push({ path, sha256, size });
  }
  if (missing.size > 0) {
    throw new HttpError(400, 'missing_blob', 'blobs are not uploaded', { missing: [...missing].sort() });
  }
  checkSizes(entries.map((e) => e.size));
  return entries;
}

function copyBlobs(entries: ManifestEntry[], keyPrefix: string, cacheControl: string): Promise<unknown[]> {
  const bucket = requiredEnv('BUCKET');
  return mapLimit(entries, S3_CONCURRENCY, async (e) => {
    const destination = {
      Bucket: bucket,
      Key: `${keyPrefix}${e.path}`,
      ContentType: contentTypeFor(e.path),
      CacheControl: cacheControl,
    };
    if (keyPrefix.startsWith('decks/') && isSlideRuntime(e.path)) {
      const object = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: blobKey(e.sha256) }));
      if (!object.Body) throw new Error('missing slide runtime body');
      const source = Buffer.from(await object.Body.transformToByteArray());
      return s3().send(new PutObjectCommand({ ...destination, Body: withMobileViewer(source) }));
    }
    return s3().send(
      new CopyObjectCommand({
        ...destination,
        CopySource: `${bucket}/${blobKey(e.sha256).split('/').map(encodeURIComponent).join('/')}`,
        MetadataDirective: 'REPLACE',
      }),
    );
  });
}

const OPTIONAL_META = ['description', 'duration', 'level', 'event', 'date', 'lang'] as const;

async function applyPresentationMeta(slug: string, vid: string, sha256: string): Promise<void> {
  const obj = await s3().send(new GetObjectCommand({ Bucket: requiredEnv('BUCKET'), Key: blobKey(sha256) }));
  const meta = parsePresentationMd((await obj.Body?.transformToString()) ?? '');
  if (!meta) return;
  const { title, ...rest } = meta;
  // A field dropped from the front matter must not stay published from an older rev.
  const cleared = OPTIONAL_META.filter((k) => rest[k] === undefined);
  try {
    // Only the commit that is still head writes metadata, so a late older commit cannot overwrite a newer one.
    await updateDeck(
      slug,
      { ...rest, title: title || undefined, updatedAt: new Date().toISOString() },
      allOf(DECK_NOT_DELETED, headVidIs(vid)),
      cleared,
    );
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 409)) throw e;
  }
}

/** The deck is already live: without its PDF the button prints instead, so a failure must not fail the publish. */
async function queuePdf(slug: string, vid: string): Promise<void> {
  const functionName = process.env.PDF_FUNCTION;
  if (!functionName) return;
  try {
    const deck = await getDeck(slug);
    if (deck?.headVid === vid) await requestPdf(functionName, deck);
  } catch (error) {
    console.error('pdf not queued', { slug, vid, error });
  }
}

/** Everything after the transaction; idempotent, so a requestId repeat runs it again (R17). */
async function finishCommit(slug: string, vid: string, manifest: ManifestEntry[], deps: Deps): Promise<void> {
  const md = manifest.find((e) => e.path === '_presentation.md');
  if (md) await applyPresentationMeta(slug, vid, md.sha256);
  await reconcileRoute(slug, deps);
  await publishListings(deps.edgeMap);
  await queuePdf(slug, vid);
}

async function repeatCommit(version: VersionItem, deps: Deps): Promise<RouteResult> {
  await finishCommit(version.slug, version.vid, await readManifest(version.slug, version.vid), deps);
  return { status: 200, body: { rev: version.rev, vid: version.vid } };
}

const isPreconditionFailed = (e: unknown) =>
  e instanceof Error && (e.name === 'PreconditionFailed' || httpStatus(e) === 412);

/**
 * Claims `decks/<slug>/<vid>/` by creating its manifest before any copy. An existing manifest with the
 * same body (a retry, or identical content) may proceed; a different one would overwrite an immutable prefix.
 */
async function claimVid(slug: string, vid: string, manifestJson: string): Promise<void> {
  try {
    await s3().send(
      new PutObjectCommand({
        Bucket: requiredEnv('BUCKET'),
        Key: manifestKey(slug, vid),
        Body: manifestJson,
        ContentType: 'application/json',
        IfNoneMatch: '*',
      }),
    );
  } catch (e) {
    if (!isPreconditionFailed(e)) throw e;
    if ((await readManifestText(slug, vid)) !== manifestJson) {
      throw new HttpError(409, 'vid_collision', 'another commit holds this version id; retry with a new requestId');
    }
  }
}

export async function commitVersion(
  { caller, params, body, deps }: RouteContext, titleOverride?: string, initial?: FirstPublication,
): Promise<RouteResult> {
  const b = objectBody(body);
  const baseRev = b.baseRev;
  if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0) throw badRequest('invalid baseRev');
  if (typeof b.requestId !== 'string' || !UUID_V4.test(b.requestId)) throw badRequest('requestId must be a v4 UUID');
  const requestId = b.requestId.toLowerCase();
  const files = parseFiles(b.files, false);
  const deck = initial?.deck ?? await loadWritableDeck(params.slug, caller);
  const slug = deck.slug;

  const prior = initial ? null : await findVersionByRequestId(slug, requestId);
  if (prior) return repeatCommit(prior, deps);
  // Early check only; the transaction below is the real guard.
  if (baseRev !== deck.headRev) throw staleBase(deck.headRev);
  const change = await folderChange(deck, b);

  const manifest = (await storedEntries(files)).sort((x, y) => byCodeUnit(x.path, y.path));

  const rev = baseRev + 1;
  const vid = `v${rev}-${requestId.replace(/-/g, '').slice(0, 8)}`;
  const manifestJson = JSON.stringify(manifest);
  await claimVid(slug, vid, manifestJson);
  // A losing commit leaves this prefix orphaned; it is never routed.
  await copyBlobs(manifest, `decks/${slug}/${vid}/`, deck.customer ? CUSTOMER_DECK_OBJECT_CACHE : DECK_OBJECT_CACHE);

  const version: VersionItem = {
    slug,
    rev,
    vid,
    requestId,
    createdBy: caller.sub,
    createdAt: new Date().toISOString(),
    contentHash: sha256Hex(manifestJson),
    fileCount: manifest.length,
    titleAtCommit: titleOverride ?? deck.title,
    bytes: manifest.reduce((a, e) => a + e.size, 0),
  };
  const committed = initial ? await commitFirst(version, initial) : await commitHead(version, titleOverride, change);
  if (!committed) {
    // A duplicate of this same request may have won.
    const raced = await findVersionByRequestId(slug, requestId);
    if (initial) {
      if (!raced || raced.createdBy !== caller.sub) throw new HttpError(409, 'conflict');
      await loadWritableDeck(slug, caller);
    }
    if (raced) return repeatCommit(raced, deps);
    const latest = await getDeck(slug);
    if (change && (!latest || latest.deleted)) throw notFound();
    if (change && latest?.takenDown) throw new HttpError(403, 'taken_down');
    if (change && latest?.headRev === baseRev) {
      throw new HttpError(409, latest.folderRevision === deck.folderRevision ? 'conflict' : 'folder_changed');
    }
    throw staleBase(latest?.headRev ?? 0);
  }
  await finishCommit(slug, vid, manifest, deps);
  return { status: 201, body: { rev, vid } };
}

export async function requestAdminUploads({ caller, body }: RouteContext): Promise<RouteResult> {
  if (!caller.isAdmin) throw forbidden();
  const files = parseFiles(objectBody(body).files, true);
  checkSizes(files.map((f) => f.size));
  return { status: 200, body: { uploads: await presignMissingBlobs(files) } };
}

const STATIC_TARGETS = new Set(['static', 'meta', 'hub']);
// sitemap.xml, catalog.json and config.json are written by the API or the deploy.
const UPLOADABLE_META = new Set(['robots.txt']);

/**
 * Copies uploaded blobs to `static/`, `meta/` or `hub/` (R20). Under `static` each top-level segment
 * must be a reserved static prefix, so no deck can ever claim its edge key, and gets KVS `s` after the copy.
 */
export async function publishStatic({ caller, body, deps }: RouteContext): Promise<RouteResult> {
  if (!caller.isAdmin) throw forbidden();
  const b = objectBody(body);
  const target = b.target;
  if (typeof target !== 'string' || !STATIC_TARGETS.has(target)) throw badRequest('target must be static, meta or hub');
  const files = parseFiles(b.files, false);
  const segments = [...new Set(files.map((f) => f.path.split('/')[0]))];
  if (target === 'meta') {
    for (const f of files) if (!UPLOADABLE_META.has(f.path)) throw badPath(f.path);
  }
  if (target === 'static') {
    for (const f of files) if (!STATIC_PREFIXES.includes(f.path.split('/')[0])) throw badPath(f.path);
    // Any deck item, deleted ones included, owns its KVS key through reconcileRoute.
    for (const seg of segments) {
      if (await getDeck(seg)) throw new HttpError(409, 'deck_route', `${seg} is a deck`);
    }
  }
  const entries = await storedEntries(files);
  await copyBlobs(entries, `${target}/`, SHORT_CACHE);
  if (target === 'static') for (const seg of segments) await deps.edgeMap.put(seg, 's');
  return { status: 200, body: { target, copied: entries.length } };
}
