import { timingSafeEqual } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/** Must match EDGE_HEADER in lib/remote.ts. */
export const EDGE_HEADER = 'x-remarp-edge';
const CACHE_MS = 5 * 60_000;

let client: SecretsManagerClient | undefined;
let cached: { value: Promise<Buffer>; until: number } | undefined;

function edgeSecret(arn: string): Promise<Buffer> {
  const time = Date.now();
  if (!cached || cached.until <= time) {
    client ??= new SecretsManagerClient({});
    const value = client.send(new GetSecretValueCommand({ SecretId: arn })).then(r => {
      if (!r.SecretString) throw new Error('empty');
      return Buffer.from(r.SecretString);
    });
    // A failed read is retried by the next connection, not cached for five minutes.
    value.catch(() => { if (cached?.value === value) cached = undefined; });
    cached = { value, until: time + CACHE_MS };
  }
  return cached.value;
}

export function resetEdgeCache() {
  cached = undefined;
  client = undefined;
}

function header(headers: Record<string, string | undefined> | undefined, name: string) {
  for (const [key, value] of Object.entries(headers ?? {})) if (key.toLowerCase() === name) return value;
}

// One count per socket, so the phase 2 switch can wait for direct connections to reach zero.
function count(path: 'Edge' | 'Direct') {
  console.log(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{
      Namespace: 'Remarp/Relay', Dimensions: [['Path']], Metrics: [{ Name: 'Connect', Unit: 'Count' }],
    }] },
    Path: path, Connect: 1,
  }));
}

/**
 * The $connect decision. A browser must come from an allowed page origin. A socket that
 * presents the CloudFront header must present the right one. Without the header the socket
 * reached execute-api directly: allowed until REMOTE_EDGE_ENFORCE is true.
 * Never logs headers or the secret.
 */
export async function admitConnect(headers: Record<string, string | undefined> | undefined): Promise<200 | 403 | 503> {
  const origin = header(headers, 'origin');
  const allowed = (process.env.REMOTE_ORIGINS ?? '').split(/\s+/).filter(Boolean);
  if (origin !== undefined && !allowed.includes(origin)) return 403;
  const arn = process.env.REMOTE_EDGE_SECRET;
  const presented = header(headers, EDGE_HEADER);
  if (!arn) return 200;
  if (presented === undefined) {
    if (process.env.REMOTE_EDGE_ENFORCE === 'true') return 403;
    count('Direct');
    return 200;
  }
  let expected: Buffer;
  try {
    expected = await edgeSecret(arn);
  } catch {
    return 503;
  }
  const given = Buffer.from(presented);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 403;
  count('Edge');
  return 200;
}
