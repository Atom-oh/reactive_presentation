import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, IgnoreMode } from 'aws-cdk-lib';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * Renders each published version to `decks/<slug>/<vid>/<slug>.pdf` (platform/pdf). No URL and no VPC: only the
 * API and the backfill script invoke it, asynchronously.
 *
 * It runs the decks' own scripts in Chromium, so its role reaches nothing but what a PDF needs.
 */
export function addDeckPdf(scope: Construct, bucket: IBucket, api: lambda.Function, baseUrl: string): void {
  const renderer = new lambda.DockerImageFunction(scope, 'DeckPdf', {
    description: 'Remarp: published deck to PDF',
    code: lambda.DockerImageCode.fromImageAsset(fileURLToPath(new URL('../pdf', import.meta.url)), {
      platform: Platform.LINUX_ARM64,
      ignoreMode: IgnoreMode.DOCKER,
    }),
    architecture: lambda.Architecture.ARM_64,
    memorySize: 3008,
    timeout: Duration.minutes(15),
    // A bulk import waits in the event queue instead of taking the account's shared concurrency.
    reservedConcurrentExecutions: 3,
    retryAttempts: 1,
    environment: { BUCKET: bucket.bucketName, BASE_URL: baseUrl },
  });
  const allow = (actions: string[], resources: string[], conditions?: Record<string, unknown>) =>
    renderer.addToRolePolicy(new iam.PolicyStatement({ actions, resources, conditions }));
  allow(['s3:GetObject'], [bucket.arnForObjects('decks/*')]);
  allow(['s3:PutObject'], [bucket.arnForObjects('decks/*.pdf')]);
  // Without it S3 answers 403 for a missing object, which would look like a broken permission.
  allow(['s3:ListBucket'], [bucket.bucketArn], { StringLike: { 's3:prefix': 'decks/*' } });

  renderer.grantInvoke(api);
  api.addEnvironment('PDF_FUNCTION', renderer.functionName);
  new CfnOutput(scope, 'PdfFunctionName', { value: renderer.functionName });
}
