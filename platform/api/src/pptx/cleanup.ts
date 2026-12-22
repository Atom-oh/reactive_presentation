import type { DynamoDBStreamEvent } from 'aws-lambda';
import { DeleteCommand, ScanCommand, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import { dynamo } from '../aws-clients.js';
import { requiredEnv } from '../env.js';
import { deleteJob, jobsOfDeck, seconds } from './jobs.js';

/** Jobs past their three days, and counters of past days. */
async function sweep(): Promise<void> {
  const TableName = requiredEnv('TABLE_PPTX');
  let cursor: ScanCommandOutput['LastEvaluatedKey'];
  let jobs = 0;
  do {
    const page = await dynamo().send(new ScanCommand({
      TableName, ExclusiveStartKey: cursor, ProjectionExpression: 'ownerSub, jobId',
      FilterExpression: 'expiresAt <= :now', ExpressionAttributeValues: { ':now': seconds() },
    }));
    for (const { ownerSub, jobId } of page.Items ?? []) {
      if (String(ownerSub).startsWith('#usage/')) {
        await dynamo().send(new DeleteCommand({ TableName, Key: { ownerSub, jobId } }));
      } else {
        await deleteJob({ ownerSub, jobId });
        jobs++;
      }
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  if (jobs) console.log(JSON.stringify({ expired: jobs }));
}

/**
 * Called every hour, and by the Decks table's stream when a deck is deleted: then the original PPTX and everything
 * made from it go too.
 */
export async function handler(event: Partial<DynamoDBStreamEvent>): Promise<void> {
  if (!event.Records) return sweep();
  for (const { dynamodb } of event.Records) {
    const slug = dynamodb?.NewImage?.slug?.S;
    if (!slug || !dynamodb?.NewImage?.deleted?.BOOL) continue;
    const jobs = await jobsOfDeck(slug);
    for (const job of jobs) await deleteJob(job);
    if (jobs.length) console.log(JSON.stringify({ deleted: jobs.length, slug }));
  }
}
