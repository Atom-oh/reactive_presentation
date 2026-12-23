import { DescribeTasksCommand, ECSClient, RunTaskCommand, StopTaskCommand, type RunTaskCommandOutput, type Task } from '@aws-sdk/client-ecs';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { dynamo, httpStatus, s3 } from '../aws-clients.js';
import { requiredEnv } from '../env.js';
import { HttpError } from '../http-error.js';
import { deleteFiles, folder, isCondition, jobBucket, readStatus, seconds, table, type Job } from './jobs.js';

/**
 * Starts the converter: one Fargate task for each conversion or build, three at once at most.
 *
 * Every run waits in the jobs table until it gets one of three places there, and keeps its place until ECS says that
 * its task has stopped. Conditional writes give out the places, so requests that race cannot start a fourth task or
 * the same run twice. `dispatch` moves everything on. It runs after every start (routes.ts), when a task stops, and
 * every five minutes (cleanup.ts), and whatever one call leaves undone, the next one does.
 *
 * The task reads untrusted documents, so nothing about the job is in RunTask, where DescribeTasks and CloudTrail
 * would show it. It fetches its job from a key that only this one task may read (lib/pptx-import.ts), and gets
 * credentials there that expire within the hour and open this job's folder only.
 */
const PLACES = ['0', '1', '2'];
const RUNNING = '#running';
const WAITING = '#waiting';
export const QUEUE_SECONDS = 30 * 60;
/** From here a task that does not run yet is given up. Longer than any request that could still be starting it. */
export const START_SECONDS = 6 * 60;
/** The task ends itself by then (worker/task.py); one that did not is stopped a minute later. */
export const RUN_SECONDS = 20 * 60;

type Run = {
  runId: string;
  owner: string;
  job: string;
  /** When its conversion was started. A build has a status file of its own. */
  startedAt?: number;
  statusKey: string;
  payload: Record<string, unknown>;
  at: number;
};
/** Rows of the jobs table, in partitions no user has. */
type Queued = Run & { ownerSub: string; jobId: string };
type Place = Run & { jobId: string; task?: string };
type Stopped = Pick<Task, 'taskArn' | 'lastStatus' | 'startedAt'>;

let ecs: ECSClient | undefined;
let sts: STSClient | undefined;
const ecsClient = () => (ecs ??= new ECSClient({}));

export async function runConverter(job: Job, run: Pick<Run, 'runId' | 'startedAt' | 'statusKey' | 'payload'>): Promise<void> {
  const item: Run = { ...run, owner: job.ownerSub, job: job.jobId, at: seconds() };
  const Key = { ownerSub: WAITING, jobId: `${String(Date.now()).padStart(15, '0')}/${run.runId}` };
  try {
    await dynamo().send(new PutCommand({ TableName: table(), Item: { ...Key, ...item } }));
  } catch (error) {
    report('converter not queued', error);
    // The row may be there all the same. If it stays, it runs only until the user tries again (isCurrent).
    try {
      await dynamo().send(new DeleteCommand({ TableName: table(), Key }));
    } catch (left) {
      report('queue row left', left);
    }
    await fail(item, 'not_started'); // otherwise the job would look like it is waiting for half an hour
    throw new HttpError(503, 'not_started');
  }
  let failed: string[];
  try {
    failed = await dispatch();
  } catch (error) {
    report('dispatch', error); // the run is queued, and the next call goes on with it
    return;
  }
  if (failed.includes(run.runId)) throw new HttpError(503, 'not_started');
}

const report = (what: string, error: unknown) => console.error(what, { error: error instanceof Error ? error.name : 'unknown' });

/** Gives free places to waiting runs. Returns the runs that could not be started. */
export async function dispatch(stopped?: Stopped): Promise<string[]> {
  await settle(stopped);
  const failed: string[] = [];
  // Every round starts or drops a run, or lost a place to another request that did.
  for (let round = 0; round < 20; round++) {
    const [taken, [next]] = await Promise.all([rows<Place>(RUNNING), rows<Queued>(WAITING, 1)]);
    const place = PLACES.find(number => !taken.some(row => row.jobId === number));
    if (!next || !place) break;
    const outcome = await begin(place, next);
    if (outcome === 'late' || outcome === 'broken') failed.push(next.runId);
    // No capacity, or a service that is down, would fail everyone who waits: they keep their turn for the next call.
    if (outcome === 'broken' || outcome === 'unclear') break;
  }
  return failed;
}

async function rows<T>(partition: string, limit?: number): Promise<T[]> {
  const { Items } = await dynamo().send(new QueryCommand({
    TableName: table(), ConsistentRead: true, Limit: limit,
    KeyConditionExpression: 'ownerSub = :owner', ExpressionAttributeValues: { ':owner': partition },
  }));
  return (Items ?? []) as T[];
}

async function jobOf(run: Run): Promise<Job | undefined> {
  const { Item } = await dynamo().send(new GetCommand({ TableName: table(), Key: { ownerSub: run.owner, jobId: run.job }, ConsistentRead: true }));
  return Item as Job | undefined;
}

/** Whether this is still the run its job waits for: the job is not deleted, and nobody has started it again. */
async function isCurrent(run: Run): Promise<boolean> {
  const job = await jobOf(run);
  return job?.run === run.runId || job?.build?.id === run.runId;
}

/**
 * `late`: it waited too long. `broken`: it could not be started. Both runs have failed. `unclear`: ECS may have started
 * a task without saying which. That one ends by itself, and the run keeps its place until then (START_SECONDS).
 */
async function begin(place: string, queued: Queued): Promise<'done' | 'late' | 'broken' | 'unclear'> {
  const { ownerSub: _, jobId, ...run } = queued;
  const waiting = { TableName: table(), Key: { ownerSub: WAITING, jobId } };
  const late = seconds() - run.at > QUEUE_SECONDS;
  if (late || !(await isCurrent(run))) {
    if (late) await fail(run, 'not_started');
    await dynamo().send(new DeleteCommand(waiting));
    return late ? 'late' : 'done';
  }
  const taken: Run = { ...run, at: seconds() };
  try {
    await dynamo().send(new TransactWriteCommand({ TransactItems: [
      { Delete: { ...waiting, ConditionExpression: 'attribute_exists(jobId)' } },
      { Put: { TableName: table(), Item: { ownerSub: RUNNING, jobId: place, ...taken }, ConditionExpression: 'attribute_not_exists(jobId)' } },
    ] }));
  } catch (error) {
    if (error instanceof Error && error.name === 'TransactionCanceledException') return 'done'; // another request was faster
    throw error;
  }
  let task: string | undefined;
  try {
    await write(run.statusKey, { state: 'running', step: 'start', at: seconds(), run: run.runId });
    const credentials = await jobCredentials(run.job);
    task = await startTask(run.runId);
    await dynamo().send(new UpdateCommand({
      TableName: table(), Key: { ownerSub: RUNNING, jobId: place },
      UpdateExpression: 'SET task = :task', ConditionExpression: 'runId = :run', ExpressionAttributeValues: { ':task': task, ':run': run.runId },
    }));
    if (!(await isCurrent(run))) throw new Error('job deleted or started again');
    await write(requestKey(task), {
      ...run.payload, bucket: jobBucket(), prefix: folder(run.job).slice(0, -1), credentials, deadline: taken.at + RUN_SECONDS,
    });
    return 'done';
  } catch (error) {
    report('converter did not start', error);
    if (task) {
      // It keeps its place until it has stopped. Without its request it would also end by itself.
      await stop(task);
      await fail(taken, 'not_started');
    } else if (error instanceof UnclearStart) {
      return 'unclear';
    } else {
      await release({ ...taken, jobId: place }, 'not_started');
    }
    return 'broken';
  }
}

class UnclearStart extends Error {
  constructor(cause: unknown) {
    super('no answer from ECS', { cause });
    this.name = cause instanceof Error ? cause.name : 'UnclearStart';
  }
}

async function startTask(runId: string): Promise<string> {
  let answer: RunTaskCommandOutput;
  try {
    answer = await ecsClient().send(new RunTaskCommand({
      cluster: requiredEnv('PPTX_CLUSTER'),
      taskDefinition: requiredEnv('PPTX_TASK'),
      launchType: 'FARGATE',
      count: 1,
      clientToken: runId, // a request the SDK repeats starts nothing twice
      enableExecuteCommand: false,
      networkConfiguration: { awsvpcConfiguration: {
        subnets: requiredEnv('PPTX_SUBNETS').split(','), securityGroups: [requiredEnv('PPTX_SECURITY_GROUP')], assignPublicIp: 'DISABLED',
      } },
    }));
  } catch (error) {
    const status = error instanceof Error && httpStatus(error);
    if (typeof status === 'number' && status >= 400 && status < 500) throw error; // refused: nothing runs
    throw new UnclearStart(error);
  }
  const { tasks, failures } = answer;
  const task = tasks?.[0]?.taskArn;
  if (!task) throw Object.assign(new Error('no task'), { name: failures?.[0]?.reason ?? 'NoTask' });
  return task;
}

async function stop(task: string): Promise<void> {
  try {
    await ecsClient().send(new StopTaskCommand({ cluster: requiredEnv('PPTX_CLUSTER'), task }));
  } catch (error) {
    report('task not stopped', error);
  }
}

/** Frees the places of tasks that have ended, and stops those that have to. `stopped` is what ECS just reported. */
async function settle(stopped?: Stopped): Promise<void> {
  const places = await rows<Place>(RUNNING);
  const tasks = places.flatMap(({ task }) => (task ? [task] : []));
  if (!places.length) return;
  const found = new Map<string | undefined, Stopped>();
  if (tasks.length) {
    const answer = await ecsClient().send(new DescribeTasksCommand({ cluster: requiredEnv('PPTX_CLUSTER'), tasks }));
    for (const task of answer.tasks ?? []) found.set(task.taskArn, task);
  }
  if (stopped) found.set(stopped.taskArn, stopped);
  for (const place of places) {
    const age = seconds() - place.at;
    const task = place.task ? found.get(place.task) : undefined;
    try {
      if (task ? task.lastStatus === 'STOPPED' : age > START_SECONDS) {
        await release(place, task?.startedAt ? 'stopped' : 'not_started');
      } else if (task?.taskArn && (age > RUN_SECONDS + 60 || (!task.startedAt && age > START_SECONDS) || !(await isCurrent(place)))) {
        await stop(task.taskArn); // its place is free once it has stopped
      }
    } catch (error) {
      report('place not settled', error); // the next call tries again; the other places and the queue go on
    }
  }
}

/** Ends a run: what it left unsaid or behind goes first, so a call that breaks off is repeated by the next one. */
async function release(place: Place, code: string): Promise<void> {
  if (place.task) await s3().send(new DeleteObjectCommand({ Bucket: jobBucket(), Key: requestKey(place.task) }));
  await fail(place, code);
  if (!(await jobOf(place))) await deleteFiles(place.job); // deleted while its task still wrote files
  try {
    await dynamo().send(new DeleteCommand({
      TableName: table(), Key: { ownerSub: RUNNING, jobId: place.jobId },
      ConditionExpression: 'runId = :run', ExpressionAttributeValues: { ':run': place.runId },
    }));
  } catch (error) {
    if (!isCondition(error)) throw error; // another call released it
  }
}

/** Says that a run ended without a result, unless it has one, or its job is gone or already in a later try. */
async function fail(run: Run, code: string): Promise<void> {
  const [status, current] = await Promise.all([readStatus(run.statusKey, run.startedAt ?? 0, run.runId), isCurrent(run)]);
  if (!current || status?.state === 'ready' || status?.state === 'failed') return;
  await write(run.statusKey, { state: 'failed', code, at: seconds(), run: run.runId });
}

const write = (Key: string, value: unknown) => s3().send(new PutObjectCommand({ Bucket: jobBucket(), Key, Body: JSON.stringify(value) }));

/** IAM lets a task read `tasks/<its own role session>/` only, and ECS names that session after the task. */
const requestKey = (task: string) => `tasks/${requiredEnv('PPTX_TASK_ROLE_ID')}:${task.slice(task.lastIndexOf('/') + 1)}/request.json`;

async function jobCredentials(jobId: string) {
  sts ??= new STSClient({});
  const files = `arn:aws:s3:::${jobBucket()}/${folder(jobId)}`;
  const { Credentials } = await sts.send(new AssumeRoleCommand({
    RoleArn: requiredEnv('PPTX_ACCESS_ROLE'),
    RoleSessionName: jobId,
    DurationSeconds: 3600,
    Policy: JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 's3:GetObject', Resource: [`${files}in/*`, `${files}work/*`] },
        { Effect: 'Allow', Action: 's3:PutObject', Resource: [`${files}status.json`, `${files}work/*`, `${files}build/*`] },
      ],
    }),
  }));
  if (!Credentials) throw new Error('no job credentials');
  return { accessKeyId: Credentials.AccessKeyId, secretAccessKey: Credentials.SecretAccessKey, sessionToken: Credentials.SessionToken };
}
