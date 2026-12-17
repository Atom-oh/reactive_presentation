import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './http-error.js';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { httpStatus, s3 } from './aws-clients.js';
import { catalogEntries } from './catalog.js';
import { listCustomers } from './customer.js';
import type { EdgeMap } from './edge-map.js';
import { requiredEnv } from './env.js';
import { buildSitemap } from './sitemap.js';
import { listDecks } from './store.js';

const DEFAULT_BASE_URL = 'https://presentation.atomai.click';

async function putMeta(key: string, body: string, contentType: string, cacheControl: string): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: requiredEnv('BUCKET'),
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: cacheControl,
    }),
  );
}

// Read the ETag before scanning so a slower publish cannot overwrite a newer classification.
async function catalogETag(): Promise<string | undefined> {
  try {
    const head = await s3().send(new HeadObjectCommand({ Bucket: requiredEnv('BUCKET'), Key: 'meta/catalog.json' }));
    return head?.ETag;
  } catch (error) {
    if (error instanceof Error && (error.name === 'NotFound' || httpStatus(error) === 404)) return;
    throw error;
  }
}

export async function publishPublicCatalog(etag?: string, entries?: ReturnType<typeof catalogEntries>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    if (!entries) {
      etag = await catalogETag();
      entries = catalogEntries(await listDecks(), undefined);
    }
    try {
      await s3().send(new PutObjectCommand({
        Bucket: requiredEnv('BUCKET'), Key: 'meta/catalog.json', Body: JSON.stringify(entries),
        ContentType: 'application/json', CacheControl: 'public, max-age=60',
        ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
      }));
      return;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const status = httpStatus(error);
      if (status !== 409 && status !== 412 &&
          !['PreconditionFailed', 'ConditionalRequestConflict'].includes(error.name)) throw error;
      // A success response would leave clients unaware that the public catalog still needs repair.
      if (attempt >= 3) throw new HttpError(503, 'catalog_pending');
      await delay(20 * (attempt + 1) + Math.random() * 20);
      entries = undefined;
    }
  }
}

/**
 * Rewrites every listing from the live decks: the public sitemap and catalog (public decks only) and
 * one catalog per customer in the KVS, so a customer whose last deck went away gets `[]`.
 */
export async function publishListings(edgeMap: EdgeMap): Promise<void> {
  const etag = await catalogETag();
  const decks = await listDecks();
  const customers = await listCustomers(edgeMap);
  const pub = catalogEntries(decks, undefined);
  await putMeta(
    'meta/sitemap.xml',
    buildSitemap(pub, process.env.BASE_URL || DEFAULT_BASE_URL),
    'application/xml',
    'public, max-age=300',
  );
  try {
    await publishPublicCatalog(etag, pub);
  } finally {
    // Public topic contention must not suppress updates to independent customer catalogs.
    for (const customer of customers) {
      await putMeta(
        `meta/customers/${customer}/catalog.json`,
        JSON.stringify(catalogEntries(decks, customer)),
        'application/json',
        'private, no-store',
      );
    }
  }
}
