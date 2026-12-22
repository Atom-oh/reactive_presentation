import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App, Stack } from 'aws-cdk-lib';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { relayImageContext } from '../lib/relay-image.js';
import { RelayTestStack } from '../lib/relay-test-stack.js';

const PLATFORM = fileURLToPath(new URL('..', import.meta.url));
const FILES = ['api', 'relay', 'package.json', 'package-lock.json', 'tsconfig.json'];

describe('relay image asset', () => {
  let base: string;
  let root: string;
  let original: string;

  /** The hash CDK gives the image: a new one replaces the relay task. */
  function hash(from = root) {
    const outdir = mkdtempSync(join(base, 'out-'));
    const stack = new Stack(new App({ outdir }), 'Test');
    return new DockerImageAsset(stack, 'Relay', {
      directory: relayImageContext(outdir, from), platform: Platform.LINUX_ARM64,
    }).assetHash;
  }
  const append = (path: string, text: string) => appendFileSync(join(root, path), text);
  function editJson(path: string, edit: (json: any) => void) {
    const json = JSON.parse(readFileSync(join(root, path), 'utf8'));
    edit(json);
    writeFileSync(join(root, path), JSON.stringify(json, null, 2));
  }

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'remarp-relay-image-'));
    original = hash(PLATFORM);
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  // A copy of the platform folder. Packages are links, except ws, which a test edits.
  beforeEach(() => {
    root = mkdtempSync(join(base, 'platform-'));
    for (const file of FILES) cpSync(join(PLATFORM, file), join(root, file), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    for (const name of readdirSync(join(PLATFORM, 'node_modules'))) {
      const from = join(PLATFORM, 'node_modules', name);
      if (name === 'ws') cpSync(from, join(root, 'node_modules', name), { recursive: true });
      else symlinkSync(from, join(root, 'node_modules', name));
    }
  });

  it('is what the relay service deploys, with only the bundle and the Dockerfile', () => {
    const outdir = mkdtempSync(join(base, 'out-'));
    // No lookup context: CDK's placeholder VPC is enough here.
    new RelayTestStack(new App({ outdir, context: { 'aws:cdk:bundling-stacks': [] } }), 'Test',
      { env: { account: '111111111111', region: 'ap-northeast-2' } });
    expect(readdirSync(join(outdir, `asset.${original}`)).sort()).toEqual(['Dockerfile', 'relay.mjs']);
  });

  it('is the same from another folder with linked packages', () => {
    expect(hash()).toBe(original);
  });

  it.each([
    ['the API handler', () => append('api/src/handler.ts', '\nconsole.log("changed");\n')],
    ['another API module', () => append('api/src/workspace.ts', '\nconsole.log("changed");\n')],
    ['a new API file', () => writeFileSync(join(root, 'api/src/new-route.ts'), 'console.log("new");\n')],
    ['a package.json script', () => editJson('package.json', p => { p.scripts.extra = 'true'; })],
    ['the locked version of a package the relay does not use', () =>
      editJson('package-lock.json', l => { l.packages['node_modules/yaml'].version = '0.0.1'; })],
  ])('keeps its hash when %s changes', (_, change) => {
    change();
    expect(hash()).toBe(original);
  });

  it.each([
    ['the entry point', () => append('api/src/relay-main.ts', '\nconsole.log("changed");\n')],
    ['the relay server', () => append('api/src/relay-server.ts', '\nconsole.log("changed");\n')],
    ['a module shared with the API', () => append('api/src/slug.ts', '\nconsole.log("changed");\n')],
    ['the phone page', () => append('api/src/remote.html.txt', '<!-- changed -->')],
    ['the phone script', () => append('api/src/remote.js.txt', '\n// changed\n')],
    ['the code of a bundled package', () => append('node_modules/ws/lib/websocket.js', '\nconsole.log("changed");\n')],
    ['a module the relay newly imports', () => {
      writeFileSync(join(root, 'api/src/new-shared.ts'), 'console.log("shared");\n');
      append('api/src/relay-server.ts', "\nimport './new-shared.js';\n");
    }],
    ['the Dockerfile', () => append('relay/Dockerfile', 'ENV CHANGED=1\n')],
  ])('gets a new hash when %s changes', (_, change) => {
    change();
    expect(hash()).not.toBe(original);
  });

  it('refuses a node_modules older than package-lock.json', () => {
    editJson('package-lock.json', l => { l.packages['node_modules/ws'].version = '99.0.0'; });
    expect(() => hash()).toThrow(/run npm ci: node_modules\/ws .*locked: 99\.0\.0/);
  });
});
