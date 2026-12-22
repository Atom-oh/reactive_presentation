import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync, version as esbuildVersion } from 'esbuild';

const PLATFORM = fileURLToPath(new URL('..', import.meta.url));

/**
 * The Docker context of the relay image: relay/Dockerfile and the bundle it runs, nothing else.
 *
 * CDK hashes this folder, and a new hash replaces the relay task. The bundle holds exactly what
 * the container runs (its sources, the shared modules and texts they import, and the npm code),
 * so no list of inputs has to be kept: an edit that does not reach the bundle keeps the task.
 *
 * `root` is the platform folder; tests pass a copy.
 */
export function relayImageContext(outdir: string, root = PLATFORM): string {
  const dir = join(outdir, 'relay-image');
  mkdirSync(dir, { recursive: true });
  const { metafile } = buildSync({
    absWorkingDir: root,
    entryPoints: ['api/src/relay-main.ts'],
    outfile: join(dir, 'relay.mjs'),
    bundle: true, platform: 'node', target: 'node22', format: 'esm', legalComments: 'none',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    // The bundle names its files in comments. Keep those the same when node_modules is a link.
    preserveSymlinks: true,
    metafile: true, logLevel: 'warning',
  });
  assertLocked(root, Object.keys(metafile.inputs));
  copyFileSync(join(root, 'relay/Dockerfile'), join(dir, 'Dockerfile'));
  return dir;
}

/**
 * The bundle takes npm code from node_modules. An install older than package-lock.json would
 * silently leave a dependency update out of the image, so refuse it.
 */
function assertLocked(root: string, inputs: string[]) {
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as
    { packages: Record<string, { version?: string }> };
  const installed = new Map([['node_modules/esbuild', esbuildVersion]]);
  for (const input of inputs) {
    // The innermost package folder, e.g. node_modules/a/node_modules/@b/c.
    const folder = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(input)?.[0];
    if (!folder || installed.has(folder)) continue;
    installed.set(folder, JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8')).version);
  }
  const stale = [...installed].filter(([folder, version]) => packages[folder]?.version !== version)
    .map(([folder, version]) => `${folder} ${version} (locked: ${packages[folder]?.version ?? 'none'})`);
  if (stale.length) {
    throw new Error(`Relay image: node_modules differs from package-lock.json, run npm ci: ${stale.join(', ')}`);
  }
}
