import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';

export type ManifestEntry = { path: string; sha256: string; size: number };

export const manifestKey = (slug: string, vid: string) => `manifests/${slug}/${vid}.json`;

/** The stored manifest body, byte for byte, or null when absent. */
export async function readManifestText(slug: string, vid: string): Promise<string | null> {
  try {
    const obj = await s3().send(new GetObjectCommand({ Bucket: requiredEnv('BUCKET'), Key: manifestKey(slug, vid) }));
    return (await obj.Body?.transformToString()) ?? null;
  } catch (e) {
    if (e instanceof Error && e.name === 'NoSuchKey') return null;
    throw e;
  }
}

export async function readManifest(slug: string, vid: string): Promise<ManifestEntry[]> {
  const text = await readManifestText(slug, vid);
  if (text === null) throw new Error(`missing manifest for ${slug}/${vid}`);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error(`malformed manifest for ${slug}/${vid}`);
  // SAFETY: manifests are written only by the version commit as ManifestEntry[].
  return parsed as ManifestEntry[];
}
