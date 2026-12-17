import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EdgeMap } from '../api/src/edge-map.js';
import { publishListings, publishPublicCatalog } from '../api/src/listings.js';
import type { DeckItem } from '../api/src/store.js';
import { conditionHolds } from './fake-condition.js';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);

const deck = (d: Partial<DeckItem> & { slug: string }): DeckItem => ({
  ownerSub: 'sub-owner',
  editors: [],
  title: d.slug,
  tags: [],
  entry: 'index.html',
  headRev: 1,
  headVid: 'v1-aaaaaaaa',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...d,
});

let decks: DeckItem[];
let edgeMap: EdgeMap;

const put = (key: string) => {
  const calls = s3.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === key);
  expect(calls).toHaveLength(1);
  return calls[0].args[0].input;
};
const slugs = (key: string) => JSON.parse(String(put(key).Body)).map((e: { slug: string }) => e.slug);

beforeAll(() => {
  vi.stubEnv('AWS_REGION', 'ap-northeast-2');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDEXAMPLE');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('TABLE_DECKS', 'Decks');
  vi.stubEnv('BUCKET', 'remarp-bucket');
  vi.stubEnv('BASE_URL', 'https://presentation.atomai.click');
});
afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  ddb.reset();
  s3.reset();
  decks = [
    deck({ slug: 'pub-a' }),
    deck({ slug: 'cust-a', customer: 'acme' }),
    deck({ slug: 'cust-b', customer: 'beta', takenDown: true }),
  ];
  // Applies the scan's real filter, so a taken-down deck is dropped by listDecks, not by the test.
  ddb.on(ScanCommand).callsFake(async (input) => ({
    Items: structuredClone(decks.filter((d) => conditionHolds(d, { ...input, ConditionExpression: input.FilterExpression }))),
  }));
  s3.on(PutObjectCommand).resolves({});
  edgeMap = {
    get: vi.fn(),
    put: vi.fn(),
    remove: vi.fn(),
    list: vi.fn(async () => [
      { key: 'beta', value: 'c:hash-b' },
      { key: 'pub-a', value: 'd:v1-aaaaaaaa' },
      { key: 'acme', value: 'c:hash-a' },
      { key: 'cust-a', value: 'p:acme:v1-aaaaaaaa' },
    ]),
  };
});

describe('publishListings', () => {
  it('reads the decks once and writes sitemap, public catalog, then each customer catalog', async () => {
    await publishListings(edgeMap);
    expect(ddb.commandCalls(ScanCommand)).toHaveLength(1);
    expect(s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key)).toEqual([
      'meta/sitemap.xml',
      'meta/catalog.json',
      'meta/customers/acme/catalog.json',
      'meta/customers/beta/catalog.json',
    ]);
  });

  it.each([
    { name: 'PreconditionFailed' }, { $metadata: { httpStatusCode: 412 } }, { $metadata: { httpStatusCode: 409 } },
  ])('rescans after a concurrent catalog write (%j)', async failure => {
    s3.on(HeadObjectCommand).resolvesOnce({ ETag: 'old' }).resolves({ ETag: 'latest' });
    s3.on(PutObjectCommand).callsFakeOnce(async () => {
      decks[0].folderId = 'claude';
      decks[0].folderName = 'Claude';
      throw Object.assign(new Error('stale'), failure);
    }).resolves({});
    await publishPublicCatalog();
    const writes = s3.commandCalls(PutObjectCommand).map(c => c.args[0].input);
    expect(writes.map(w => w.IfMatch)).toEqual(['old', 'latest']);
    expect(JSON.parse(String(writes[1].Body))).toEqual([expect.objectContaining({ folderId: 'claude' })]);
  });

  it('reports a retryable catalog failure when contention persists', async () => {
    const catalog = { Key: 'meta/catalog.json' };
    s3.on(PutObjectCommand, catalog).rejects({ name: 'PreconditionFailed' });
    await expect(publishListings(edgeMap)).rejects.toMatchObject({ status: 503, code: 'catalog_pending' });
    expect(s3.commandCalls(PutObjectCommand, catalog)).toHaveLength(4);
    expect(slugs('meta/customers/acme/catalog.json')).toEqual(['cust-a']);
    expect(slugs('meta/customers/beta/catalog.json')).toEqual([]);
  });

  it('keeps customer decks and names out of the public catalog and sitemap', async () => {
    await publishListings(edgeMap);
    expect(slugs('meta/catalog.json')).toEqual(['pub-a']);
    expect(put('meta/catalog.json')).toMatchObject({ ContentType: 'application/json', CacheControl: 'public, max-age=60' });
    const catalog = String(put('meta/catalog.json').Body);
    expect(catalog).not.toContain('acme');
    expect(catalog).not.toContain('cust-a');

    const sitemap = put('meta/sitemap.xml');
    expect(sitemap).toMatchObject({ ContentType: 'application/xml', CacheControl: 'public, max-age=300' });
    expect(String(sitemap.Body)).toContain('<loc>https://presentation.atomai.click/pub-a/</loc>');
    expect(String(sitemap.Body)).not.toContain('cust-a');
    expect(String(sitemap.Body)).not.toContain('acme');
  });

  it('writes a private catalog per customer without the customer field', async () => {
    await publishListings(edgeMap);
    const acme = put('meta/customers/acme/catalog.json');
    expect(acme).toMatchObject({
      Bucket: 'remarp-bucket',
      ContentType: 'application/json',
      CacheControl: 'private, no-store',
    });
    expect(slugs('meta/customers/acme/catalog.json')).toEqual(['cust-a']);
    expect(String(acme.Body)).not.toMatch(/customer|ownerSub|headVid/);
  });

  it('writes [] for a customer whose only deck is taken down', async () => {
    await publishListings(edgeMap);
    expect(put('meta/customers/beta/catalog.json')).toMatchObject({ Body: '[]', CacheControl: 'private, no-store' });
  });

  it('fails when the customer list cannot be read, so the caller retries', async () => {
    vi.mocked(edgeMap.list).mockRejectedValueOnce(new Error('kvs down'));
    await expect(publishListings(edgeMap)).rejects.toThrow('kvs down');
  });
});
