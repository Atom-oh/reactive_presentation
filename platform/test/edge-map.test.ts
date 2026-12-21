import {
  CloudFrontKeyValueStoreClient,
  ConflictException,
  DeleteKeyCommand,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  ListKeysCommand,
  PutKeyCommand,
  ResourceNotFoundException,
  ValidationException,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createEdgeMap, KeyExistsError } from '../api/src/edge-map.js';

const ARN = 'arn:aws:cloudfront::123456789012:key-value-store/0000-test';
const kvs = mockClient(CloudFrontKeyValueStoreClient);
const conflict = () => new ConflictException({ message: 'etag mismatch', $metadata: {} });

let etags = 0;
beforeEach(() => {
  kvs.reset();
  etags = 0;
  kvs.on(DescribeKeyValueStoreCommand).callsFake(async () => ({ ETag: `e${++etags}`, ItemCount: 0 }));
});
afterAll(() => kvs.restore());

const edge = () => createEdgeMap({ client: new CloudFrontKeyValueStoreClient({ region: 'us-east-1' }), kvsArn: ARN });

describe('edgeMap.put', () => {
  it('describes for the ETag and puts with IfMatch', async () => {
    kvs.on(PutKeyCommand).resolves({ ETag: 'next' });
    await edge().put('deck-a', 'd:v1-0a1b2c3d');
    expect(kvs.commandCalls(DescribeKeyValueStoreCommand)[0].args[0].input).toEqual({ KvsARN: ARN });
    expect(kvs.commandCalls(PutKeyCommand)[0].args[0].input).toEqual({
      KvsARN: ARN,
      Key: 'deck-a',
      Value: 'd:v1-0a1b2c3d',
      IfMatch: 'e1',
    });
  });

  it('re-describes and retries on ConflictException', async () => {
    kvs.on(PutKeyCommand).rejectsOnce(conflict()).rejectsOnce(conflict()).resolves({ ETag: 'next' });
    await edge().put('deck-a', 'd:v2-0a1b2c3d');
    expect(kvs.commandCalls(DescribeKeyValueStoreCommand)).toHaveLength(3);
    expect(kvs.commandCalls(PutKeyCommand).map((c) => c.args[0].input.IfMatch)).toEqual(['e1', 'e2', 'e3']);
  });

  it('gives up after 5 retries', async () => {
    kvs.on(PutKeyCommand).rejects(conflict());
    await expect(edge().put('deck-a', 'd:v1-x')).rejects.toBeInstanceOf(ConflictException);
    expect(kvs.commandCalls(PutKeyCommand)).toHaveLength(6);
  });

  it('does not retry other errors', async () => {
    kvs.on(PutKeyCommand).rejects(new ValidationException({ message: 'bad', $metadata: {} }));
    await expect(edge().put('deck-a', 'd:v1-x')).rejects.toBeInstanceOf(ValidationException);
    expect(kvs.commandCalls(PutKeyCommand)).toHaveLength(1);
  });
});

describe('edgeMap.put with ifAbsent', () => {
  const missing = () => new ResourceNotFoundException({ message: 'no key', $metadata: {} });

  it('reads the key after taking the ETag and writes under that ETag when it is absent', async () => {
    kvs.on(GetKeyCommand).rejects(missing());
    kvs.on(PutKeyCommand).resolves({ ETag: 'next' });
    await edge().put('acme', 'c:abc', { ifAbsent: true });
    const order = kvs.calls().map((c) => c.args[0].constructor.name);
    expect(order).toEqual(['DescribeKeyValueStoreCommand', 'GetKeyCommand', 'PutKeyCommand']);
    expect(kvs.commandCalls(PutKeyCommand)[0].args[0].input).toEqual({ KvsARN: ARN, Key: 'acme', Value: 'c:abc', IfMatch: 'e1' });
  });

  it('throws KeyExistsError with the current value and never writes when the key exists', async () => {
    kvs.on(GetKeyCommand).resolves({ Key: 'acme', Value: 's' });
    const error = await edge().put('acme', 'c:abc', { ifAbsent: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeyExistsError);
    expect((error as KeyExistsError).value).toBe('s');
    expect(kvs.commandCalls(PutKeyCommand)).toHaveLength(0);
  });

  it('re-checks after a conflict, so a concurrent writer of the same key wins', async () => {
    kvs.on(GetKeyCommand).rejectsOnce(missing()).resolves({ Key: 'acme', Value: 'c:other' });
    kvs.on(PutKeyCommand).rejectsOnce(conflict()).resolves({ ETag: 'next' });
    await expect(edge().put('acme', 'c:abc', { ifAbsent: true })).rejects.toBeInstanceOf(KeyExistsError);
    expect(kvs.commandCalls(PutKeyCommand)).toHaveLength(1);
    expect(kvs.commandCalls(DescribeKeyValueStoreCommand)).toHaveLength(2);
  });
});

describe('edgeMap.remove', () => {
  it('deletes with IfMatch and retries on conflict', async () => {
    kvs.on(DeleteKeyCommand).rejectsOnce(conflict()).resolves({ ETag: 'next' });
    await edge().remove('deck-a');
    expect(kvs.commandCalls(DeleteKeyCommand).map((c) => c.args[0].input)).toEqual([
      { KvsARN: ARN, Key: 'deck-a', IfMatch: 'e1' },
      { KvsARN: ARN, Key: 'deck-a', IfMatch: 'e2' },
    ]);
  });

  it('treats a missing key as success', async () => {
    kvs.on(DeleteKeyCommand).rejects(new ResourceNotFoundException({ message: 'no key', $metadata: {} }));
    await expect(edge().remove('gone')).resolves.toBeUndefined();
  });

  it('still fails when the store itself is missing', async () => {
    kvs.on(DescribeKeyValueStoreCommand).rejects(new ResourceNotFoundException({ message: 'no kvs', $metadata: {} }));
    await expect(edge().remove('deck-a')).rejects.toBeInstanceOf(ResourceNotFoundException);
  });
});

describe('edgeMap.get', () => {
  it('returns the value, or undefined for a missing key', async () => {
    kvs.on(GetKeyCommand, { Key: 'acme' }).resolves({ Key: 'acme', Value: 'c:abc' });
    kvs.on(GetKeyCommand, { Key: 'nope' }).rejects(Object.assign(new Error('x'), { name: 'ResourceNotFoundException' }));
    const map = edge();
    expect(await map.get('acme')).toBe('c:abc');
    expect(await map.get('nope')).toBeUndefined();
    expect(kvs.commandCalls(GetKeyCommand)[0].args[0].input).toEqual({ KvsARN: ARN, Key: 'acme' });
    expect(kvs.commandCalls(DescribeKeyValueStoreCommand)).toHaveLength(0);
  });

  it('propagates any other error', async () => {
    kvs.on(GetKeyCommand).rejects(new ValidationException({ message: 'bad', $metadata: {} }));
    await expect(edge().get('acme')).rejects.toBeInstanceOf(ValidationException);
  });
});

describe('edgeMap.list', () => {
  it('follows NextToken until absent', async () => {
    kvs
      .on(ListKeysCommand)
      .resolvesOnce({ Items: [{ Key: 'a', Value: 's' }], NextToken: 't1' })
      .resolvesOnce({ Items: [{ Key: 'acme', Value: 'c:abc' }] });
    expect(await edge().list()).toEqual([
      { key: 'a', value: 's' },
      { key: 'acme', value: 'c:abc' },
    ]);
    expect(kvs.commandCalls(ListKeysCommand).map((c) => c.args[0].input)).toEqual([
      { KvsARN: ARN, MaxResults: 50 },
      { KvsARN: ARN, MaxResults: 50, NextToken: 't1' },
    ]);
  });

  it('returns [] for an empty store', async () => {
    kvs.on(ListKeysCommand).resolves({});
    expect(await edge().list()).toEqual([]);
  });
});

describe('SigV4A', () => {
  it('signs KVS requests with the pure-JS SigV4A signer', async () => {
    kvs.restore();
    let auth = '';
    let regionSet = '';
    const client = new CloudFrontKeyValueStoreClient({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
      requestHandler: {
        handle: async (req: { headers: Record<string, string> }) => {
          auth = req.headers.authorization ?? '';
          regionSet = req.headers['x-amz-region-set'] ?? '';
          throw new Error('captured');
        },
      },
    });
    await expect(createEdgeMap({ client, kvsArn: ARN }).put('k', 'v')).rejects.toThrow('captured');
    expect(auth).toMatch(/^AWS4-ECDSA-P256-SHA256 /);
    expect(regionSet).toBe('*');
  });
});
