import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { catalogEntries, type CatalogEntry } from './catalog.js';
import { listCustomers } from './customer.js';
import { requireCustomerReader } from './deck-access.js';
import { requiredEnv } from './env.js';
import type { RouteContext, RouteResult } from './route.js';
import { listDecks } from './store.js';

// Earlier uploads store the name only in the JSON. Reuse it while the same object version is live.
const legacyNames = new Map<string, { etag: string; label: string }>();

async function displayName(name: string): Promise<string> {
  const target = { Bucket: requiredEnv('BUCKET'), Key: `meta/customers/${name}/logo.json` };
  try {
    const head = await s3().send(new HeadObjectCommand(target));
    const encoded = head.Metadata?.['display-name'];
    if (encoded) return Buffer.from(encoded, 'base64').toString('utf8').trim() || name;
    const cached = legacyNames.get(name);
    if (cached && cached.etag === head.ETag) return cached.label;
    const logo = await s3().send(new GetObjectCommand(target));
    const data = JSON.parse(await logo.Body!.transformToString());
    const label = typeof data?.displayName === 'string' && data.displayName.trim() || name;
    if (logo.ETag) {
      if (legacyNames.size >= 256) legacyNames.clear();
      legacyNames.set(name, { etag: logo.ETag, label });
    }
    return label;
  } catch (error) {
    // Logo metadata is optional. Leave failures uncached so the next visit can recover.
    const code = error instanceof Error ? error.name : 'unknown';
    if (code !== 'NotFound' && code !== 'NoSuchKey') {
      console.warn('customer logo unavailable', { customer: name, error: code });
    }
    return name;
  }
}

export async function customerLibrary({ caller, deps }: RouteContext): Promise<RouteResult> {
  requireCustomerReader(caller);
  const names = await listCustomers(deps.edgeMap);
  const decks = await listDecks();
  const groups: { name: string; displayName: string; entries: CatalogEntry[] }[] = [];
  // A logo can include several MB of video. Bound concurrent reads and omit artwork from the API.
  for (let i = 0; i < names.length; i += 4) {
    const batch = names.slice(i, i + 4).map(name => ({ name, entries: catalogEntries(decks, name) }));
    groups.push(...await Promise.all(batch.filter(group => group.entries.length).map(async group => ({
      ...group, displayName: await displayName(group.name),
    }))));
  }
  return { status: 200, body: { groups } };
}
