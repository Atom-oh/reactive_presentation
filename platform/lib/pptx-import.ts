import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ContextProvider, Duration, IgnoreMode, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { LogLevel, NodejsFunction, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { ContextProvider as Lookup } from 'aws-cdk-lib/cloud-assembly-schema';
import type { Construct } from 'constructs';
import { RELAY_VPC_NAME } from './relay-service.js';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const SUBNET_NAMES = ['FsiDemoNetworkStack/FsiDemoVpc/IsolatedSubnet1', 'FsiDemoNetworkStack/FsiDemoVpc/IsolatedSubnet2'];

/** The committed switch `pptxImport` in cdk.json: while it is not "true" this file adds nothing to the stack. */
export function pptxImportEnabled(value: string | undefined): boolean {
  if (value !== undefined && value !== 'true' && value !== 'false') throw new Error('CDK context "pptxImport" must be true or false');
  return value === 'true';
}

/** The dashboard's front page with a way to the upload page. */
export function dashboardWithPptx(): string {
  const before = '<button class="primary" id="create">';
  const parts = readFileSync(file('./dashboard/index.html'), 'utf8').split(before);
  if (parts.length !== 2) throw new Error('dashboard/index.html: no place for the PPTX link');
  return parts.join('<a class="button" href="pptx.html">PPTX 올리기</a>\n          ' + before);
}

/** The page's files, for the deployment that holds the dashboard. A later source replaces a file of an earlier one. */
export const pptxPage = (enabled: boolean): s3deploy.ISource[] => (enabled
  ? [s3deploy.Source.asset(file('./dashboard-pptx')), s3deploy.Source.data('index.html', dashboardWithPptx())] : []);

/**
 * The security groups in front of the endpoints Fargate pulls the image and writes the log through. Groups that
 * all of them share open the fewest other endpoints; without one, each endpoint's own groups are opened.
 */
function endpointGroups(scope: Construct, vpcId: string): string[] {
  const found = ['ecr.api', 'ecr.dkr', 'logs'].map(name => {
    const [endpoint] = ContextProvider.getValue(scope, {
      provider: Lookup.CC_API_PROVIDER,
      props: {
        typeName: 'AWS::EC2::VPCEndpoint', propertyMatch: { VpcId: vpcId, ServiceName: `com.amazonaws.${Stack.of(scope).region}.${name}` },
        propertiesToReturn: ['SecurityGroupIds'], expectedMatchCount: 'exactly-one',
      },
      dummyValue: [{ SecurityGroupIds: ['sg-1234567890'] }],
    }).value as { SecurityGroupIds: string[] }[];
    return endpoint.SecurityGroupIds;
  });
  const shared = found[0].filter(group => found.every(groups => groups.includes(group))).sort();
  return shared.length ? shared : [...new Set(found.flat())].sort();
}

type Options = {
  bucket: s3.IBucket;
  decks: dynamodb.Table;
  versions: dynamodb.Table;
  drafts: dynamodb.Table;
  kvs: cloudfront.IKeyValueStore;
  /** What the existing API gets to check a caller: pool, clients, publisher group, deny list, base URL. */
  environment: Record<string, string>;
  webOrigin: string;
  requestPolicy: cloudfront.IOriginRequestPolicy;
};

/**
 * PPTX upload, conversion and comparison on the dashboard (platform/pptx, api/src/pptx). It costs nothing while idle.
 *
 * The converter reads untrusted documents, each job in a Fargate task of its own (api/src/pptx/run.ts). It runs in the
 * demo VPC's isolated subnets, which have no route to the internet; its security group opens nothing but S3 and the
 * endpoints Fargate needs to start it; and its role can only fetch the one job meant for it, which brings credentials
 * for that job's folder. Its files live in a private bucket that CloudFront does not know, and its API is a separate
 * function, so the existing API keeps its permissions.
 *
 * Returns the behaviors for the platform distribution. They must come before `/api/*`: the first match wins.
 */
export function addPptxImport(scope: Construct, o: Options): Record<string, cloudfront.BehaviorOptions> {
  const stack = Stack.of(scope);
  const files = new s3.Bucket(scope, 'PptxFiles', {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
    versioned: false, // a deleted original is gone
    removalPolicy: RemovalPolicy.RETAIN,
    // The cleanup deletes a job after three days, and a task its request at once. This catches what they missed.
    lifecycleRules: [
      { prefix: 'jobs/', expiration: Duration.days(3), abortIncompleteMultipartUploadAfter: Duration.days(1) },
      { prefix: 'tasks/', expiration: Duration.days(1) },
    ],
  });
  const jobs = new dynamodb.Table(scope, 'PptxJobs', {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    partitionKey: { name: 'ownerSub', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'jobId', type: dynamodb.AttributeType.STRING },
    removalPolicy: RemovalPolicy.DESTROY, // three days of work in progress, never the only copy of a deck
  });
  jobs.addGlobalSecondaryIndex({
    indexName: 'publishedSlug',
    partitionKey: { name: 'publishedSlug', type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.KEYS_ONLY,
  });

  // By Name tag, like the relay: CDK's default grouping would also pick other workloads' untagged subnets, which have
  // no route to S3 either. The CLI's first pass gets a placeholder VPC and cannot deploy it.
  const vpc = ec2.Vpc.fromLookup(scope, 'PptxVpc', { vpcName: RELAY_VPC_NAME, subnetGroupNameTag: 'Name' });
  const subnets = vpc.vpcId === 'vpc-12345' ? vpc.isolatedSubnets
    : SUBNET_NAMES.flatMap(name => vpc.selectSubnets({ subnetGroupName: name.replaceAll('/', '--') }).subnets);
  const isolated = new Set(vpc.isolatedSubnets.map(s => s.subnetId));
  if (subnets.some(s => !isolated.has(s.subnetId))) throw new Error(`${RELAY_VPC_NAME}: ${SUBNET_NAMES.join(', ')} must have no route to the internet`);
  const securityGroup = new ec2.SecurityGroup(scope, 'PptxConverterSecurity', {
    vpc, allowAllOutbound: false, description: 'Remarp PPTX converter: no ingress, egress to S3, ECR and Logs only',
  });
  const s3Prefixes = ec2.PrefixList.fromLookup(scope, 'S3Prefixes', { prefixListName: `com.amazonaws.${stack.region}.s3` });
  securityGroup.addEgressRule(ec2.Peer.prefixList(s3Prefixes.prefixListId), ec2.Port.tcp(443), 'S3 through its gateway endpoint');
  for (const group of endpointGroups(scope, vpc.vpcId)) {
    securityGroup.addEgressRule(ec2.Peer.securityGroupId(group), ec2.Port.tcp(443), 'ECR and Logs through their VPC endpoints');
  }

  const task = new ecs.FargateTaskDefinition(scope, 'PptxConverter', {
    cpu: 2048,
    memoryLimitMiB: 8192, // LibreOffice may use 4 GB (worker/handler.py); a 180-slide deck took 3.1
    runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    volumes: [{ name: 'tmp' }],
  });
  const taskRole = task.taskRole.node.defaultChild as iam.CfnRole;
  const container = task.addContainer('Converter', {
    image: ecs.ContainerImage.fromAsset(file('../pptx'), { platform: Platform.LINUX_ARM64, ignoreMode: IgnoreMode.DOCKER }),
    user: '10001:10001', // as in the Dockerfile, and no capability to become anyone else
    readonlyRootFilesystem: true,
    linuxParameters: new ecs.LinuxParameters(scope, 'PptxLinux'),
    logging: ecs.LogDrivers.awsLogs({
      streamPrefix: 'pptx',
      logGroup: new logs.LogGroup(scope, 'PptxLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    }),
    environment: { PPTX_BUCKET: files.bucketName, PPTX_TASK_ROLE_ID: taskRole.attrRoleId },
  });
  container.linuxParameters!.dropCapabilities(ecs.Capability.ALL);
  container.addMountPoints({ sourceVolume: 'tmp', containerPath: '/tmp', readOnly: false });
  // ECS names a task's role session after the task, so `aws:userid` makes this one folder per task (worker/task.py).
  task.addToTaskRolePolicy(new iam.PolicyStatement({
    actions: ['s3:GetObject', 's3:DeleteObject'], resources: [files.arnForObjects('tasks/${aws:userid}/request.json')],
  }));
  const cluster = new ecs.Cluster(scope, 'PptxCluster', { vpc });

  const node: Partial<NodejsFunctionProps> = {
    projectRoot: file('..'),
    depsLockFilePath: file('../package-lock.json'),
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    bundling: { bundleAwsSDK: true, logLevel: LogLevel.WARNING },
  };
  const own = {
    TABLE_PPTX: jobs.tableName, PPTX_BUCKET: files.bucketName,
    PPTX_CLUSTER: cluster.clusterArn, PPTX_TASK: task.taskDefinitionArn, PPTX_TASK_ROLE_ID: taskRole.attrRoleId,
    PPTX_SUBNETS: subnets.map(s => s.subnetId).join(','), PPTX_SECURITY_GROUP: securityGroup.securityGroupId,
  };
  const api = new NodejsFunction(scope, 'PptxApi', {
    ...node,
    description: 'Remarp: API for PPTX uploads',
    entry: file('../api/src/pptx/handler.ts'),
    memorySize: 1024,
    timeout: Duration.seconds(55),
    environment: {
      ...o.environment, ...own,
      TABLE_DRAFTS: o.drafts.tableName, // public folders
      TABLE_DECKS: o.decks.tableName,
      TABLE_VERSIONS: o.versions.tableName,
      BUCKET: o.bucket.bucketName,
      KVS_ARN: o.kvs.keyValueStoreArn,
    },
  });
  // What publishing a deck needs (decks.ts createDeck, versions.ts commitVersion).
  o.bucket.grantRead(api);
  o.bucket.grantPut(api);
  o.decks.grantReadWriteData(api);
  o.versions.grantReadWriteData(api);
  o.drafts.grantReadData(api);
  api.addToRolePolicy(new iam.PolicyStatement({
    actions: ['DescribeKeyValueStore', 'GetKey', 'ListKeys', 'PutKey', 'DeleteKey'].map(name => `cloudfront-keyvaluestore:${name}`),
    resources: [o.kvs.keyValueStoreArn],
  }));
  const cleanup = new NodejsFunction(scope, 'PptxCleanup', {
    ...node,
    description: 'Remarp: starts waiting PPTX conversions, deletes expired jobs and those of deleted decks',
    entry: file('../api/src/pptx/cleanup.ts'),
    memorySize: 512,
    timeout: Duration.minutes(5),
    environment: own,
  });
  // Both start and stop the converter: this task in this cluster, with its own two roles.
  const access = new iam.Role(scope, 'PptxAccess', {
    // They narrow it to one job with a session policy (api/src/pptx/run.ts).
    assumedBy: new iam.CompositePrincipal(...[api, cleanup].map(fn => new iam.ArnPrincipal(fn.role!.roleArn))),
  });
  access.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject', 's3:PutObject'], resources: [files.arnForObjects('jobs/*')] }));
  for (const fn of [api, cleanup]) {
    fn.addEnvironment('PPTX_ACCESS_ROLE', access.roleArn);
    const inCluster = { ArnEquals: { 'ecs:cluster': cluster.clusterArn } };
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ecs:RunTask'], resources: [task.taskDefinitionArn], conditions: inCluster }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ecs:DescribeTasks', 'ecs:StopTask'], conditions: inCluster,
      resources: [stack.formatArn({ service: 'ecs', resource: 'task', resourceName: `${cluster.clusterName}/*` })],
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'], resources: [task.taskRole.roleArn, task.obtainExecutionRole().roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [access.roleArn] }));
    jobs.grantReadWriteData(fn);
    files.grantRead(fn);
    files.grantPut(fn);
    files.grantDelete(fn);
  }

  new events.Rule(scope, 'PptxCleanupTimer', {
    schedule: events.Schedule.rate(Duration.minutes(5)), targets: [new targets.LambdaFunction(cleanup)],
  });
  new events.Rule(scope, 'PptxTaskStopped', {
    eventPattern: {
      source: ['aws.ecs'], detailType: ['ECS Task State Change'], detail: { clusterArn: [cluster.clusterArn], lastStatus: ['STOPPED'] },
    },
    targets: [new targets.LambdaFunction(cleanup)],
  });
  cleanup.addEventSource(new DynamoEventSource(o.decks, {
    startingPosition: lambda.StartingPosition.LATEST,
    retryAttempts: 3,
    filters: [lambda.FilterCriteria.filter({ dynamodb: { NewImage: { deleted: { BOOL: [true] } } } })],
  }));

  return {
    '/api/v1/pptx/*': {
      origin: origins.FunctionUrlOrigin.withOriginAccessControl(
        api.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM }), { readTimeout: Duration.seconds(60) }),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: o.requestPolicy,
      responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(scope, 'PptxApiCors', {
        corsBehavior: {
          accessControlAllowCredentials: false,
          accessControlAllowOrigins: [o.webOrigin],
          accessControlAllowMethods: ['ALL'],
          accessControlAllowHeaders: ['Content-Type', 'X-Remarp-Token', 'X-Amz-Content-Sha256'],
          originOverride: true,
        },
      }),
    },
  };
}
