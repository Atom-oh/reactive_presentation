// node --test handler.test.mjs   (after npm ci)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { STSClient } from '@aws-sdk/client-sts';
import { isReadable } from './handler.mjs';

Object.assign(process.env, { AWS_REGION: 'ap-northeast-2', BUCKET: 'content', RENDERER: 'renderer', ACCESS_ROLE: 'role' });
const { handler: start } = await import('./start.mjs');

test('reads exactly the deck files the edge router serves', () => {
  const source = readFileSync(new URL('../lib/edge/router.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  const cloudfront = { kvs: () => ({}) };
  const readableDeckPath = new Function('cf', 'cloudfront', `${source}\nreturn readableDeckPath;`)(cloudfront, cloudfront);
  for (const path of ['index.html', 'docs/a.html', 'notes.md', 'NOTES.MD', '.env', 'a/.git/x', '_private/a.js', '../v1/index.html',
    '_fw/4.0/remarp.js', '_fw/4.0/theme.css', '_fw/notes.md', '_fw/4.0/notes.md', '_fw/../secret', '_fw/4.0/remarp.js/../x']) {
    assert.equal(isReadable(path), readableDeckPath('/' + path), path);
  }
});

const image = fields => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { S: value }]));
const record = (before, deck) => ({ dynamodb: { OldImage: before && image(before), NewImage: deck && image(deck) } });
const DECK = { slug: 'deck-a', headVid: 'v2-0a1b2c3d', customer: 'acme', entry: 'index.html', title: '제목' };

function mock(t) {
  const assumed = t.mock.method(STSClient.prototype, 'send', async () => ({
    Credentials: { AccessKeyId: 'id', SecretAccessKey: 'secret', SessionToken: 'token', Expiration: new Date() },
  }));
  const invoked = t.mock.method(LambdaClient.prototype, 'send', async () => ({}));
  const inputs = method => method.mock.calls.map(call => call.arguments[0].input);
  return { assumed: () => inputs(assumed), invoked: () => inputs(invoked) };
}

test('starts a new live version with credentials for its own folder', async t => {
  const calls = mock(t);
  await start({ Records: [record({ ...DECK, headVid: 'v1-00000000' }, DECK)] });
  const [{ RoleArn, Policy }] = calls.assumed();
  assert.equal(RoleArn, 'role');
  assert.deepEqual(JSON.parse(Policy).Statement.map(({ Action, Resource }) => [Action, Resource]), [
    ['s3:GetObject', 'arn:aws:s3:::content/decks/deck-a/v2-0a1b2c3d/*'],
    ['s3:PutObject', 'arn:aws:s3:::content/decks/deck-a/v2-0a1b2c3d/deck-a.pdf'],
  ]);
  const [{ Payload, ...request }] = calls.invoked();
  assert.deepEqual(request, { FunctionName: 'renderer', InvocationType: 'Event', TenantId: 'deck-a' });
  assert.deepEqual(JSON.parse(Payload), {
    slug: 'deck-a', vid: 'v2-0a1b2c3d', customer: 'acme', entry: 'index.html', title: '제목',
    credentials: { accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: 'token' },
  });
});

test('ignores changes that keep the version, drafts and removed decks', async t => {
  const calls = mock(t);
  await start({ Records: [record(DECK, { ...DECK, title: '새 제목' }), record(null, { slug: 'draft' }), record(DECK, null)] });
  assert.equal(calls.assumed().length + calls.invoked().length, 0);
});

test('starts a deck item from the backfill, and refuses names that would widen the policy', async t => {
  const calls = mock(t);
  await start(DECK);
  assert.equal(calls.invoked().length, 1);
  for (const bad of [{ slug: '*' }, { headVid: '*' }, { slug: 'a/../b' }, { customer: '../x' }]) {
    await assert.rejects(start({ ...DECK, ...bad }), /invalid deck/);
  }
  assert.equal(calls.assumed().length, 1);
});
