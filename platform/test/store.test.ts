import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listDecks, listUndeletedDecks, listVersions, updateDeck } from '../api/src/store.js';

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

// Every attribute in an expression must go through #name (date, level, duration, deleted are reserved words).
function expectOnlyAliases(expr: string, names: Record<string, string>) {
  const bare = expr
    .replace(/attribute_(not_)?exists|\bAND\b|\bOR\b|\bSET\b/g, '')
    .match(/(?<![#:\w])[A-Za-z_]\w*/g);
  expect(bare).toBeNull();
  for (const alias of expr.match(/#\w+/g) ?? []) expect(names).toHaveProperty(alias);
}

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
    expect(ExpressionAttributeNames).toEqual({ '#takenDown': 'takenDown', '#deleted': 'deleted' });
    expectOnlyAliases(FilterExpression!, ExpressionAttributeNames!);
  });

  it('listUndeletedDecks filters only on deleted', async () => {
    ddb.on(ScanCommand).resolves({ Items: [] });
    await listUndeletedDecks();
    const input = ddb.commandCalls(ScanCommand)[0].args[0].input;
    expect(input.ExpressionAttributeNames).toEqual({ '#deleted': 'deleted' });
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

  it('maps a failed condition to 404 not_found', async () => {
    ddb.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'x', $metadata: {} }));
    await expect(updateDeck('missing', { title: 't' })).rejects.toMatchObject({ status: 404, code: 'not_found' });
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
