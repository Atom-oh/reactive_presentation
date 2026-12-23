import type { DynamoDBStreamEvent, EventBridgeEvent } from 'aws-lambda';
import type { Task } from '@aws-sdk/client-ecs';
import { DeleteCommand, ScanCommand, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import { dynamo } from '../aws-clients.js';
import { requiredEnv } from '../env.js';
import { deleteJob, jobsOfDeck, seconds } from './jobs.js';
import { dispatch } from './run.js';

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

type Event = Partial<DynamoDBStreamEvent> | EventBridgeEvent<'ECS Task State Change', Pick<Task, 'taskArn' | 'lastStatus' | 'startedAt'>>;

/**
 * Called when a converter task has stopped, every five minutes, and by the Decks table's stream when a deck is
 * deleted: then the original PPTX and everything made from it go too. `dispatch` starts the next run, and stops a
 * task whose job is gone.
 */
export async function handler(event: Event): Promise<void> {
  if ('detail-type' in event && event['detail-type'] === 'ECS Task State Change') {
    await dispatch(event.detail);
    return;
  }
  try {
    if ('Records' in event && event.Records) await removeDecks(event.Records);
    else await sweep();
  } finally {
    await dispatch(); // whatever else fails: this is what frees a place when an event was lost
  }
}

async function removeDecks(records: DynamoDBStreamEvent['Records']): Promise<void> {
  for (const { dynamodb } of records) {
    const slug = dynamodb?.NewImage?.slug?.S;
    if (!slug || !dynamodb?.NewImage?.deleted?.BOOL) continue;
    const jobs = await jobsOfDeck(slug);
    for (const job of jobs) await deleteJob(job);
    if (jobs.length) console.log(JSON.stringify({ deleted: jobs.length, slug }));
  }
}
