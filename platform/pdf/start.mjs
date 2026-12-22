import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';

const lambda = new LambdaClient({});
const sts = new STSClient({});
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const VERSION = /^v\d+-[0-9a-f]+$/;

/** The deck in a record of the Decks table's stream, or null when its live version did not change. */
function publishedDeck({ dynamodb: { NewImage: deck, OldImage: before } }) {
  if (!deck?.headVid || deck.headVid.S === before?.headVid?.S) return null;
  return { slug: deck.slug.S, headVid: deck.headVid.S, customer: deck.customer?.S, entry: deck.entry?.S, title: deck.title?.S };
}

/**
 * Starts the PDF of one deck version. The renderer runs the deck's own scripts, so it has no access of its own:
 * it gets credentials that expire within the hour and open this version's folder only, in an execution
 * environment that no other deck shares.
 */
async function start({ slug, headVid: vid, customer, entry, title }) {
  if (!NAME.test(slug) || !VERSION.test(vid) || (customer !== undefined && !NAME.test(customer))) {
    throw new Error('invalid deck');
  }
  const folder = `arn:aws:s3:::${process.env.BUCKET}/decks/${slug}/${vid}`;
  const { Credentials } = await sts.send(new AssumeRoleCommand({
    RoleArn: process.env.ACCESS_ROLE,
    RoleSessionName: slug,
    DurationSeconds: 3600,
    Policy: JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 's3:GetObject', Resource: `${folder}/*` },
        { Effect: 'Allow', Action: 's3:PutObject', Resource: `${folder}/${slug}.pdf` },
      ],
    }),
  }));
  await lambda.send(new InvokeCommand({
    FunctionName: process.env.RENDERER,
    InvocationType: 'Event',
    TenantId: slug,
    Payload: JSON.stringify({
      slug, vid, customer, entry, title,
      credentials: {
        accessKeyId: Credentials.AccessKeyId,
        secretAccessKey: Credentials.SecretAccessKey,
        sessionToken: Credentials.SessionToken,
      },
    }),
  }));
  console.log(JSON.stringify({ started: `${slug}/${vid}` }));
}

/** Called by the Decks table's stream, and with a deck item by scripts/backfill-pdfs.ts. */
export async function handler(event) {
  const decks = event.Records ? event.Records.map(publishedDeck).filter(Boolean) : [event];
  for (const deck of decks) await start(deck);
}
