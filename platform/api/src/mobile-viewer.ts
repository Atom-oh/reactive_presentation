import { createHash } from 'node:crypto';
import viewer from './mobile-viewer.js.txt?raw';
import { badRequest } from './route.js';

export function isSlideRuntime(path: string): boolean {
  return path === 'common/slide-framework.js' || path === '_fw/4.0/remarp.js';
}

const marker = '\n/* remarp mobile viewer sha256: ';
const digest = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');
const suffix = Buffer.from(marker + digest(viewer) + ' */\n' + viewer);

/** Only the routed copy changes. A source from an earlier bundling CLI may already have a viewer. */
export function withMobileViewer(source: Buffer): Buffer {
  if (!source.includes('class SlideFramework')) return source;
  const start = source.lastIndexOf(marker);
  if (start < 0) return Buffer.concat([source, suffix]);

  const hashStart = start + marker.length;
  const end = hashStart + 64;
  const payload = source.subarray(end + 4);
  if (source.toString('utf8', end, end + 4) !== ' */\n' ||
      digest(payload) !== source.toString('utf8', hashStart, end)) {
    throw badRequest('modified mobile viewer in slide runtime');
  }
  return Buffer.concat([source.subarray(0, start), suffix]);
}
