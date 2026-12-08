import { GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { dynamo } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { HttpError } from './http-error.js';

export type DeckItem = {
  slug: string;
  ownerSub: string;
  editors: string[];
  title: string;
  description?: string;
  tags: string[];
  icon?: string;
  entry: string;
  duration?: number;
  level?: number;
  event?: string;
  date?: string;
  headRev: number;
  headVid?: string;
  createdAt: string;
  updatedAt: string;
  takenDown?: boolean;
  deleted?: boolean;
};

export type VersionItem = {
  slug: string;
  rev: number;
  vid: string;
  requestId: string;
  createdBy: string;
  createdAt: string;
  contentHash: string;
  fileCount: number;
  bytes: number;
};

export type DeckPatch = Partial<Omit<DeckItem, 'slug'>>;

const decksTable = () => requiredEnv('TABLE_DECKS');
const versionsTable = () => requiredEnv('TABLE_VERSIONS');

const isConditionFailure = (e: unknown) => e instanceof Error && e.name === 'ConditionalCheckFailedException';

export async function getDeck(slug: string): Promise<DeckItem | null> {
  const r = await dynamo().send(new GetCommand({ TableName: decksTable(), Key: { slug }, ConsistentRead: true }));
  // SAFETY: the Decks table only holds items written through putNewDeck/updateDeck.
  return (r.Item as DeckItem | undefined) ?? null;
}

export async function putNewDeck(item: DeckItem): Promise<void> {
  try {
    await dynamo().send(
      new PutCommand({ TableName: decksTable(), Item: item, ConditionExpression: 'attribute_not_exists(slug)' }),
    );
  } catch (e) {
    if (isConditionFailure(e)) throw new HttpError(409, 'slug_taken');
    throw e;
  }
}

/** Sets the given fields on an existing deck (404 if it is missing); undefined values are skipped. */
export async function updateDeck(slug: string, patch: DeckPatch): Promise<DeckItem> {
  const names: Record<string, string> = { '#slug': 'slug' };
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  Object.entries(patch).forEach(([k, v], i) => {
    if (v === undefined) return;
    names[`#f${i}`] = k;
    values[`:f${i}`] = v;
    sets.push(`#f${i} = :f${i}`);
  });
  if (sets.length === 0) throw new Error('updateDeck needs at least one field');
  try {
    const r = await dynamo().send(
      new UpdateCommand({
        TableName: decksTable(),
        Key: { slug },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(#slug)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    // SAFETY: ALL_NEW returns the whole stored deck item.
    return r.Attributes as DeckItem;
  } catch (e) {
    if (isConditionFailure(e)) throw new HttpError(404, 'not_found');
    throw e;
  }
}

async function scanDecks(filter: string, names: Record<string, string>): Promise<DeckItem[]> {
  const out: DeckItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await dynamo().send(
      new ScanCommand({
        TableName: decksTable(),
        FilterExpression: filter,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ':t': true },
        ConsistentRead: true, // catalog rewrites follow a write
        ExclusiveStartKey: start,
      }),
    );
    // SAFETY: the Decks table only holds DeckItem records.
    out.push(...((r.Items ?? []) as DeckItem[]));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

// `<>` alone is not trusted for missing attributes, so each flag also accepts attribute_not_exists.
const NOT_DELETED = '(attribute_not_exists(#deleted) OR #deleted <> :t)';
const NOT_TAKEN_DOWN = '(attribute_not_exists(#takenDown) OR #takenDown <> :t)';

/** Live decks: not taken down and not deleted. */
export function listDecks(): Promise<DeckItem[]> {
  return scanDecks(`${NOT_TAKEN_DOWN} AND ${NOT_DELETED}`, { '#takenDown': 'takenDown', '#deleted': 'deleted' });
}

/** Every deck that is not deleted, taken-down ones included. */
export function listUndeletedDecks(): Promise<DeckItem[]> {
  return scanDecks(NOT_DELETED, { '#deleted': 'deleted' });
}

export async function listVersions(slug: string): Promise<VersionItem[]> {
  const out: VersionItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await dynamo().send(
      new QueryCommand({
        TableName: versionsTable(),
        KeyConditionExpression: '#slug = :slug',
        ExpressionAttributeNames: { '#slug': 'slug' },
        ExpressionAttributeValues: { ':slug': slug },
        ExclusiveStartKey: start,
      }),
    );
    // SAFETY: the Versions table only holds VersionItem records.
    out.push(...((r.Items ?? []) as VersionItem[]));
    start = r.LastEvaluatedKey;
  } while (start);
  return out.sort((a, b) => a.rev - b.rev);
}

export async function getVersion(slug: string, rev: number): Promise<VersionItem | null> {
  const r = await dynamo().send(new GetCommand({ TableName: versionsTable(), Key: { slug, rev }, ConsistentRead: true }));
  // SAFETY: the Versions table only holds VersionItem records.
  return (r.Item as VersionItem | undefined) ?? null;
}
