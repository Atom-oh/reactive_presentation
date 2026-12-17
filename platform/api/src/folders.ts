import { createHash } from 'node:crypto';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand, QueryCommand, type QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { canPublishAtAll } from './auth.js';
import { dynamo } from './aws-clients.js';
import { isCustomerValue } from './customer.js';
import { canEdit, forbidden, loadVisibleDeck } from './deck-access.js';
import { requiredEnv } from './env.js';
import { HttpError } from './http-error.js';
import { publishPublicCatalog } from './listings.js';
import { badRequest, objectBody, type RouteContext, type RouteResult } from './route.js';
import {
  allOf, DECK_NOT_DELETED, DECK_NOT_TAKEN_DOWN, editorsUnchanged, headVidIs, updateDeck,
  type DeckItem, type FolderChange,
} from './store.js';

// A reserved partition outside Cognito UUIDs. Folder records never enter a user's draft query.
const ownerSub = '#public-folders';
const folderLimit = 256;
const table = () => requiredEnv('TABLE_DRAFTS');
type Folder = { id: string; name: string };

function requirePublisher({ caller }: RouteContext) {
  if (!canPublishAtAll(caller, process.env.PUBLISHER_GROUP)) throw forbidden();
}

export async function listFolders(): Promise<Folder[]> {
  const folders: Folder[] = [];
  let cursor: QueryCommandOutput['LastEvaluatedKey'];
  do {
    const page = await dynamo().send(new QueryCommand({
      TableName: table(), ConsistentRead: true, ExclusiveStartKey: cursor,
      KeyConditionExpression: 'ownerSub = :owner', ExpressionAttributeValues: { ':owner': ownerSub },
    }));
    for (const item of page.Items ?? []) folders.push({ id: item.slug, name: item.title });
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return folders.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
}

export async function getFolders(ctx: RouteContext): Promise<RouteResult> {
  requirePublisher(ctx);
  return { status: 200, body: { folders: await listFolders() } };
}

export async function lookupFolder(id: unknown): Promise<Folder> {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(id)) throw badRequest();
  const { Item } = await dynamo().send(new GetCommand({
    TableName: table(), Key: { ownerSub, slug: id }, ConsistentRead: true,
  }));
  if (!Item) throw new HttpError(400, 'unknown_folder');
  return { id, name: Item.title };
}

export function normalizeFolderName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.normalize('NFKC').trim().replace(/ +/g, ' ') : '';
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+-]{0,59}$/u.test(name)) throw new HttpError(400, 'invalid_folder');
  return name;
}

function newFolder(name: string): Folder {
  if (['전체', '미분류'].includes(name)) throw new HttpError(409, 'folder_taken');
  const key = name.toLowerCase();
  // Keep literal ASCII names out of the generated Unicode ID namespace.
  if (/^topic-[0-9a-f]{24}$/.test(key)) throw new HttpError(409, 'folder_taken');
  const id = /^[a-z0-9-]+$/.test(key) ? key : 'topic-' + createHash('sha256').update(key).digest('hex').slice(0, 24);
  if (id === 'claude' && name !== 'Claude') throw new HttpError(409, 'folder_taken');
  return { id, name };
}

export function folderWrites({ id, name }: Folder) {
  return [
    { Put: {
      TableName: table(), Item: { ownerSub, slug: id, title: name },
      ConditionExpression: 'attribute_not_exists(slug)',
    } },
    { Update: {
      TableName: table(), Key: { ownerSub: '#limits', slug: 'public-folders' },
      UpdateExpression: 'ADD #count :one',
      ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
      ExpressionAttributeNames: { '#count': 'count' },
      ExpressionAttributeValues: { ':one': 1, ':limit': folderLimit },
    } },
  ];
}

export async function resolvePublicFolder(ctx: RouteContext, input: string) {
  const name = normalizeFolderName(input);
  const key = name.toLowerCase();
  const matches = (await listFolders()).filter(f => f.id === key || f.name.toLowerCase() === key);
  if (matches.length > 1) throw new HttpError(409, 'folder_taken');
  const folder = matches[0] ?? newFolder(key === 'claude' ? 'Claude' : name);
  if (isCustomerValue(await ctx.deps.edgeMap.get(folder.id))) throw new HttpError(409, 'folder_taken');
  return { folder, create: matches.length === 0 };
}

export async function createFolder(ctx: RouteContext): Promise<RouteResult> {
  requirePublisher(ctx);
  const { id, name } = newFolder(normalizeFolderName(objectBody(ctx.body).name));
  if (isCustomerValue(await ctx.deps.edgeMap.get(id))) throw new HttpError(409, 'folder_taken');
  try {
    await dynamo().send(new TransactWriteCommand({ TransactItems: folderWrites({ id, name }) }));
    return { status: 201, body: { id, name } };
  } catch (error) {
    if (!(error instanceof TransactionCanceledException)) throw error;
    const [record, quota] = error.CancellationReasons ?? [];
    if (record?.Code !== 'ConditionalCheckFailed') {
      if (quota?.Code === 'ConditionalCheckFailed') throw new HttpError(409, 'folder_limit');
      if (record?.Code === 'TransactionConflict' || quota?.Code === 'TransactionConflict') {
        throw new HttpError(409, 'conflict');
      }
      throw error;
    }
    const existing = await lookupFolder(id);
    if (existing.name !== name) throw new HttpError(409, 'folder_taken');
    return { status: 200, body: existing };
  }
}

export async function folderChange(deck: DeckItem, body: Record<string, unknown>): Promise<FolderChange | undefined> {
  const { folderId, folderRevision } = body;
  if (folderId === undefined && folderRevision === undefined) return;
  if (deck.customer || !Number.isSafeInteger(folderRevision) || folderId === undefined) throw badRequest();
  if (folderRevision !== (deck.folderRevision ?? 0)) throw new HttpError(409, 'folder_changed');
  const folder = folderId === null ? null : await lookupFolder(folderId);
  return {
    folder, revision: folderRevision + 1,
    guard: allOf(editorsUnchanged(deck.editors), {
      expression: 'attribute_not_exists(#customer) AND ' + (deck.folderRevision === undefined
        ? 'attribute_not_exists(#priorFolder)' : '#priorFolder = :priorFolder'),
      names: { '#customer': 'customer', '#priorFolder': 'folderRevision' },
      values: deck.folderRevision === undefined ? {} : { ':priorFolder': deck.folderRevision },
    }),
  };
}

export async function moveDeck(ctx: RouteContext): Promise<RouteResult> {
  requirePublisher(ctx);
  const deck = await loadVisibleDeck(ctx.params.slug, ctx.caller);
  if (!canEdit(deck, ctx.caller) || deck.customer || deck.takenDown || !deck.headVid) throw forbidden();
  const body = objectBody(ctx.body);
  if (body.baseRev !== deck.headRev) throw new HttpError(409, 'stale_base');
  // A lost response or failed catalog write can be retried without another metadata update.
  if (body.folderId === (deck.folderId ?? null) &&
      (body.folderRevision === (deck.folderRevision ?? 0) ||
        (deck.folderRevision && body.folderRevision === deck.folderRevision - 1))) {
    await publishPublicCatalog();
    return { status: 200, body: { slug: deck.slug, folderId: deck.folderId ?? null, folderRevision: deck.folderRevision ?? 0 } };
  }
  const change = await folderChange(deck, body);
  if (!change) throw badRequest();
  const { folder, revision, guard } = change;
  const updated = await updateDeck(deck.slug, {
    folderId: folder?.id, folderName: folder?.name, folderRevision: revision,
  }, allOf(DECK_NOT_DELETED, DECK_NOT_TAKEN_DOWN, headVidIs(deck.headVid), guard), ['folderId', 'folderName']);
  await publishPublicCatalog();
  return { status: 200, body: { slug: deck.slug, folderId: updated.folderId ?? null, folderRevision: revision } };
}
