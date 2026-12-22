import { createHash } from 'node:crypto';
import { CopyObjectCommand, HeadObjectCommand, PutObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3';
import { httpStatus, s3 } from '../aws-clients.js';
import { staleBase } from '../deck-access.js';
import { createDeck } from '../decks.js';
import { requiredEnv } from '../env.js';
import { HttpError } from '../http-error.js';
import { mapLimit } from '../map-limit.js';
import type { RouteContext, RouteResult } from '../route.js';
import { getDeck } from '../store.js';
import { commitVersion } from '../versions.js';
import lock from '../../../pptx/converter.lock.json' with { type: 'json' };
import { folder, jobBucket, readObject, readReport, recordPublished, type Job } from './jobs.js';
import { checkPage, checkSvg, isImagePath } from './verify.js';

const PAGE_LIMIT = 32 * 1024 * 1024;
const FILE_LIMIT = 100 * 1024 * 1024;
const RUNTIME = new Map(Object.entries(lock.files).filter(([path]) => path.startsWith('_fw/4.0/')));

const unsafe = (what: string) => new HttpError(422, 'unsafe_output', `converted deck refused: ${what}`);
type Stored = { path: string; sha256: string };

/** Stores bytes this function read and checked. */
async function store(path: string, body: Buffer): Promise<Stored> {
  const sha256 = createHash('sha256').update(body).digest('hex');
  await s3().send(new PutObjectCommand({ Bucket: requiredEnv('BUCKET'), Key: `blobs/${sha256}`, Body: body }));
  return { path, sha256 };
}

/**
 * Copies a file without reading it. `blobs/` is shared by every deck and named by content, so the name has to be the
 * SHA-256 that S3 itself verified for these bytes, never one the converter reports.
 */
async function copy(from: string, path: string, expected?: string): Promise<Stored> {
  const source = { Bucket: jobBucket(), Key: from + path };
  let head: HeadObjectCommandOutput;
  try {
    head = await s3().send(new HeadObjectCommand({ ...source, ChecksumMode: 'ENABLED' }));
  } catch (error) {
    throw error instanceof Error && httpStatus(error) === 404 ? unsafe('missing file') : error;
  }
  const digest = Buffer.from(head.ChecksumSHA256 ?? '', 'base64');
  if (digest.length !== 32 || (head.ChecksumType && head.ChecksumType !== 'FULL_OBJECT')) throw unsafe('checksum');
  if ((head.ContentLength ?? Infinity) > FILE_LIMIT) throw unsafe('file size');
  const sha256 = digest.toString('hex');
  if (expected && sha256 !== expected) throw unsafe('framework file');
  await s3().send(new CopyObjectCommand({
    Bucket: requiredEnv('BUCKET'), Key: `blobs/${sha256}`,
    CopySource: `${source.Bucket}/${source.Key.split('/').map(encodeURIComponent).join('/')}`,
    CopySourceIfMatch: head.ETag, MetadataDirective: 'REPLACE',
  }));
  return { path, sha256 };
}

/** Checks a build and puts its files where commitVersion expects them. The converter's own manifest only lists names. */
export async function acceptBuild(jobId: string, buildId: string): Promise<Stored[]> {
  const root = `${folder(jobId)}build/${buildId}/`;
  const report = await readReport(`${root}result.json`);
  const listed = Array.isArray(report?.files) ? report.files.map(entry => (entry as { path?: unknown } | null)?.path) : [];
  const page = await readObject(`${root}files/index.html`, PAGE_LIMIT);
  if (!page || listed.length > 2000) throw unsafe('files');
  const html = page.toString('utf8');
  if (!page.equals(Buffer.from(html))) throw unsafe('encoding');
  const images = [...checkPage(html)];
  // The page decides what is published: its pictures and the framework. Anything else in the build stays private.
  if (images.some(path => !isImagePath(path) || !listed.includes(path))) throw unsafe('missing picture');
  const from = `${root}files/`;
  return [
    await store('index.html', page),
    ...await mapLimit(images, 16, async path => {
      if (!path.endsWith('.svg')) return copy(from, path);
      const svg = await readObject(from + path, 8 * 1024 * 1024);
      if (!svg) throw unsafe('missing picture');
      checkSvg(svg.toString('utf8'));
      return store(path, svg);
    }),
    ...await mapLimit([...RUNTIME], 6, ([path, sha256]) => copy(from, path, sha256)),
  ];
}

/**
 * Publishes a checked build through the same code as every other deck, so password, listings, PDF, versions and
 * deletion are the existing ones. A new job makes a new deck; publishing the job again updates that deck, unless
 * someone changed it in between.
 */
export async function publishBuild(ctx: RouteContext, job: Job, buildId: string): Promise<RouteResult> {
  const { slug } = job;
  const deck = await getDeck(slug);
  const retry = deck?.ownerSub === ctx.caller.sub && !deck.deleted;
  let baseRev = 0;
  if (deck) {
    if (!retry) throw new HttpError(409, 'slug_taken');
    if (job.published) {
      baseRev = job.published.buildId === buildId ? job.published.rev - 1 : job.published.rev;
      if (deck.headRev !== job.published.rev) throw staleBase(deck.headRev);
    } else if (deck.createdAt < job.createdAt || deck.headRev > 1 || (deck.customer ?? null) !== (job.customer ?? null)) {
      // An unrelated deck of the same owner. An empty one that another job left could even be public when this is not.
      throw new HttpError(409, 'slug_taken');
    }
  } else if (job.published) {
    throw new HttpError(409, 'slug_taken');
  }
  const files = await acceptBuild(job.jobId, buildId);
  if (!deck) await createDeck({ ...ctx, body: { slug, title: job.title, customer: job.customer, ...(job.folderId ? { folderId: job.folderId } : {}) } });
  // requestId = the build: a repeated request finds the version it made instead of making another.
  const result = await commitVersion({ ...ctx, params: { slug }, body: { baseRev, requestId: buildId, files } });
  const { rev, vid } = result.body as { rev: number; vid: string };
  await recordPublished(job, { rev, vid, buildId });
  return { status: 200, body: { slug, customer: job.customer, rev, path: `/${job.customer ? `${job.customer}/` : ''}${slug}/` } };
}
