import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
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

/**
 * Rewrites every listing from the live decks: the public sitemap and catalog (public decks only) and
 * one catalog per customer in the KVS, so a customer whose last deck went away gets `[]`.
 */
export async function publishListings(edgeMap: EdgeMap): Promise<void> {
  const decks = await listDecks();
  const customers = await listCustomers(edgeMap);
  const pub = catalogEntries(decks, undefined);
  await putMeta(
    'meta/sitemap.xml',
    buildSitemap(pub, process.env.BASE_URL || DEFAULT_BASE_URL),
    'application/xml',
    'public, max-age=300',
  );
  await putMeta('meta/catalog.json', JSON.stringify(pub), 'application/json', 'public, max-age=60');
  for (const customer of customers) {
    await putMeta(
      `meta/customers/${customer}/catalog.json`,
      JSON.stringify(catalogEntries(decks, customer)),
      'application/json',
      'private, max-age=60',
    );
  }
}
