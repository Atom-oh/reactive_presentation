import { timingSafeEqual } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/** Must match EDGE_HEADER in lib/remote.ts. */
export const EDGE_HEADER = 'x-remarp-edge';
const CACHE_MS = 5 * 60_000;

type Stage = 'AWSCURRENT' | 'AWSPREVIOUS';
let client: SecretsManagerClient | undefined;
const cache = new Map<Stage, { value: Promise<Buffer | undefined>; until: number }>();

// The value under a staging label, or undefined when no version carries AWSPREVIOUS (no
// rotation yet, or the old value was retired). Other failures reject and are retried by the
// next socket, never cached for five minutes.
function edgeSecret(arn: string, stage: Stage): Promise<Buffer | undefined> {
  const time = Date.now();
  const hit = cache.get(stage);
  if (hit && hit.until > time) return hit.value;
  client ??= new SecretsManagerClient({});
  const value = client.send(new GetSecretValueCommand({ SecretId: arn, VersionStage: stage })).then(r => {
    if (!r.SecretString) throw new Error('empty');
    return Buffer.from(r.SecretString);
  }, (error: unknown) => {
    if (stage === 'AWSPREVIOUS' && error instanceof Error && error.name === 'ResourceNotFoundException') return undefined;
    throw error;
  });
  value.catch(() => { if (cache.get(stage)?.value === value) cache.delete(stage); });
  cache.set(stage, { value, until: time + CACHE_MS });
  return value;
}

/** Rejects unless the current value can be read (the container's startup check). */
export async function checkEdgeSecret() {
  await edgeSecret(process.env.REMOTE_EDGE_SECRET!, 'AWSCURRENT');
}

export function resetEdgeCache() {
  cache.clear();
  client = undefined;
}

const same = (given: Buffer, expected: Buffer | undefined) =>
  expected !== undefined && given.length === expected.length && timingSafeEqual(given, expected);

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
 * presents the CloudFront header must present the current value or, during a rotation, the
 * previous one (AWSPREVIOUS), which CloudFront keeps sending until its update is deployed.
 * Without the header the socket reached execute-api directly: allowed until
 * REMOTE_EDGE_ENFORCE is true. Never logs headers or the secret.
 */
export async function admitConnect(
  headers: Record<string, string | undefined> | undefined,
  // The container also gates the page with this check; only sockets are counted.
  { metric = true }: { metric?: boolean } = {},
): Promise<200 | 403 | 503> {
  const origin = header(headers, 'origin');
  const allowed = (process.env.REMOTE_ORIGINS ?? '').split(/\s+/).filter(Boolean);
  if (origin !== undefined && !allowed.includes(origin)) return 403;
  const arn = process.env.REMOTE_EDGE_SECRET;
  const presented = header(headers, EDGE_HEADER);
  if (!arn) return 200;
  if (presented === undefined) {
    if (process.env.REMOTE_EDGE_ENFORCE === 'true') return 403;
    if (metric) count('Direct');
    return 200;
  }
  const given = Buffer.from(presented);
  try {
    // The previous value is read only when the current one does not match.
    if (!same(given, await edgeSecret(arn, 'AWSCURRENT')) && !same(given, await edgeSecret(arn, 'AWSPREVIOUS'))) {
      return 403;
    }
  } catch {
    return 503;
  }
  if (metric) count('Edge');
  return 200;
}
