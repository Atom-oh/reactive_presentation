import { createHash } from 'node:crypto';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { DeleteCommand, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { dynamo } from './aws-clients.js';
import { requiredEnv } from './env.js';

// The API role's IAM statement requires this context. The key policy is the CDK default (account root),
// so other principals in the account with kms:Decrypt on the key could still decrypt.
const PURPOSE = 'remarp-customer-password';

let kmsClient: KMSClient | undefined;
export const kms = (): KMSClient => (kmsClient ??= new KMSClient({}));

const context = (customer: string) => ({ purpose: PURPOSE, customer });
const table = () => requiredEnv('TABLE_CUSTOMER_SECRETS');

/** One-way tag of the KVS value, so listings can tell a stale secret without KMS. */
export const routeDigest = (kvsValue: string): string => createHash('sha256').update(kvsValue, 'utf8').digest('hex');

export type SecretItem = {
  customer: string;
  ciphertext: Uint8Array;
  routeDigest: string;
  updatedAt: string;
  updatedBy: string;
};

/** Encrypts under the customer's context; a ciphertext moved to another customer will not decrypt. */
export async function sealPassword(customer: string, password: string): Promise<Uint8Array> {
  const out = await kms().send(new EncryptCommand({
    KeyId: requiredEnv('CUSTOMER_KEY_ID'),
    Plaintext: new TextEncoder().encode(password),
    EncryptionContext: context(customer),
  }));
  if (!out.CiphertextBlob) throw new Error('KMS Encrypt returned no ciphertext');
  return out.CiphertextBlob;
}

export async function openPassword(customer: string, ciphertext: Uint8Array): Promise<string> {
  const out = await kms().send(new DecryptCommand({
    KeyId: requiredEnv('CUSTOMER_KEY_ID'),
    CiphertextBlob: ciphertext,
    EncryptionContext: context(customer),
  }));
  if (!out.Plaintext) throw new Error('KMS Decrypt returned no plaintext');
  return new TextDecoder('utf-8', { fatal: true }).decode(out.Plaintext);
}

export async function putSecret(item: SecretItem): Promise<void> {
  await dynamo().send(new PutCommand({ TableName: table(), Item: item }));
}

export async function getSecret(customer: string): Promise<SecretItem | undefined> {
  const out = await dynamo().send(new GetCommand({ TableName: table(), Key: { customer }, ConsistentRead: true }));
  return out.Item as SecretItem | undefined;
}

export async function deleteSecret(customer: string): Promise<void> {
  await dynamo().send(new DeleteCommand({ TableName: table(), Key: { customer } }));
}

/** customer → routeDigest for every stored secret; ciphertexts are not read. */
export async function secretDigests(): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  let start: Record<string, unknown> | undefined;
  do {
    const out = await dynamo().send(new ScanCommand({
      TableName: table(),
      ProjectionExpression: 'customer, routeDigest',
      ExclusiveStartKey: start,
    }));
    for (const item of out.Items ?? []) {
      if (typeof item.customer === 'string' && typeof item.routeDigest === 'string') digests.set(item.customer, item.routeDigest);
    }
    start = out.LastEvaluatedKey;
  } while (start);
  return digests;
}
