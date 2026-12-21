import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { catalogEntries, type CatalogEntry } from './catalog.js';
import { listCustomers } from './customer.js';
import { requireCustomerReader } from './deck-access.js';
import { requiredEnv } from './env.js';
import type { RouteContext, RouteResult } from './route.js';
import { listDecks } from './store.js';

async function displayName(name: string): Promise<string> {
  try {
    const logo = await s3().send(new GetObjectCommand({
      Bucket: requiredEnv('BUCKET'), Key: `meta/customers/${name}/logo.json`,
    }));
    const data = JSON.parse(await logo.Body!.transformToString());
    if (typeof data?.displayName === 'string') return data.displayName.trim() || name;
  } catch (error) {
    if (!(error instanceof SyntaxError || (error instanceof Error && error.name === 'NoSuchKey'))) throw error;
  }
  return name;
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
