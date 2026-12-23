import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand, type ListObjectsV2CommandOutput } from '@aws-sdk/client-s3';
import { canPublishAtAll } from '../auth.js';
import { s3 } from '../aws-clients.js';
import { forbidden, notFound } from '../deck-access.js';
import { prepareDeck } from '../decks.js';
import { HttpError } from '../http-error.js';
import { canViewPasswords } from '../password-view.js';
import { badRequest, objectBody, type Route, type RouteContext, type RouteResult } from '../route.js';
import { getDeck } from '../store.js';
import { deckSlug } from '../workspace.js';
import {
  count, countUse, deleteJob, folder, getJob, jobBucket, KEEP_SECONDS, listJobs, MAX_RUNNING, patchJob, PIECE, putJob,
  readObject, readProgress, readReport, seconds, text, type Job, type Progress,
} from './jobs.js';
import { publishBuild } from './publish.js';
import { runConverter } from './run.js';

const FILE_LIMIT = 96 * 1024 * 1024; // worker/common.py
const KINDS = { pptx: 'pptxBytes', pdf: 'pdfBytes' } as const;
type Kind = keyof typeof KINDS;

/**
 * Who may publish today, except accounts on the password-view deny list: several people share the demo account, and
 * its jobs would show each of them the others' original files.
 */
function requireUser({ caller }: RouteContext): void {
  if (!canPublishAtAll(caller, process.env.PUBLISHER_GROUP) || !canViewPasswords(caller)) throw forbidden();
}

const own = (ctx: RouteContext) => getJob(ctx.caller.sub, ctx.params.job);
const pieces = (bytes = 0) => Math.ceil(bytes / PIECE);
const pieceKey = (job: Job, kind: Kind, n: number) => `${folder(job.jobId)}in/${kind}.${String(n).padStart(3, '0')}`;
const statusKey = (job: Job) => `${folder(job.jobId)}status.json`;
const buildKey = (job: Job, id: string) => `${folder(job.jobId)}build/${id}/`;

const fileSize = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw badRequest('invalid file size');
  if (value > FILE_LIMIT) throw new HttpError(413, 'too_large');
  return value;
};

const conversion = (job: Job): Promise<Progress> | undefined => (job.startedAt ? readProgress(statusKey(job), job.startedAt) : undefined);
const building = (job: Job) => (job.build ? readProgress(`${buildKey(job, job.build.id)}status.json`, job.build.startedAt) : undefined);
const busy = (progress?: Progress) => progress?.state === 'waiting' || progress?.state === 'running';

function view(job: Job, progress?: Progress) {
  const { jobId, title, slug, customer, folderId, createdAt, expiresAt, published } = job;
  return {
    id: jobId, title, slug, customer, folderId, createdAt, expiresAt, published: published && { rev: published.rev, buildId: published.buildId },
    progress: progress ?? { state: 'uploading' },
  };
}

async function list({ caller }: RouteContext): Promise<RouteResult> {
  const jobs = await listJobs(caller.sub);
  return { status: 200, body: { jobs: await Promise.all(jobs.map(async job => view(job, await conversion(job)))), keepDays: KEEP_SECONDS / 86400 } };
}

async function create(ctx: RouteContext): Promise<RouteResult> {
  const { name, customer, folderId, pptxBytes, pdfBytes } = objectBody(ctx.body);
  if (typeof name !== 'string') throw badRequest('name is required');
  const slug = deckSlug(name); // the same names as every other deck: Korean, capitals and symbols included
  const title = name.trim().normalize('NFC');
  const target = { ...(customer == null ? {} : { customer }), ...(folderId == null ? {} : { folderId }) };
  const deck = await prepareDeck({ ...ctx, body: { slug, title, ...target } });
  if (await getDeck(slug)) throw new HttpError(409, 'slug_taken');
  const job: Job = {
    ownerSub: ctx.caller.sub, jobId: randomUUID(), title, slug, customer: deck.customer, folderId: deck.folderId,
    pptxBytes: fileSize(pptxBytes), pdfBytes: pdfBytes == null ? undefined : fileSize(pdfBytes),
    createdAt: new Date().toISOString(), expiresAt: seconds() + KEEP_SECONDS,
  };
  await countUse(ctx.caller.sub, 'uploads');
  await putJob(job);
  return { status: 201, body: { ...view(job), pieceBytes: PIECE } };
}

/** One piece of a file. It passes through here, so the browser needs no address but the API's. */
async function putPiece(ctx: RouteContext): Promise<RouteResult> {
  const kind = ctx.params.kind as Kind;
  if (!Object.hasOwn(KINDS, kind) || !/^\d{1,3}$/.test(ctx.params.n)) throw notFound();
  const { data } = objectBody(ctx.body);
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw badRequest('data must be base64');
  const job = await own(ctx);
  if (job.startedAt) throw new HttpError(409, 'already_started');
  const bytes = job[KINDS[kind]] ?? 0;
  const n = Number(ctx.params.n);
  const body = Buffer.from(data, 'base64');
  if (n >= pieces(bytes) || body.length !== Math.min(PIECE, bytes - n * PIECE)) throw badRequest('wrong piece');
  await s3().send(new PutObjectCommand({ Bucket: jobBucket(), Key: pieceKey(job, kind, n), Body: body }));
  return { status: 204 };
}

async function uploaded(job: Job): Promise<boolean> {
  const sizes = new Map<string, number>();
  let token: string | undefined;
  do {
    const page: ListObjectsV2CommandOutput = await s3().send(new ListObjectsV2Command({
      Bucket: jobBucket(), Prefix: `${folder(job.jobId)}in/`, ContinuationToken: token,
    }));
    for (const { Key, Size } of page.Contents ?? []) sizes.set(Key ?? '', Size ?? 0);
    token = page.NextContinuationToken;
  } while (token);
  return (['pptx', 'pdf'] as const).every(kind => {
    const bytes = job[KINDS[kind]] ?? 0;
    return Array.from({ length: pieces(bytes) }, (_, n) => sizes.get(pieceKey(job, kind, n)) === Math.min(PIECE, bytes - n * PIECE)).every(Boolean);
  });
}

/** Conversions and builds share the converter's few places. Two requests at once can both pass; the three places in run.ts still hold. */
async function checkPlace(job: Job): Promise<void> {
  const others = (await listJobs(job.ownerSub)).filter(other => other.jobId !== job.jobId);
  const running = await Promise.all(others.map(async other => busy(await conversion(other)) || busy(await building(other))));
  if (running.filter(Boolean).length >= MAX_RUNNING) throw new HttpError(429, 'too_many_running');
}

async function start(ctx: RouteContext): Promise<RouteResult> {
  const job = await own(ctx);
  const progress = await conversion(job);
  if (progress && progress.state !== 'failed') throw new HttpError(409, 'already_started');
  if (!(await uploaded(job))) throw new HttpError(409, 'not_uploaded');
  await checkPlace(job);
  await countUse(ctx.caller.sub, 'conversions');
  await s3().send(new DeleteObjectCommand({ Bucket: jobBucket(), Key: statusKey(job) }));
  const startedAt = seconds();
  await patchJob(job, { startedAt }, 'startedAt');
  await runConverter(job, {
    runId: randomUUID(), startedAt, statusKey: statusKey(job), payload: {
      action: 'convert', title: job.title, parts: { pptx: pieces(job.pptxBytes), ...(job.pdfBytes ? { pdf: pieces(job.pdfBytes) } : {}) },
    },
  });
  return { status: 202, body: view(job, { state: 'waiting' }) };
}

/** The converter's report, reduced to the fields the page shows. */
async function readResult(job: Job) {
  const report = await readReport(`${folder(job.jobId)}work/result.json`);
  const slides = Array.isArray(report?.slides) ? report.slides.slice(0, 300) : [];
  if (!report || !slides.length) throw new HttpError(409, 'not_ready');
  const ratio = count(report.ratio);
  return {
    slides: slides.map((slide: Record<string, unknown> | null, index) => ({
      n: index + 1, title: text(slide?.title, 120), hidden: slide?.hidden === true, original: slide?.original === true,
      difference: typeof slide?.difference === 'number' ? Math.min(100, count(slide.difference)) : null,
    })),
    ratio: ratio >= 0.2 && ratio <= 5 ? ratio : 16 / 9,
    notice: (Array.isArray(report.notice) ? report.notice : []).slice(0, 60).map(line => text(line)).filter(Boolean),
    source: report.source === 'pdf' ? 'pdf' : 'libreoffice', sourceNote: text(report.sourceNote) || null,
    notes: count(report.notes), links: count(report.links),
  };
}

const LEVELS = ['critical', 'warning', 'info'];
/** publish_check.py's score. Its messages carry no text from the deck beyond masked values. */
function quality(report: Record<string, unknown> | null) {
  const result = report?.quality as Record<string, unknown> | undefined;
  if (typeof result?.score !== 'number') return null;
  return {
    score: Math.min(100, count(result.score)), label: text(result.label, 40), partial: result.partial === true,
    caps: (Array.isArray(result.caps) ? result.caps : []).slice(0, 10).map(line => text(line)),
    findings: (Array.isArray(result.findings) ? result.findings : []).slice(0, 60).map((item: Record<string, unknown>) => ({
      severity: LEVELS.includes(text(item?.severity)) ? text(item.severity) : 'info', message: text(item?.message),
      slides: (Array.isArray(item?.slides) ? item.slides : []).slice(0, 10).map(count),
    })),
  };
}

async function detail(ctx: RouteContext): Promise<RouteResult> {
  const job = await own(ctx);
  const progress = await conversion(job);
  const body: Record<string, unknown> = view(job, progress);
  if (progress?.state === 'ready') {
    body.result = await readResult(job);
    const made = await building(job);
    if (job.build && made) {
      body.build = {
        id: job.build.id, pictures: job.build.pictures, progress: made,
        ...(made.state === 'ready' ? { quality: quality(await readReport(`${buildKey(job, job.build.id)}result.json`)) } : {}),
      };
    }
  }
  return { status: 200, body };
}

const jpeg = (raw: Buffer | null) => (raw && raw[0] === 0xff && raw[1] === 0xd8 ? `data:image/jpeg;base64,${raw.toString('base64')}` : null);

async function slide(ctx: RouteContext): Promise<RouteResult> {
  if (!/^[1-9]\d{0,2}$/.test(ctx.params.n)) throw notFound();
  const job = await own(ctx);
  // Both have to fit in one 6 MB answer.
  const read = (kind: string) => readObject(`${folder(job.jobId)}work/${kind}/${ctx.params.n}.jpg`, 2_200_000);
  const [original, result] = await Promise.all([read('originals'), read('results')]);
  if (!original && !result) throw notFound();
  return { status: 200, body: { original: jpeg(original), result: jpeg(result) } };
}

async function build(ctx: RouteContext): Promise<RouteResult> {
  const { pictures } = objectBody(ctx.body);
  const job = await own(ctx);
  const progress = await conversion(job);
  if (progress?.state !== 'ready') throw new HttpError(409, 'not_ready');
  if (busy(await building(job))) throw new HttpError(409, 'busy');
  const { slides, ratio } = await readResult(job);
  if (!Array.isArray(pictures) || new Set(pictures).size !== pictures.length || !pictures.every(n => slides[Number(n) - 1]?.n === n)) {
    throw badRequest('unknown slide');
  }
  if (pictures.some(n => !slides[n - 1].original)) throw new HttpError(400, 'no_original');
  await checkPlace(job);
  await countUse(ctx.caller.sub, 'builds');
  const next = { id: randomUUID(), pictures: pictures as number[], startedAt: seconds() };
  await patchJob(job, { build: next }, 'build');
  await runConverter(job, {
    runId: next.id, statusKey: `${buildKey(job, next.id)}status.json`, payload: { action: 'build', buildId: next.id, pictures, ratio },
  });
  return { status: 202, body: { id: next.id, pictures, progress: { state: 'waiting' } } };
}

async function publish(ctx: RouteContext): Promise<RouteResult> {
  const { buildId } = objectBody(ctx.body);
  const job = await own(ctx);
  if (!job.build || job.build.id !== buildId) throw new HttpError(409, 'job_changed');
  if ((await building(job))?.state !== 'ready') throw new HttpError(409, 'not_ready');
  return publishBuild(ctx, job, job.build.id);
}

async function notes(ctx: RouteContext): Promise<RouteResult> {
  const job = await own(ctx);
  const raw = await readObject(`${folder(job.jobId)}work/notes.txt`, 4_000_000);
  if (!raw) throw notFound();
  return { status: 200, body: { text: raw.toString('utf8') } };
}

async function remove(ctx: RouteContext): Promise<RouteResult> {
  const job = await own(ctx);
  // The converter would write files again after this request deleted them.
  if (busy(await conversion(job)) || busy(await building(job))) throw new HttpError(409, 'busy');
  await deleteJob(job);
  return { status: 204 };
}

const JOBS = '/api/v1/pptx/jobs';
export const pptxRoutes: Route[] = ([
  { method: 'GET', path: JOBS, run: list },
  { method: 'POST', path: JOBS, run: create },
  { method: 'GET', path: `${JOBS}/{job}`, run: detail },
  { method: 'DELETE', path: `${JOBS}/{job}`, run: remove },
  { method: 'PUT', path: `${JOBS}/{job}/parts/{kind}/{n}`, run: putPiece },
  { method: 'POST', path: `${JOBS}/{job}/start`, run: start },
  { method: 'GET', path: `${JOBS}/{job}/slides/{n}`, run: slide },
  { method: 'POST', path: `${JOBS}/{job}/build`, run: build },
  { method: 'POST', path: `${JOBS}/{job}/publish`, run: publish },
  { method: 'GET', path: `${JOBS}/{job}/notes`, run: notes },
] satisfies Route[]).map(route => ({
  ...route,
  run: async (ctx: RouteContext) => {
    requireUser(ctx);
    return route.run(ctx);
  },
}));
