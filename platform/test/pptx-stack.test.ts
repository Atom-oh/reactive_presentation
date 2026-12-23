import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlatformStack } from '../lib/platform-stack.js';
import { dashboardWithPptx, pptxPage } from '../lib/pptx-import.js';

const ACCOUNT = '111111111111';
const REGION = 'ap-northeast-2';
const NAME = 'FsiDemoNetworkStack/FsiDemoVpc/';
const subnet = (name: string, type: string, id: string) => ({
  name: name.replaceAll('/', '--'), type,
  subnets: [{ subnetId: id, cidr: '10.0.0.0/24', availabilityZone: `${REGION}a`, routeTableId: `rtb-${id}` }],
});
const VPC = `vpc-provider:account=${ACCOUNT}:filter.tag:Name=fsi-demo-vpc:region=${REGION}:returnAsymmetricSubnets=true:subnetGroupNameTag=Name`;
const vpc = (secondIsolated = 'Isolated') => ({
  vpcId: 'vpc-0123456789abcdef0', vpcCidrBlock: '10.0.0.0/16', ownerAccountId: ACCOUNT, availabilityZones: [],
  subnetGroups: [
    subnet(`${NAME}PublicSubnet1`, 'Public', 'subnet-00000000000000001'),
    subnet(`${NAME}PrivateSubnet1`, 'Private', 'subnet-00000000000000002'),
    subnet(`${NAME}IsolatedSubnet1`, 'Isolated', 'subnet-00000000000000003'),
    subnet(`${NAME}IsolatedSubnet2`, secondIsolated, 'subnet-00000000000000004'),
    // Another workload's database subnet: no way out, but none to S3 either.
    subnet('other-db-2a', 'Isolated', 'subnet-00000000000000005'),
  ],
});
const PREFIXES = `cc-api-provider:account=${ACCOUNT}:expectedMatchCount=exactly-one:propertiesToReturn.0=PrefixListId:`
  + `propertyMatch.PrefixListName=com.amazonaws.${REGION}.s3:region=${REGION}:typeName=AWS$:$:EC2$:$:PrefixList`;
// The groups end in a (wide), b (shared by all three) and c.
const endpoint = (name: string, groups: string[]) => ({
  [`cc-api-provider:account=${ACCOUNT}:expectedMatchCount=exactly-one:propertiesToReturn.0=SecurityGroupIds:propertyMatch.ServiceName=com.amazonaws.${REGION}.${name}`
    + `:propertyMatch.VpcId=vpc-0123456789abcdef0:region=${REGION}:typeName=AWS$:$:EC2$:$:VPCEndpoint`]: [{ SecurityGroupIds: groups }],
});
const BASE = {
  ...endpoint('ecr.api', ['sg-0000000000000000a', 'sg-0000000000000000b']), ...endpoint('ecr.dkr', ['sg-0000000000000000a', 'sg-0000000000000000b']), ...endpoint('logs', ['sg-0000000000000000b', 'sg-0000000000000000c']),
  userPoolId: 'ap-northeast-2_TEST', authDomain: 'example-auth', 'aws:cdk:bundling-stacks': [],
  [VPC]: vpc(), [PREFIXES]: [{ PrefixListId: 'pl-0123456789abcdef0' }],
};

const outdirs: string[] = [];
afterAll(() => outdirs.forEach(d => rmSync(d, { recursive: true, force: true })));

type Resource = { Type: string; Properties: Record<string, any>; DeletionPolicy?: string };
type Resources = Record<string, Resource>;
function synth(context: Record<string, unknown>): Resources {
  const outdir = mkdtempSync(join(tmpdir(), 'remarp-pptx-'));
  outdirs.push(outdir);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const stack = new PlatformStack(new App({ context: { ...BASE, ...context }, outdir }), 'Test', { env: { account: ACCOUNT, region: REGION } });
    return Template.fromStack(stack).toJSON().Resources;
  } finally {
    stderr.mockRestore();
  }
}

let off: Resources;
let on: Resources;
beforeAll(() => {
  off = synth({ pptxImport: 'false' });
  on = synth({ pptxImport: 'true' });
}, 120_000);

const added = () => Object.entries(on).filter(([id]) => !(id in off));
const find = (type: string, prefix: string) => {
  const found = added().filter(([id, r]) => r.Type === type && id.startsWith(prefix));
  expect(found, `${type} ${prefix}`).toHaveLength(1);
  return found[0][1].Properties;
};
const distribution = () => Object.entries(on).find(([id, r]) => r.Type === 'AWS::CloudFront::Distribution' && id.startsWith('Cdn'))![1].Properties;
const statements = (prefix: string) => find('AWS::IAM::Policy', prefix).PolicyDocument.Statement as
  { Effect: string; Action: string | string[]; Resource: unknown }[];

describe('pptxImport switch', () => {
  it('adds nothing unless it is "true", and refuses other values', () => {
    expect(synth({})).toEqual(off);
    expect(JSON.stringify(off)).not.toMatch(/pptx/i);
    expect(() => synth({ pptxImport: 'yes' })).toThrow(/true or false/);
  });

  it('changes nothing that exists but the distribution, what names its origins, and the dashboard files', () => {
    const changed = Object.keys(off).filter(id => JSON.stringify(off[id]) !== JSON.stringify(on[id]));
    expect(changed.map(id => off[id].Type).filter(type => !/^AWS::(CloudFront::|Lambda::Permission$)/.test(type))).toEqual(['Custom::CDKBucketDeployment']);
  });

  it('deploys the page and the link to it only while it is on', () => {
    const files = (resources: Resources) => Object.entries(resources)
      .find(([id, r]) => r.Type === 'Custom::CDKBucketDeployment' && id.startsWith('WebFiles'))![1].Properties.SourceObjectKeys.length;
    expect(files(on)).toBe(files(off) + 2);
    expect(pptxPage(false)).toEqual([]);
    expect(dashboardWithPptx()).toMatch(/<a class="button" href="pptx.html">PPTX 올리기<\/a>\s*<button class="primary" id="create">/);
  });

  it('answers before the existing API, on a function URL that only this distribution may call', () => {
    const { CacheBehaviors: behaviors } = distribution().DistributionConfig;
    const paths = behaviors.map((b: { PathPattern: string }) => b.PathPattern);
    expect(paths.indexOf('/api/v1/pptx/*')).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf('/api/v1/pptx/*')).toBeLessThan(paths.indexOf('/api/*'));
    expect(find('AWS::Lambda::Url', 'PptxApi').AuthType).toBe('AWS_IAM');
    const permissions = Object.entries(on).filter(([, r]) => r.Type === 'AWS::Lambda::Permission' && JSON.stringify(r.Properties.FunctionName).includes('PptxApi'));
    expect(permissions).toHaveLength(2);
    for (const [, { Properties: p }] of permissions) {
      expect(p.Principal).toBe('cloudfront.amazonaws.com');
      expect(JSON.stringify(p.SourceArn)).toContain('distribution/');
    }
  });

  const egress = (resources: Resources) => {
    const [, group] = Object.entries(resources).find(([id, r]) => r.Type === 'AWS::EC2::SecurityGroup' && id.startsWith('PptxConverterSecurity'))!;
    expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    return [...(group.Properties.SecurityGroupEgress ?? []),
      ...Object.values(resources).filter(r => r.Type === 'AWS::EC2::SecurityGroupEgress').map(r => r.Properties)]
      .filter(rule => /Remarp|S3 through|ECR and Logs/.test(rule.Description))
      .map(rule => [rule.DestinationPrefixListId ?? rule.DestinationSecurityGroupId ?? rule.CidrIp, rule.FromPort, rule.ToPort])
      .sort();
  };

  it('runs the converter without a way in, and out only to S3 and the endpoints Fargate needs', () => {
    expect(egress(on)).toEqual([['pl-0123456789abcdef0', 443, 443], ['sg-0000000000000000b', 443, 443]]);
    // Which of two shared groups admits the converter is not known here.
    expect(egress(synth({ pptxImport: 'true', ...endpoint('logs', ['sg-0000000000000000a', 'sg-0000000000000000b']) })))
      .toEqual([['pl-0123456789abcdef0', 443, 443], ...['a', 'b'].map(end => [`sg-0000000000000000${end}`, 443, 443])]);
    expect(egress(synth({ pptxImport: 'true', ...endpoint('logs', ['sg-0000000000000000c']) })))
      .toEqual([['pl-0123456789abcdef0', 443, 443], ...['a', 'b', 'c'].map(end => [`sg-0000000000000000${end}`, 443, 443])]);
    expect(added().filter(([, r]) => r.Type === 'AWS::EC2::SecurityGroupIngress')).toEqual([]);
    expect(JSON.stringify(added())).not.toContain('0.0.0.0/0');
    expect(added().filter(([, r]) => /^AWS::EC2::(VPC|VPCEndpoint|Subnet|EIP|NatGateway)$|LoadBalancer|ECS::Service/.test(r.Type))).toEqual([]);
  });

  it('gives the task the settings its sandbox was tested with', () => {
    const task = find('AWS::ECS::TaskDefinition', 'PptxConverter');
    expect(task).toMatchObject({ Cpu: '2048', Memory: '8192', NetworkMode: 'awsvpc', RuntimePlatform: { CpuArchitecture: 'ARM64' }, Volumes: [{ Name: 'tmp' }] });
    expect(task.ContainerDefinitions).toHaveLength(1);
    const [container] = task.ContainerDefinitions;
    expect(container).toMatchObject({
      User: '10001:10001', ReadonlyRootFilesystem: true, LinuxParameters: { Capabilities: { Drop: ['ALL'] } },
      MountPoints: [{ ContainerPath: '/tmp', ReadOnly: false, SourceVolume: 'tmp' }],
    });
    // An init process or ECS Exec would add a process that the sandboxed programs could read.
    expect(container.LinuxParameters.InitProcessEnabled).toBeUndefined();
    expect(container.Environment.map((e: { Name: string }) => e.Name)).toEqual(['PPTX_BUCKET', 'PPTX_TASK_ROLE_ID']);
    expect(container.Secrets ?? container.PortMappings).toBeUndefined();
    const { PPTX_SUBNETS } = find('AWS::Lambda::Function', 'PptxApi').Environment.Variables;
    expect(PPTX_SUBNETS).toBe('subnet-00000000000000003,subnet-00000000000000004');
  });

  it('lets the API and the cleanup run this task in this cluster only, with its own roles', () => {
    for (const fn of ['PptxApi', 'PptxCleanup']) {
      const all = statements(fn) as { Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> }[];
      const of = (action: string) => all.filter(s => [s.Action].flat().includes(action));
      const inCluster = { ArnEquals: { 'ecs:cluster': { 'Fn::GetAtt': [expect.stringMatching(/^PptxCluster/), 'Arn'] } } };
      expect(of('ecs:RunTask')).toEqual([expect.objectContaining({ Resource: { Ref: expect.stringMatching(/^PptxConverter/) }, Condition: inCluster })]);
      expect(of('ecs:StopTask')).toEqual([expect.objectContaining({ Condition: inCluster })]);
      expect(of('iam:PassRole')).toEqual([expect.objectContaining({
        Resource: [{ 'Fn::GetAtt': [expect.stringMatching(/^PptxConverterTaskRole/), 'Arn'] }, { 'Fn::GetAtt': [expect.stringMatching(/^PptxConverterExecutionRole/), 'Arn'] }],
        Condition: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
      })]);
      expect(all.flatMap(s => s.Action).filter(action => /^(ecs|iam|sts):/.test(action)).sort())
        .toEqual(['ecs:DescribeTasks', 'ecs:RunTask', 'ecs:StopTask', 'iam:PassRole', 'sts:AssumeRole']);
    }
  });

  it('goes on when a task stops, and every five minutes', () => {
    const cluster = { 'Fn::GetAtt': [expect.stringMatching(/^PptxCluster/), 'Arn'] };
    expect(find('AWS::Events::Rule', 'PptxTaskStopped').EventPattern)
      .toEqual({ source: ['aws.ecs'], 'detail-type': ['ECS Task State Change'], detail: { clusterArn: [cluster], lastStatus: ['STOPPED'] } });
    expect(find('AWS::Events::Rule', 'PptxCleanupTimer').ScheduleExpression).toBe('rate(5 minutes)');
  });

  it('gets through the first pass of the CLI, before anything is looked up', () => {
    const lookups = Object.fromEntries(Object.keys(BASE).filter(key => key.includes('-provider:')).map(key => [key, undefined]));
    expect(() => synth({ pptxImport: 'true', ...lookups })).not.toThrow();
  });

  it('refuses a subnet that has a way out', () => {
    expect(() => synth({ pptxImport: 'true', [VPC]: vpc('Private') })).toThrow(/no route to the internet/);
  });

  it('lets a task read and remove its own request only, and job credentials open one folder at most', () => {
    const own = statements('PptxConverterTaskRole');
    expect(own).toEqual([expect.objectContaining({ Action: ['s3:GetObject', 's3:DeleteObject'] })]);
    expect(own[0].Resource).toEqual({ 'Fn::Join': ['', [{ 'Fn::GetAtt': [expect.stringMatching(/^PptxFiles/), 'Arn'] }, '/tasks/${aws:userid}/request.json']] });
    const access = statements('PptxAccess');
    expect(access).toHaveLength(1);
    expect(access[0].Action).toEqual(['s3:GetObject', 's3:PutObject']);
    expect(JSON.stringify(access[0].Resource)).toContain('/jobs/*');
  });

  it('keeps originals private and for three days at most', () => {
    const files = find('AWS::S3::Bucket', 'PptxFiles');
    expect(files.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(files.LifecycleConfiguration.Rules[0]).toMatchObject({ ExpirationInDays: 3, Prefix: 'jobs/', Status: 'Enabled' });
    expect(files.VersioningConfiguration).toBeUndefined();
    expect(JSON.stringify(distribution())).not.toContain('PptxFiles');
    expect(files.LifecycleConfiguration.Rules[1]).toMatchObject({ ExpirationInDays: 1, Prefix: 'tasks/', Status: 'Enabled' });
    expect(JSON.stringify(find('AWS::Lambda::EventSourceMapping', 'PptxCleanup').FilterCriteria)).toContain('deleted');
  });
});
