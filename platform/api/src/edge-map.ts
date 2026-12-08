// Registers the pure-JS SigV4A signer the KVS API requires (no native CRT binary in the bundle).
import '@aws-sdk/signature-v4a';
import {
  CloudFrontKeyValueStoreClient,
  DeleteKeyCommand,
  DescribeKeyValueStoreCommand,
  PutKeyCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import { requiredEnv } from './env.js';

/** The CloudFront KeyValueStore the edge router reads: first path segment → route value. */
export interface EdgeMap {
  put(key: string, value: string): Promise<void>;
  /** Removing a missing key is not an error. */
  remove(key: string): Promise<void>;
}

const MAX_RETRIES = 5;

const errName = (e: unknown) => (e instanceof Error ? e.name : '');

export function createEdgeMap(opts: { client: CloudFrontKeyValueStoreClient; kvsArn: string }): EdgeMap {
  const { client, kvsArn } = opts;

  // Each write needs the store's current ETag; a concurrent writer changes it (ConflictException).
  async function withEtag(write: (etag: string) => Promise<unknown>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const { ETag } = await client.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));
      if (!ETag) throw new Error('DescribeKeyValueStore returned no ETag');
      try {
        await write(ETag);
        return;
      } catch (e) {
        if (errName(e) !== 'ConflictException' || attempt >= MAX_RETRIES) throw e;
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
      }
    }
  }

  return {
    put: (key, value) =>
      withEtag((etag) => client.send(new PutKeyCommand({ KvsARN: kvsArn, Key: key, Value: value, IfMatch: etag }))),
    remove: (key) =>
      withEtag(async (etag) => {
        try {
          await client.send(new DeleteKeyCommand({ KvsARN: kvsArn, Key: key, IfMatch: etag }));
        } catch (e) {
          // DescribeKeyValueStore already proved the store exists, so this means the key is absent.
          if (errName(e) !== 'ResourceNotFoundException') throw e;
        }
      }),
  };
}

let defaultMap: EdgeMap | undefined;
const lazyDefault = (): EdgeMap =>
  (defaultMap ??= createEdgeMap({ client: new CloudFrontKeyValueStoreClient({}), kvsArn: requiredEnv('KVS_ARN') }));

/** Default edge map from env `KVS_ARN`, created on first use. */
export const edgeMap: EdgeMap = {
  put: (key, value) => lazyDefault().put(key, value),
  remove: (key) => lazyDefault().remove(key),
};
