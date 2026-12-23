import {
  DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, S3Client, type ListObjectsV2CommandOutput,
} from '@aws-sdk/client-s3';
import {
  DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand, type QueryCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import { dynamo, httpStatus, s3 } from '../aws-clients.js';
import { notFound } from '../deck-access.js';
import { requiredEnv } from '../env.js';
import { HttpError } from '../http-error.js';

export const PIECE = 4 * 1024 * 1024;
const DAY = 86_400;
/** After this no request finds the job, and the cleanup deletes it with its files. */
export const KEEP_SECONDS = 3 * DAY;
export const LIMITS = { uploads: 40, conversions: 20, builds: 100 } as const;
export const MAX_RUNNING = 2;
// run.ts says so itself when a run ends without a result. These catch what it missed, and are longer than its limits:
// a run called stopped has really ended, so a new one cannot meet its files.
const SILENT_SECONDS = 25 * 60;
const WAITING_SECONDS = 40 * 60;

export type Job = {
  ownerSub: string;
  jobId: string;
  title: string;
  slug: string;
  customer?: string;
  folderId?: string;
  /** Declared sizes; every piece but the last is PIECE bytes. */
  pptxBytes: number;
  pdfBytes?: number;
  createdAt: string;
  expiresAt: number;
  startedAt?: number;
  /** The run of the latest conversion; a build's is its own id. A run that is not named here is of an earlier try. */
  run?: string;
  build?: { id: string; pictures: number[]; startedAt: number };
  published?: { rev: number; vid: string; buildId: string };
  /** Only once published: the key deck deletion looks jobs up by. */
  publishedSlug?: string;
};

export const table = () => requiredEnv('TABLE_PPTX');
export const jobBucket = () => requiredEnv('PPTX_BUCKET');
export const folder = (jobId: string) => `jobs/${jobId}/`;
export const seconds = () => Math.floor(Date.now() / 1000);
export const isCondition = (error: unknown) => error instanceof Error && error.name === 'ConditionalCheckFailedException';

export async function putJob(job: Job): Promise<void> {
  await dynamo().send(new PutCommand({ TableName: table(), Item: job, ConditionExpression: 'attribute_not_exists(jobId)' }));
}

/** Only the owner's own job; for anyone else, admins included, it does not exist. */
export async function getJob(ownerSub: string, jobId: string): Promise<Job> {
  if (!/^[0-9a-f-]{36}$/.test(jobId)) throw notFound();
  const { Item } = await dynamo().send(new GetCommand({ TableName: table(), Key: { ownerSub, jobId }, ConsistentRead: true }));
  if (!Item || Item.expiresAt <= seconds()) throw notFound();
  // SAFETY: only putJob and patchJob write these items.
  return Item as Job;
}

export async function listJobs(ownerSub: string): Promise<Job[]> {
  const jobs: Job[] = [];
  let cursor: QueryCommandOutput['LastEvaluatedKey'];
  do {
    const page = await dynamo().send(new QueryCommand({
      TableName: table(), ConsistentRead: true, ExclusiveStartKey: cursor,
      KeyConditionExpression: 'ownerSub = :owner', ExpressionAttributeValues: { ':owner': ownerSub },
    }));
    jobs.push(...(page.Items ?? []) as Job[]);
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return jobs.filter(job => job.expiresAt > seconds()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Remembers what is live now. Never in question: the deck exists already, whatever happened to the job meanwhile. */
export async function recordPublished(job: Job, published: NonNullable<Job['published']>): Promise<void> {
  try {
    await dynamo().send(new UpdateCommand({
      TableName: table(), Key: { ownerSub: job.ownerSub, jobId: job.jobId },
      UpdateExpression: 'SET published = :published, publishedSlug = :slug', ConditionExpression: 'attribute_exists(jobId)',
      ExpressionAttributeValues: { ':published': published, ':slug': job.slug },
    }));
  } catch (error) {
    if (!isCondition(error)) throw error; // the job was deleted: nothing to remember
  }
}

/** Sets fields only while `unchanged` still has the value this request read. */
export async function patchJob(job: Job, patch: Partial<Job>, unchanged: 'run' | 'build'): Promise<void> {
  const fields = Object.entries(patch);
  const before = job[unchanged];
  try {
    await dynamo().send(new UpdateCommand({
      TableName: table(), Key: { ownerSub: job.ownerSub, jobId: job.jobId },
      UpdateExpression: 'SET ' + fields.map((_, i) => `#f${i} = :v${i}`).join(', '),
      ConditionExpression: 'attribute_exists(jobId) AND ' + (before === undefined ? 'attribute_not_exists(#was)' : '#was = :was'),
      ExpressionAttributeNames: { '#was': unchanged, ...Object.fromEntries(fields.map(([name], i) => [`#f${i}`, name])) },
      ExpressionAttributeValues: {
        ...(before === undefined ? {} : { ':was': before }), ...Object.fromEntries(fields.map(([, value], i) => [`:v${i}`, value])),
      },
    }));
  } catch (error) {
    if (isCondition(error)) throw new HttpError(409, 'job_changed');
    throw error;
  }
}

/** Counts one use for today, and refuses the one over the limit. In its own partition, so deleting jobs resets nothing. */
export async function countUse(ownerSub: string, kind: keyof typeof LIMITS): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  try {
    await dynamo().send(new UpdateCommand({
      TableName: table(), Key: { ownerSub: `#usage/${ownerSub}`, jobId: `${day}/${kind}` },
      UpdateExpression: 'SET expiresAt = :end ADD used :one',
      ConditionExpression: 'attribute_not_exists(used) OR used < :limit',
      ExpressionAttributeValues: { ':one': 1, ':limit': LIMITS[kind], ':end': seconds() + 2 * DAY },
    }));
  } catch (error) {
    if (isCondition(error)) throw new HttpError(429, 'daily_limit', `more than ${LIMITS[kind]} ${kind} today`);
    throw error;
  }
}

export async function readObject(key: string, limit: number, client: S3Client = s3()): Promise<Buffer | null> {
  try {
    const { Body, ContentLength } = await client.send(new GetObjectCommand({ Bucket: jobBucket(), Key: key }));
    if (!Body || (ContentLength ?? 0) > limit) throw new HttpError(413, 'too_large');
    return Buffer.from(await Body.transformToByteArray());
  } catch (error) {
    if (error instanceof Error && (error.name === 'NoSuchKey' || httpStatus(error) === 404)) return null;
    throw error;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A JSON file the converter wrote. It is untrusted: callers pick the fields they know and check them. */
export async function readReport(key: string, limit = 8 * 1024 * 1024): Promise<Record<string, unknown> | null> {
  const raw = await readObject(key, limit);
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw.toString('utf8'));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * What the converter last said about one run; null when it said nothing about this one. Something unreadable counts
 * as nothing too: the converter reads untrusted documents, and a file it left must not be able to stop the cleanup.
 */
export async function readStatus(key: string, startedAt: number, run?: string): Promise<Record<string, unknown> | null> {
  let status: Record<string, unknown> | null = null;
  try {
    status = await readReport(key, 64 * 1024);
  } catch (error) {
    const code = error instanceof HttpError ? error.status : error instanceof Error && httpStatus(error);
    if (typeof code !== 'number' || code < 400 || code >= 500) throw error; // S3 is down: ask again
  }
  if (!status || count(status.at) < startedAt || (run && status.run !== undefined && status.run !== run)) return null;
  return status;
}

export const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
export const text = (value: unknown, limit = 300): string => (typeof value === 'string' ? value.slice(0, limit) : '');

export type Progress = { state: 'waiting' | 'running' | 'ready' | 'failed'; step?: string; done?: number; total?: number; code?: string; message?: string };

/** What the converter last said about one run, or that it stopped saying anything. */
export async function readProgress(key: string, startedAt: number, run?: string): Promise<Progress> {
  const status = await readStatus(key, startedAt, run);
  if (!status) {
    return seconds() - startedAt > WAITING_SECONDS ? { state: 'failed', code: 'not_started' } : { state: 'waiting' };
  }
  if (status.state === 'ready') return { state: 'ready' };
  if (status.state === 'failed') return { state: 'failed', code: text(status.code, 40), message: text(status.message) };
  const at = count(status.at);
  // A time in the future would keep the job busy, and so undeletable, for good.
  if (Math.abs(seconds() - at) > SILENT_SECONDS) return { state: 'failed', code: 'stopped' };
  return { state: 'running', step: text(status.step, 40), done: count(status.done), total: count(status.total) };
}

export async function deleteFiles(jobId: string): Promise<void> {
  let token: string | undefined;
  do {
    const page: ListObjectsV2CommandOutput = await s3().send(new ListObjectsV2Command({
      Bucket: jobBucket(), Prefix: folder(jobId), ContinuationToken: token,
    }));
    const keys = (page.Contents ?? []).flatMap(({ Key }) => (Key ? [{ Key }] : []));
    if (keys.length) {
      const { Errors } = await s3().send(new DeleteObjectsCommand({ Bucket: jobBucket(), Delete: { Objects: keys, Quiet: true } }));
      if (Errors?.length) throw new Error(`could not delete ${Errors.length} job files`);
    }
    token = page.NextContinuationToken;
  } while (token);
}

/** The files first: if that fails, the job is still there to try again. */
export async function deleteJob(job: Pick<Job, 'ownerSub' | 'jobId'>): Promise<void> {
  await deleteFiles(job.jobId);
  await dynamo().send(new DeleteCommand({ TableName: table(), Key: { ownerSub: job.ownerSub, jobId: job.jobId } }));
}

export async function jobsOfDeck(slug: string): Promise<Pick<Job, 'ownerSub' | 'jobId'>[]> {
  const { Items } = await dynamo().send(new QueryCommand({
    TableName: table(), IndexName: 'publishedSlug',
    KeyConditionExpression: 'publishedSlug = :slug', ExpressionAttributeValues: { ':slug': slug },
  }));
  return (Items ?? []) as Pick<Job, 'ownerSub' | 'jobId'>[];
}
