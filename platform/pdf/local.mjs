// Renders local copies of decks with the same code as the Lambda function.
//   node local.mjs <output folder> <deck folder>[:<entry>] ...
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { contentTypeFor } from '../api/src/content-type.ts';
import { loadPublic, renderDeck } from './render.mjs';

const SITE = 'https://presentation.atomai.click';

const [out, ...decks] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
let failed = false;
await Promise.all(decks.map(async spec => {
  const [folder, entry = 'index.html'] = spec.split(':');
  const root = path.resolve(folder);
  const name = path.basename(root);
  const started = Date.now();
  try {
    const result = await renderDeck(browser, {
      entry: new URL(`/${name}/${entry}`, SITE).href,
      load: async pathname => {
        if (!pathname.startsWith(`/${name}/`)) return loadPublic(SITE, pathname);
        const file = path.join(root, pathname.slice(name.length + 1));
        if (!file.startsWith(root + path.sep)) return null;
        const body = await readFile(file).catch(() => null);
        return body && { body, contentType: contentTypeFor(file) };
      },
    });
    await writeFile(path.join(out, `${name}.pdf`), result.pdf);
    console.log(JSON.stringify({ name, pages: result.pages, bytes: result.pdf.length, seconds: Math.round((Date.now() - started) / 1000), missing: result.missing, blocked: result.blocked }));
  } catch (error) {
    failed = true;
    console.error(name, error);
  }
}));
await browser.close();
process.exitCode = failed ? 1 : 0;
