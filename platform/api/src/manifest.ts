import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';

export type ManifestEntry = { path: string; sha256: string; size: number };

export const manifestKey = (slug: string, vid: string) => `manifests/${slug}/${vid}.json`;

export async function readManifest(slug: string, vid: string): Promise<ManifestEntry[]> {
  const obj = await s3().send(new GetObjectCommand({ Bucket: requiredEnv('BUCKET'), Key: manifestKey(slug, vid) }));
  const text = await obj.Body?.transformToString();
  if (text === undefined) throw new Error(`empty manifest for ${slug}/${vid}`);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error(`malformed manifest for ${slug}/${vid}`);
  // SAFETY: manifests are written only by the version commit as ManifestEntry[].
  return parsed as ManifestEntry[];
}
