/**
 * Prints the PDF link of every live deck, and queues the PDFs that do not exist yet. Safe to repeat.
 *
 *   AWS_REGION=ap-northeast-2 BUCKET=<BucketName> TABLE_DECKS=<DecksTableName> PDF_FUNCTION=<PdfFunctionName> \
 *     npx tsx scripts/backfill-pdfs.ts [--dry-run]
 *
 * The values are stack outputs. Rendering is asynchronous: run it again with --dry-run a few minutes later.
 */
import { execFileSync } from 'node:child_process';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { httpStatus, s3 } from '../api/src/aws-clients.js';
import { requiredEnv } from '../api/src/env.js';
import { listDecks, type DeckItem } from '../api/src/store.js';

const baseUrl = process.env.BASE_URL ?? 'https://presentation.atomai.click';
const dryRun = process.argv.includes('--dry-run');
const bucket = requiredEnv('BUCKET');
const functionName = requiredEnv('PDF_FUNCTION');

function queue({ slug, headVid, customer, entry, title }: DeckItem) {
  execFileSync('aws', ['lambda', 'invoke', '--function-name', functionName, '--invocation-type', 'Event',
    '--cli-binary-format', 'raw-in-base64-out', '--payload', JSON.stringify({ slug, headVid, customer, entry, title }), '/dev/null']);
}

for (const deck of await listDecks()) {
  const { slug, headVid, customer } = deck;
  if (!headVid) continue; // created, never published
  const exists = await s3().send(new HeadObjectCommand({ Bucket: bucket, Key: `decks/${slug}/${headVid}/${slug}.pdf` }))
    .then(() => true, (error: Error) => {
      if (httpStatus(error) === 404) return false;
      throw error;
    });
  if (!exists && !dryRun) queue(deck);
  const state = exists ? 'ready' : dryRun ? 'missing' : 'queued';
  console.log(`${state}\t${baseUrl}/${customer ? `${customer}/` : ''}${slug}/${slug}.pdf`);
}
