import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { chromium } from 'playwright-core';
import { loadPublic, renderDeck } from './render.mjs';

const s3 = new S3Client({});
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const VERSION = /^v\d+-[0-9a-f]+$/;

/** Null when the object does not exist. */
async function read(Command, Key) {
  try {
    return await s3.send(new Command({ Bucket: process.env.BUCKET, Key }));
  } catch (error) {
    if (error.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

/** What the edge router refuses (router.js readableDeckPath): a PDF shows only what a viewer can open. */
const isPrivatePath = path =>
  !path.startsWith('_fw/') && (/\.md$/i.test(path) || path.split('/').some(part => /^[._]/.test(part)));

/** RFC 8187. */
const encodeFilename = name =>
  encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Renders one version of a deck and stores it as `<slug>.pdf` beside the version's files, so the deck's own route,
 * password and takedown apply to it. Safe to repeat: an existing PDF, rendered or uploaded by the author, is kept.
 */
export async function handler({ slug, vid, customer, entry = 'index.html', title = slug }) {
  if (!NAME.test(slug) || !VERSION.test(vid) || (customer !== undefined && !NAME.test(customer))) {
    throw new Error('invalid event');
  }
  const prefix = `decks/${slug}/${vid}/`;
  const key = `${prefix}${slug}.pdf`;
  if (await read(HeadObjectCommand, key)) return { key, skipped: true };

  const started = Date.now();
  const base = `/${customer ? `${customer}/` : ''}${slug}/`;
  const first = await read(HeadObjectCommand, prefix + entry);
  if (!first) throw new Error(`missing ${prefix}${entry}`);
  const browser = await chromium.launch({
    args: ['--no-zygote', '--disable-gpu', '--font-render-hinting=none'],
    // Deck scripts run in this browser; the function's credentials stay out of its environment.
    env: { PATH: process.env.PATH, HOME: '/tmp', LANG: 'C.UTF-8' },
  });
  try {
    const { pdf, ...result } = await renderDeck(browser, {
      entry: new URL(base + entry, process.env.BASE_URL).href,
      load: async pathname => {
        if (!pathname.startsWith(base)) return loadPublic(process.env.BASE_URL, pathname);
        const path = pathname.slice(base.length);
        if (isPrivatePath(path)) return null;
        const object = await read(GetObjectCommand, prefix + path);
        return object && { body: Buffer.from(await object.Body.transformToByteArray()), contentType: object.ContentType };
      },
    });
    try {
      await s3.send(new PutObjectCommand({
        Bucket: process.env.BUCKET,
        Key: key,
        Body: pdf,
        ContentType: 'application/pdf',
        ContentDisposition: `attachment; filename="${slug}.pdf"; filename*=UTF-8''${encodeFilename(title)}.pdf`,
        // The version's own policy: private for customer decks.
        CacheControl: first.CacheControl,
        IfNoneMatch: '*',
      }));
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 412) throw error; // a duplicate event finished first
    }
    const summary = { key, bytes: pdf.length, seconds: Math.round((Date.now() - started) / 1000), ...result };
    console.log(JSON.stringify(summary));
    return summary;
  } finally {
    await browser.close();
  }
}
