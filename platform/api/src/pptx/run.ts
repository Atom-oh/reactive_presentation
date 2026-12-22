import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from '../aws-clients.js';
import { requiredEnv } from '../env.js';
import { HttpError } from '../http-error.js';
import { folder, jobBucket, seconds } from './jobs.js';

let lambda: LambdaClient | undefined;
let sts: STSClient | undefined;

/**
 * Starts the conversion function for one job. It reads untrusted documents, so it has no access of its own: it gets
 * credentials that expire within the hour and open this job's folder only, in an execution environment that no
 * other job shares. The same pattern as pdf/start.mjs.
 */
export async function runConverter(jobId: string, statusKey: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await invoke(jobId, payload);
  } catch (error) {
    // Otherwise the job would look like it is waiting for half an hour.
    console.error('converter did not start', { error: error instanceof Error ? error.name : 'unknown' });
    await s3().send(new PutObjectCommand({
      Bucket: jobBucket(), Key: statusKey, Body: JSON.stringify({ state: 'failed', code: 'not_started', at: seconds() }),
    }));
    throw new HttpError(503, 'not_started');
  }
}

async function invoke(jobId: string, payload: Record<string, unknown>): Promise<void> {
  lambda ??= new LambdaClient({});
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
  await lambda.send(new InvokeCommand({
    FunctionName: requiredEnv('PPTX_CONVERTER'),
    InvocationType: 'Event',
    TenantId: jobId,
    Payload: JSON.stringify({
      ...payload, bucket: jobBucket(), prefix: folder(jobId).slice(0, -1),
      credentials: {
        accessKeyId: Credentials.AccessKeyId, secretAccessKey: Credentials.SecretAccessKey, sessionToken: Credentials.SessionToken,
      },
    }),
  }));
}
