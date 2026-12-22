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
const BASE = {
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

  it('runs the converter in the isolated subnets, reaching S3 only', () => {
    const converter = find('AWS::Lambda::Function', 'PptxConverter');
    expect(converter.VpcConfig.SubnetIds).toEqual(['subnet-00000000000000003', 'subnet-00000000000000004']);
    expect(converter.ReservedConcurrentExecutions).toBe(3);
    expect(converter.TenancyConfig).toEqual({ TenantIsolationMode: 'PER_TENANT' });
    const group = find('AWS::EC2::SecurityGroup', 'PptxConverterSecurity');
    expect(group.SecurityGroupIngress).toBeUndefined();
    expect(added().filter(([, r]) => r.Type === 'AWS::EC2::SecurityGroupIngress')).toEqual([]);
    const egress = [...(group.SecurityGroupEgress ?? []), ...added().filter(([, r]) => r.Type === 'AWS::EC2::SecurityGroupEgress').map(([, r]) => r.Properties)];
    expect(egress).toEqual([expect.objectContaining({ DestinationPrefixListId: 'pl-0123456789abcdef0', FromPort: 443, ToPort: 443 })]);
    expect(JSON.stringify(added())).not.toContain('0.0.0.0/0');
    expect(added().filter(([, r]) => /^AWS::EC2::(VPC|Subnet|EIP|NatGateway)$|LoadBalancer/.test(r.Type))).toEqual([]);
  });

  it('refuses a subnet that has a way out', () => {
    expect(() => synth({ pptxImport: 'true', [VPC]: vpc('Private') })).toThrow(/no route to the internet/);
  });

  it('gives the converter no permission, and job credentials one folder at most', () => {
    expect(statements('PptxConverterServiceRole').filter(s => s.Effect === 'Allow')).toEqual([]);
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
    expect(find('AWS::Events::Rule', 'PptxCleanup').ScheduleExpression).toBe('rate(1 hour)');
    expect(JSON.stringify(find('AWS::Lambda::EventSourceMapping', 'PptxCleanup').FilterCriteria)).toContain('deleted');
  });
});
