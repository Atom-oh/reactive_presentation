import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allOf,
  DECK_NOT_DELETED,
  DECK_NOT_TAKEN_DOWN,
  editorsUnchanged,
  getDeck,
  listDecks,
  listUndeletedDecks,
  listVersions,
  updateDeck,
} from '../api/src/store.js';

const ddb = mockClient(DynamoDBDocumentClient);

beforeAll(() => {
  vi.stubEnv('AWS_REGION', 'ap-northeast-2');
  vi.stubEnv('TABLE_DECKS', 'Decks');
  vi.stubEnv('TABLE_VERSIONS', 'Versions');
});
afterAll(() => {
  vi.unstubAllEnvs();
  ddb.restore();
});
beforeEach(() => ddb.reset());

// Every attribute in an expression must go through #name; DynamoDB rejects reserved words used bare.
function expectOnlyAliases(expr: string, names: Record<string, string>) {
  const bare = expr
    .replace(/attribute_(not_)?exists|\bAND\b|\bOR\b|\bSET\b|\bREMOVE\b/g, '')
    .match(/(?<![#:\w])[A-Za-z_]\w*/g);
  expect(bare).toBeNull();
  for (const alias of expr.match(/#\w+/g) ?? []) expect(names).toHaveProperty(alias);
}

describe('getDeck', () => {
  it('is a consistent read (reconcileRoute depends on it)', async () => {
    ddb.on(GetCommand).resolves({ Item: { slug: 'a' } });
    expect(await getDeck('a')).toEqual({ slug: 'a' });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input).toEqual({ TableName: 'Decks', Key: { slug: 'a' }, ConsistentRead: true });
  });
});

describe('listDecks', () => {
  it('scans consistently with aliased filters and follows LastEvaluatedKey', async () => {
    ddb
      .on(ScanCommand)
      .resolvesOnce({ Items: [{ slug: 'a' }], LastEvaluatedKey: { slug: 'a' } })
      .resolvesOnce({ Items: [{ slug: 'b' }] });
    expect((await listDecks()).map((d) => d.slug)).toEqual(['a', 'b']);
    const calls = ddb.commandCalls(ScanCommand).map((c) => c.args[0].input);
    expect(calls[1].ExclusiveStartKey).toEqual({ slug: 'a' });
    const { FilterExpression, ExpressionAttributeNames, ConsistentRead } = calls[0];
    expect(ConsistentRead).toBe(true);
    expect(ExpressionAttributeNames).toEqual({ '#cTakenDown': 'takenDown', '#cDeleted': 'deleted', '#cUnreleased': 'unreleased' });
    expectOnlyAliases(FilterExpression!, ExpressionAttributeNames!);
  });

  it('listUndeletedDecks filters only on deleted', async () => {
    ddb.on(ScanCommand).resolves({ Items: [] });
    await listUndeletedDecks();
    const input = ddb.commandCalls(ScanCommand)[0].args[0].input;
    expect(input.ExpressionAttributeNames).toEqual({ '#cDeleted': 'deleted' });
    expectOnlyAliases(input.FilterExpression!, input.ExpressionAttributeNames!);
  });
});

describe('updateDeck', () => {
  it('aliases every field, refuses to upsert and returns the new item', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { slug: 'a', duration: 30 } });
    const out = await updateDeck('a', { duration: 30, date: '2026-01-01', description: undefined });
    expect(out).toEqual({ slug: 'a', duration: 30 });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe('attribute_exists(#slug)');
    expect(input.ReturnValues).toBe('ALL_NEW');
    expectOnlyAliases(input.UpdateExpression!, input.ExpressionAttributeNames!);
    expectOnlyAliases(input.ConditionExpression!, input.ExpressionAttributeNames!);
    expect(Object.values(input.ExpressionAttributeValues!)).toEqual([30, '2026-01-01']);
  });

  it('REMOVEs the listed fields with aliases, alongside the SETs', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { slug: 'a', duration: 30 } });
    await updateDeck('a', { duration: 30 }, undefined, ['description', 'event']);
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toMatch(/^SET #f0 = :f0 REMOVE #r0, #r1$/);
    expect(input.ExpressionAttributeNames).toMatchObject({ '#f0': 'duration', '#r0': 'description', '#r1': 'event' });
    expectOnlyAliases(input.UpdateExpression!, input.ExpressionAttributeNames!);
  });

  it('never REMOVEs a field the same patch sets', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { slug: 'a' } });
    await updateDeck('a', { description: 'd' }, undefined, ['description']);
    expect(ddb.commandCalls(UpdateCommand)[0].args[0].input.UpdateExpression).toBe('SET #f0 = :f0');
  });

  it('maps a failed condition to 404 not_found', async () => {
    ddb.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'x', $metadata: {} }));
    await expect(updateDeck('missing', { title: 't' })).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(updateDeck('missing', { title: 't' }, DECK_NOT_DELETED)).rejects.toMatchObject({ status: 404 });
  });

  it('ANDs an extra aliased condition and maps its failure on an existing deck to 409 conflict', async () => {
    const cond = allOf(DECK_NOT_DELETED, DECK_NOT_TAKEN_DOWN, editorsUnchanged(['s1']));
    ddb.on(UpdateCommand).rejects(
      new ConditionalCheckFailedException({ message: 'x', $metadata: {}, Item: { slug: { S: 'a' } } }),
    );
    await expect(updateDeck('a', { editors: ['s1', 's2'] }, cond)).rejects.toMatchObject({ status: 409, code: 'conflict' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe(`attribute_exists(#slug) AND ${cond.expression}`);
    expect(input.ReturnValuesOnConditionCheckFailure).toBe('ALL_OLD');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':cTrue': true, ':cPrevEditors': ['s1'], ':f0': ['s1', 's2'] });
    expectOnlyAliases(input.ConditionExpression!, input.ExpressionAttributeNames!);
  });

  it('exposes fragments whose placeholders never collide with patch placeholders', () => {
    const c = allOf(DECK_NOT_DELETED, DECK_NOT_TAKEN_DOWN, editorsUnchanged([]));
    for (const k of [...Object.keys(c.names), ...Object.keys(c.values)]) expect(k).toMatch(/^[#:]c[A-Z]/);
    expect(c.values).toEqual({ ':cTrue': true, ':cPrevEditors': [] });
  });
});

describe('listVersions', () => {
  it('pages through the query and sorts by rev', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ slug: 'a', rev: 2 }], LastEvaluatedKey: { slug: 'a', rev: 2 } })
      .resolvesOnce({ Items: [{ slug: 'a', rev: 1 }] });
    expect((await listVersions('a')).map((v) => v.rev)).toEqual([1, 2]);
    expect(ddb.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey).toEqual({ slug: 'a', rev: 2 });
  });
});
