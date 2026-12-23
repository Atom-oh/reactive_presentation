import {
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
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
  lang?: string;
  /** Set for a customer deck: served under `/<customer>/<slug>/`, never listed publicly. */
  customer?: string;
  folderId?: string;
  folderName?: string;
  folderRevision?: number;
  headRev: number;
  headVid?: string;
  createdAt: string;
  updatedAt: string;
  takenDown?: boolean;
  /**
   * Published but not public yet: no edge route and no listing until the owner releases it. Set only when the
   * deck is created, so no version of it is ever live before that. Not the Markdown drafts of TABLE_DRAFTS.
   */
  unreleased?: boolean;
  /** The version that was released. Earlier ones were private and stay so for everyone without privileges. */
  releasedRev?: number;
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
  titleAtCommit?: string;
};

export type FolderChange = {
  folder: { id: string; name: string } | null;
  revision: number;
  guard: DeckCondition;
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

/** An aliased condition fragment; usable in UpdateItem or in a TransactWriteItems Update. */
export type DeckCondition = { expression: string; names: Record<string, string>; values: Record<string, unknown> };

// `<>` alone is not trusted for missing attributes, so each flag also accepts attribute_not_exists.
export const DECK_NOT_DELETED: DeckCondition = {
  expression: '(attribute_not_exists(#cDeleted) OR #cDeleted <> :cTrue)',
  names: { '#cDeleted': 'deleted' },
  values: { ':cTrue': true },
};

export const DECK_NOT_TAKEN_DOWN: DeckCondition = {
  expression: '(attribute_not_exists(#cTakenDown) OR #cTakenDown <> :cTrue)',
  names: { '#cTakenDown': 'takenDown' },
  values: { ':cTrue': true },
};

export const DECK_RELEASED: DeckCondition = {
  expression: '(attribute_not_exists(#cUnreleased) OR #cUnreleased <> :cTrue)',
  names: { '#cUnreleased': 'unreleased' },
  values: { ':cTrue': true },
};

const DECK_UNRELEASED: DeckCondition = {
  expression: '#cUnreleased = :cTrue',
  names: { '#cUnreleased': 'unreleased' },
  values: { ':cTrue': true },
};

/** Guards a read-modify-write of the editors list. */
export const editorsUnchanged = (prev: string[]): DeckCondition => ({
  expression: '#cEditors = :cPrevEditors',
  names: { '#cEditors': 'editors' },
  values: { ':cPrevEditors': prev },
});

/** Guards writes that must only follow the commit that is still head. */
export const headVidIs = (vid: string): DeckCondition => ({
  expression: '#cHeadVid = :cHeadVid',
  names: { '#cHeadVid': 'headVid' },
  values: { ':cHeadVid': vid },
});

export const headRevIs = (rev: number): DeckCondition => ({
  expression: '#cHeadRev = :cBaseRev',
  names: { '#cHeadRev': 'headRev' },
  values: { ':cBaseRev': rev },
});

export function allOf(...conds: DeckCondition[]): DeckCondition {
  return {
    expression: conds.map((c) => c.expression).join(' AND '),
    names: Object.assign({}, ...conds.map((c) => c.names)),
    values: Object.assign({}, ...conds.map((c) => c.values)),
  };
}

/**
 * Sets the given fields on an existing deck (undefined values are skipped) and removes
 * `remove` fields the patch does not set.
 * Missing deck → 404; deck present but `condition` false → 409 `conflict`.
 */
export async function updateDeck(
  slug: string,
  patch: DeckPatch,
  condition?: DeckCondition,
  remove: readonly (keyof DeckPatch)[] = [],
): Promise<DeckItem> {
  const names: Record<string, string> = { '#slug': 'slug', ...condition?.names };
  const values: Record<string, unknown> = { ...condition?.values };
  const sets: string[] = [];
  Object.entries(patch).forEach(([k, v], i) => {
    if (v === undefined) return;
    names[`#f${i}`] = k;
    values[`:f${i}`] = v;
    sets.push(`#f${i} = :f${i}`);
  });
  if (sets.length === 0) throw new Error('updateDeck needs at least one field');
  const removes = remove
    .filter((k) => patch[k] === undefined)
    .map((k, i) => {
      names[`#r${i}`] = k;
      return `#r${i}`;
    });
  try {
    const r = await dynamo().send(
      new UpdateCommand({
        TableName: decksTable(),
        Key: { slug },
        UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
        ConditionExpression: condition ? `attribute_exists(#slug) AND ${condition.expression}` : 'attribute_exists(#slug)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
        // Tells a missing deck (no Item on failure) from a failed extra condition.
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
    // SAFETY: ALL_NEW returns the whole stored deck item.
    return r.Attributes as DeckItem;
  } catch (e) {
    if (!isConditionFailure(e)) throw e;
    const existed = typeof e === 'object' && e !== null && 'Item' in e && e.Item !== undefined;
    if (condition && existed) throw new HttpError(409, 'conflict', 'deck changed concurrently; retry');
    throw new HttpError(404, 'not_found');
  }
}

async function scanDecks(filter: DeckCondition): Promise<DeckItem[]> {
  const out: DeckItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await dynamo().send(
      new ScanCommand({
        TableName: decksTable(),
        FilterExpression: filter.expression,
        ExpressionAttributeNames: filter.names,
        ExpressionAttributeValues: filter.values,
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

/** Live decks: released, not taken down and not deleted. */
export function listDecks(): Promise<DeckItem[]> {
  return scanDecks(allOf(DECK_NOT_TAKEN_DOWN, DECK_NOT_DELETED, DECK_RELEASED));
}

/** Every deck that is not deleted, taken-down and unreleased ones included. */
export function listUndeletedDecks(): Promise<DeckItem[]> {
  return scanDecks(DECK_NOT_DELETED);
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

/** The version a commit with this requestId produced, if any (consistent, so a quick retry sees it). */
export async function findVersionByRequestId(slug: string, requestId: string): Promise<VersionItem | null> {
  let start: Record<string, unknown> | undefined;
  do {
    const r = await dynamo().send(
      new QueryCommand({
        TableName: versionsTable(),
        KeyConditionExpression: '#slug = :slug',
        FilterExpression: '#requestId = :requestId',
        ExpressionAttributeNames: { '#slug': 'slug', '#requestId': 'requestId' },
        ExpressionAttributeValues: { ':slug': slug, ':requestId': requestId },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    // SAFETY: the Versions table only holds VersionItem records.
    const hit = (r.Items as VersionItem[] | undefined)?.[0];
    if (hit) return hit;
    start = r.LastEvaluatedKey;
  } while (start);
  return null;
}

// Condition failures, or two transactions on the same items colliding, mean another writer got there first.
const LOST_RACE = new Set(['ConditionalCheckFailed', 'TransactionConflict']);

export type FirstPublication = {
  deck: DeckItem;
  revision: number;
  folderWrites: NonNullable<TransactWriteCommandInput['TransactItems']>;
};

// The private draft, optional new folder, deck and first version change together.
// No intermediate empty deck can be mistaken for a retry or an update target.
export async function commitFirst(version: VersionItem, initial: FirstPublication): Promise<boolean> {
  const { deck, revision, folderWrites } = initial;
  try {
    await dynamo().send(new TransactWriteCommand({
      TransactItems: [
        { Put: {
          TableName: versionsTable(), Item: version, ConditionExpression: 'attribute_not_exists(#rev)',
          ExpressionAttributeNames: { '#rev': 'rev' },
        } },
        { Put: {
          TableName: decksTable(), Item: { ...deck, headRev: 1, headVid: version.vid, updatedAt: version.createdAt },
          ConditionExpression: 'attribute_not_exists(slug)',
        } },
        { Update: {
          TableName: requiredEnv('TABLE_DRAFTS'), Key: { ownerSub: deck.ownerSub, slug: deck.slug },
          ConditionExpression: 'revision = :revision AND pathRequestId = :request AND attribute_exists(publicPath)',
          ExpressionAttributeValues: { ':revision': revision, ':request': version.requestId },
          // Keep pathRequestId until the next edit to recognize a lost-response retry.
          UpdateExpression: 'REMOVE publicPath',
        } },
        ...folderWrites,
      ],
    }));
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === 'TransactionCanceledException' && 'CancellationReasons' in error) {
      const reasons = Array.isArray(error.CancellationReasons) ? error.CancellationReasons : [];
      if (reasons[4]?.Code === 'ConditionalCheckFailed') throw new HttpError(409, 'folder_limit');
      if (reasons.some(r => LOST_RACE.has(r.Code))) return false;
    }
    throw error;
  }
}

/**
 * Records `version` and moves the deck head to it in one transaction, only if the head is still
 * `version.rev - 1` and the deck is live (with `unreleased`: and still not released). Returns false when that
 * guard fails.
 */
export async function commitHead(
  version: VersionItem, titleOverride?: string, change?: FolderChange, unreleased = false,
): Promise<boolean> {
  const guard = allOf(
    headRevIs(version.rev - 1),
    DECK_NOT_DELETED,
    DECK_NOT_TAKEN_DOWN,
    ...(change ? [change.guard] : []),
    ...(unreleased ? [DECK_UNRELEASED] : []),
  );
  let folderUpdate = '';
  if (change) {
    folderUpdate = ', #folderRevision = :nextRevision';
    guard.names['#folderRevision'] = 'folderRevision';
    guard.names['#folderId'] = 'folderId';
    guard.names['#folderName'] = 'folderName';
    guard.values[':nextRevision'] = change.revision;
    if (change.folder) {
      folderUpdate += ', #folderId = :folderId, #folderName = :folderName';
      guard.values[':folderId'] = change.folder.id;
      guard.values[':folderName'] = change.folder.name;
    } else {
      folderUpdate += ' REMOVE #folderId, #folderName';
    }
  }
  try {
    await dynamo().send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: versionsTable(),
              Item: version,
              ConditionExpression: 'attribute_not_exists(#rev)',
              ExpressionAttributeNames: { '#rev': 'rev' },
            },
          },
          {
            Update: {
              TableName: decksTable(),
              Key: { slug: version.slug },
              UpdateExpression: 'SET #headRev = :rev, #headVid = :vid, #updatedAt = :now' +
                (titleOverride ? ', #title = :title' : '') + folderUpdate,
              ConditionExpression: `attribute_exists(#slug) AND ${guard.expression}`,
              ExpressionAttributeNames: {
                '#slug': 'slug',
                '#headRev': 'headRev',
                ...(titleOverride ? { '#title': 'title' } : {}),
                '#headVid': 'headVid',
                '#updatedAt': 'updatedAt',
                ...guard.names,
              },
              ExpressionAttributeValues: {
                ':rev': version.rev,
                ...(titleOverride ? { ':title': titleOverride } : {}),
                ':vid': version.vid,
                ':now': version.createdAt,
                ...guard.values,
              },
            },
          },
        ],
      }),
    );
    return true;
  } catch (e) {
    if (e instanceof Error && e.name === 'TransactionCanceledException' && 'CancellationReasons' in e) {
      const reasons = Array.isArray(e.CancellationReasons) ? e.CancellationReasons : [];
      const codes: unknown[] = reasons.map((r: { Code?: unknown }) => r.Code);
      if (codes.some((c) => typeof c === 'string' && LOST_RACE.has(c))) return false;
    }
    throw e;
  }
}
