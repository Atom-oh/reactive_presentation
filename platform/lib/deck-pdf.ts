import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, IgnoreMode } from 'aws-cdk-lib';
import type { Table } from 'aws-cdk-lib/aws-dynamodb';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Renders each published version to `decks/<slug>/<vid>/<slug>.pdf` (platform/pdf). The Decks table's stream
 * reports every new live version, so the API does not take part. Neither function has a URL or a VPC.
 *
 * The renderer runs the decks' own scripts in Chromium. Its role can only write logs; for each deck the starter
 * hands it credentials for that version's folder, and tenant isolation gives every deck its own environment.
 */
export function addDeckPdf(scope: Construct, bucket: IBucket, decks: Table, baseUrl: string): void {
  const renderer = new lambda.DockerImageFunction(scope, 'DeckPdf', {
    description: 'Remarp: renders a published deck to PDF',
    code: lambda.DockerImageCode.fromImageAsset(file('../pdf'), {
      platform: Platform.LINUX_ARM64,
      ignoreMode: IgnoreMode.DOCKER,
    }),
    architecture: lambda.Architecture.ARM_64,
    memorySize: 3008,
    timeout: Duration.minutes(10), // the slowest deck takes under 3
    // Bounds the cost of repeated publishes. More decks wait in the event queue; their credentials last an hour.
    reservedConcurrentExecutions: 5,
    tenancyConfig: lambda.TenancyConfig.PER_TENANT,
    retryAttempts: 1,
    environment: { BUCKET: bucket.bucketName, BASE_URL: baseUrl },
  });

  const starter = new NodejsFunction(scope, 'DeckPdfStart', {
    description: 'Remarp: starts the PDF of a newly published deck version',
    entry: file('../pdf/start.mjs'),
    projectRoot: file('..'),
    depsLockFilePath: file('../package-lock.json'),
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    timeout: Duration.seconds(30),
    bundling: { logLevel: LogLevel.WARNING },
    environment: { BUCKET: bucket.bucketName, RENDERER: renderer.functionName },
  });
  // The starter narrows it to one version with a session policy.
  const access = new iam.Role(scope, 'DeckPdfAccess', { assumedBy: starter.grantPrincipal });
  access.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [bucket.arnForObjects('decks/*')] }));
  access.addToPolicy(new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [bucket.arnForObjects('decks/*.pdf')] }));
  access.grantAssumeRole(starter.grantPrincipal);
  starter.addEnvironment('ACCESS_ROLE', access.roleArn);
  renderer.grantInvoke(starter);
  starter.addEventSource(new DynamoEventSource(decks, {
    startingPosition: lambda.StartingPosition.LATEST,
    batchSize: 1,
    retryAttempts: 3,
  }));

  new CfnOutput(scope, 'PdfFunctionName', { value: starter.functionName });
}
