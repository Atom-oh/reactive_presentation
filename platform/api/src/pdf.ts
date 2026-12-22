import { InvokeCommand } from '@aws-sdk/client-lambda';
import { lambda } from './aws-clients.js';
import type { DeckItem } from './store.js';

/** Queues the PDF of a deck's live version (platform/pdf). Repeating it is safe: an existing PDF is kept. */
export async function requestPdf(functionName: string, deck: DeckItem): Promise<void> {
  const { slug, headVid: vid, customer, entry, title } = deck;
  await lambda().send(new InvokeCommand({
    FunctionName: functionName,
    InvocationType: 'Event',
    Payload: JSON.stringify({ slug, vid, customer, entry, title }),
  }));
}
