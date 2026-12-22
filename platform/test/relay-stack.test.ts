import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlatformStack } from '../lib/platform-stack.js';
import { RelayTestStack } from '../lib/relay-test-stack.js';

// What the two lookups return for fsi-demo-vpc, with placeholder IDs. The real lookup runs at
// synth time against the account; these keys are what the CLI would cache in cdk.context.json.
const ACCOUNT = '111111111111';
const REGION = 'ap-northeast-2';
const VPC_ID = 'vpc-0fsidemo';
const EDGE_SG = 'sg-0cfvpcorigins';
const group = (name: string, type: string, subnets: [string, string][]) => ({
  name, type, subnets: subnets.map(([subnetId, availabilityZone], i) => ({
    subnetId, availabilityZone, cidr: `10.0.${i}.0/24`, routeTableId: 'rtb-' + subnetId,
  })),
});
export const LOOKUPS = {
  [`vpc-provider:account=${ACCOUNT}:filter.tag:Name=fsi-demo-vpc:region=${REGION}:returnAsymmetricSubnets=true:subnetGroupNameTag=Name`]: {
    vpcId: VPC_ID, vpcCidrBlock: '10.0.0.0/16', ownerAccountId: ACCOUNT, availabilityZones: [],
    subnetGroups: [
      group('FsiDemoNetworkStack/FsiDemoVpc/PublicSubnet1', 'Public', [['subnet-public1', 'ap-northeast-2a']]),
      group('FsiDemoNetworkStack/FsiDemoVpc/PublicSubnet2', 'Public', [['subnet-public2', 'ap-northeast-2b']]),
      group('FsiDemoNetworkStack/FsiDemoVpc/PrivateSubnet1', 'Private', [['subnet-private1', 'ap-northeast-2a']]),
      group('FsiDemoNetworkStack/FsiDemoVpc/PrivateSubnet2', 'Private', [['subnet-private2', 'ap-northeast-2b']]),
      // Untagged, shares the NAT route table: must never be selected.
      group('other-workload-2a', 'Private', [['subnet-other2a', 'ap-northeast-2a']]),
      group('FsiDemoNetworkStack/FsiDemoVpc/IsolatedSubnet1', 'Isolated', [['subnet-isolated1', 'ap-northeast-2a']]),
    ],
  },
  [`security-group:account=${ACCOUNT}:region=${REGION}:securityGroupName=CloudFront-VPCOrigins-Service-SG:vpcId=${VPC_ID}`]: {
    securityGroupId: EDGE_SG, allowAllOutbound: true,
  },
};
const PRIVATE = ['subnet-private1', 'subnet-private2'];

const CONTEXT = {
  userPoolId: 'ap-northeast-2_TEST', authDomain: 'example-auth', baseUrl: 'https://presentation.atomai.click',
  remoteRelay: 'true', remoteRelayStage: 'urls', ...LOOKUPS,
};
const outdirs: string[] = [];
afterAll(() => outdirs.forEach(d => rmSync(d, { recursive: true, force: true })));

function app(context: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'remarp-relay-'));
  outdirs.push(dir);
  return new App({ context: { ...context, 'aws:cdk:bundling-stacks': [] }, outdir: dir });
}

function synth(context: Record<string, unknown>) {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const stack = new PlatformStack(app({ ...CONTEXT, ...context }), 'Test', { env: { account: ACCOUNT, region: REGION } });
    return Template.fromStack(stack);
  } finally {
    stderr.mockRestore();
  }
}

type Resource = { Type: string; Properties: Record<string, any>; DependsOn?: unknown };
const resources = (t: Template) => t.toJSON().Resources as Record<string, Resource>;
const of = (t: Template, type: string) => Object.entries(resources(t)).filter(([, r]) => r.Type === type);
const one = (t: Template, type: string, prefix = '') => {
  const found = of(t, type).filter(([id]) => id.startsWith(prefix));
  expect(found).toHaveLength(1);
  return found[0];
};
const distribution = (t: Template) => one(t, 'AWS::CloudFront::Distribution', 'Cdn')[1].Properties.DistributionConfig;
const behavior = (t: Template, path: string) => {
  const config = distribution(t);
  const b = config.CacheBehaviors.find((x: { PathPattern: string }) => x.PathPattern === path);
  return { b, origin: config.Origins.find((o: { Id: string }) => o.Id === b.TargetOriginId) };
};

/** Every ingress in the template, inline or standalone. */
function ingress(t: Template) {
  const rules: Record<string, any>[] = [];
  for (const [id, r] of of(t, 'AWS::EC2::SecurityGroup')) {
    for (const rule of r.Properties.SecurityGroupIngress ?? []) rules.push({ ...rule, GroupId: { Ref: id } });
  }
  for (const [, r] of of(t, 'AWS::EC2::SecurityGroupIngress')) rules.push(r.Properties);
  return rules;
}

/** The policy checks the report quotes: run on every template that contains the relay service. */
function assertPolicy(t: Template) {
  const json = JSON.stringify(t.toJSON());
  // No public ingress anywhere, no new network, no public address.
  for (const rule of ingress(t)) {
    expect(rule.CidrIp).toBeUndefined();
    expect(rule.CidrIpv6).toBeUndefined();
    expect(rule.SourcePrefixListId).toBeUndefined();
  }
  for (const type of ['AWS::EC2::VPC', 'AWS::EC2::Subnet', 'AWS::EC2::EIP', 'AWS::EC2::NatGateway', 'AWS::EC2::InternetGateway',
    'AWS::EC2::VPCGatewayAttachment', 'AWS::EC2::RouteTable']) expect(of(t, type)).toHaveLength(0);
  // The only any-address rule is the task's HTTPS egress (AWS APIs), never an ingress.
  expect(json.match(/0\.0\.0\.0\/0/g) ?? []).toHaveLength(1);
  expect(json).not.toContain('::/0');
  const [, alb] = one(t, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
  expect(alb.Properties.Scheme).toBe('internal');
  expect(alb.Properties.Type).toBe('application');
  expect(alb.Properties.Subnets).toEqual(PRIVATE);
  const [, service] = one(t, 'AWS::ECS::Service');
  expect(service.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe('DISABLED');
  expect(service.Properties.NetworkConfiguration.AwsvpcConfiguration.Subnets).toEqual(PRIVATE);
  // The ALB admits only the CloudFront VPC origin group; the task admits only the ALB.
  const [[albSgId]] = of(t, 'AWS::EC2::SecurityGroup').filter(([id]) => id.includes('AlbGroup'));
  const [[taskSgId]] = of(t, 'AWS::EC2::SecurityGroup').filter(([id]) => id.includes('TaskGroup'));
  expect(alb.Properties.SecurityGroups).toEqual([{ 'Fn::GetAtt': [albSgId, 'GroupId'] }]);
  expect(service.Properties.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups).toEqual([{ 'Fn::GetAtt': [taskSgId, 'GroupId'] }]);
  const toAlb = ingress(t).filter(r => JSON.stringify(r.GroupId).includes(albSgId));
  expect(toAlb).toEqual([expect.objectContaining({ SourceSecurityGroupId: EDGE_SG, FromPort: 80, ToPort: 80, IpProtocol: 'tcp' })]);
  const toTask = ingress(t).filter(r => JSON.stringify(r.GroupId).includes(taskSgId));
  expect(toTask.length).toBeGreaterThan(0);
  for (const rule of toTask) {
    expect(rule).toMatchObject({ SourceSecurityGroupId: { 'Fn::GetAtt': [albSgId, 'GroupId'] }, FromPort: 8080, ToPort: 8080 });
  }
  // A listener on the internal ALB only: HTTP 80, 404 unless the path is one of the two.
  const [, listener] = one(t, 'AWS::ElasticLoadBalancingV2::Listener');
  expect(listener.Properties).toMatchObject({ Port: 80, Protocol: 'HTTP' });
  expect(listener.Properties.DefaultActions[0]).toMatchObject({ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '404' } });
  const [, rule] = one(t, 'AWS::ElasticLoadBalancingV2::ListenerRule', 'RemoteRelayService');
  expect(rule.Properties.Conditions).toEqual([{ Field: 'path-pattern', PathPatternConfig: { Values: ['/relay/', '/relay/ws'] } }]);
  return { alb, service };
}

describe('relay on the internal ALB', () => {
  let gateway: Template, parallel: Template, alb: Template, only: Template;
  beforeAll(() => {
    gateway = synth({ remoteRelayBackend: 'gateway' });
    parallel = synth({ remoteRelayBackend: 'parallel' });
    alb = synth({ remoteRelayBackend: 'alb' });
    only = synth({ remoteRelayBackend: 'alb-only' });
  }, 600_000);

  it('builds nothing in VPC for the gateway backend', () => {
    expect(of(gateway, 'AWS::ECS::Service')).toHaveLength(0);
    expect(of(gateway, 'AWS::ElasticLoadBalancingV2::LoadBalancer')).toHaveLength(0);
    expect(of(gateway, 'AWS::CloudFront::VpcOrigin')).toHaveLength(0);
  });

  it('meets the exposure policy in every stage that runs the container', () => {
    for (const t of [parallel, alb, only]) assertPolicy(t);
  });

  it('runs one ARM64 task, kept until its replacement is healthy, with health check and timeouts', () => {
    const { alb: lb, service } = assertPolicy(parallel);
    expect(service.Properties).toMatchObject({
      DesiredCount: 1, LaunchType: 'FARGATE',
      DeploymentConfiguration: { MinimumHealthyPercent: 100, MaximumPercent: 200,
        DeploymentCircuitBreaker: { Enable: true, Rollback: true } },
      HealthCheckGracePeriodSeconds: 30,
    });
    expect(lb.Properties.LoadBalancerAttributes).toEqual(expect.arrayContaining([
      { Key: 'idle_timeout.timeout_seconds', Value: '300' },
      { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
    ]));
    const [, tg] = one(parallel, 'AWS::ElasticLoadBalancingV2::TargetGroup');
    expect(tg.Properties).toMatchObject({
      TargetType: 'ip', Port: 8080, Protocol: 'HTTP', HealthCheckPath: '/healthz', HealthCheckIntervalSeconds: 5,
      Matcher: { HttpCode: '200' },
    });
    expect(tg.Properties.TargetGroupAttributes).toContainEqual({ Key: 'deregistration_delay.timeout_seconds', Value: '5' });
    const [, task] = one(parallel, 'AWS::ECS::TaskDefinition');
    expect(task.Properties).toMatchObject({
      Cpu: '256', Memory: '512', NetworkMode: 'awsvpc', RequiresCompatibilities: ['FARGATE'],
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
    });
    const [container] = task.Properties.ContainerDefinitions;
    expect(container.ReadonlyRootFilesystem).toBe(true);
    const env = Object.fromEntries(container.Environment.map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    expect(env).toMatchObject({
      REMOTE_EDGE_ENFORCE: 'true', REMOTE_WS: 'wss://presentation.atomai.click/relay/ws',
      REMOTE_ORIGINS: 'https://presentation.atomai.click', PORT: '8080',
    });
    // The task reads the secret at runtime; its value is never in the task definition.
    expect(JSON.stringify(task)).not.toContain('resolve:secretsmanager');
    const [, origin] = one(parallel, 'AWS::CloudFront::VpcOrigin');
    expect(origin.Properties.VpcOriginEndpointConfig).toMatchObject({ HTTPPort: 80, OriginProtocolPolicy: 'http-only' });
  });

  it('parallel adds the container path without changing anything that exists', () => {
    const before = resources(gateway);
    const after = resources(parallel);
    for (const [id, r] of Object.entries(before)) expect(after[id], id).toEqual(r);
    expect(JSON.stringify(behavior(parallel, '/relay/ws').origin.DomainName)).toContain('execute-api');
  });

  it('alb sends /relay/ and /relay/ws to the VPC origin with the edge header, keeping the gateway for rollback', () => {
    const [vpcOriginId] = one(alb, 'AWS::CloudFront::VpcOrigin');
    for (const path of ['/relay/', '/relay/ws']) {
      const { b, origin } = behavior(alb, path);
      expect(origin.VpcOriginConfig).toEqual({
        VpcOriginId: { 'Fn::GetAtt': [vpcOriginId, 'Id'] }, OriginReadTimeout: 60, OriginKeepaliveTimeout: 60,
      });
      expect(origin.CustomOriginConfig).toBeUndefined();
      expect(JSON.stringify(origin.OriginCustomHeaders)).toMatch(/x-remarp-edge.*resolve:secretsmanager:.*:SecretString:::\}\}/);
      expect(b).toMatchObject({ ViewerProtocolPolicy: 'https-only', AllowedMethods: ['GET', 'HEAD'] });
    }
    expect(behavior(alb, '/relay/').origin.Id).toBe(behavior(alb, '/relay/ws').origin.Id);
    expect(behavior(alb, '/relay/ws').b.Compress).toBe(false);
    expect(behavior(alb, '/relay/ws').b.OriginRequestPolicyId).toBeDefined();
    // The per-viewer limit needs the viewer address. The gateway policy stays as it is in production.
    const forwarded = (t: Template) => one(t, 'AWS::CloudFront::OriginRequestPolicy', 'Relay')[1]
      .Properties.OriginRequestPolicyConfig.HeadersConfig.Headers;
    expect(forwarded(alb)).toEqual([...forwarded(gateway), 'CloudFront-Viewer-Address']);
    // Nothing in CloudFront points at API Gateway or the Function URL any more.
    expect(JSON.stringify(distribution(alb))).not.toContain('execute-api');
    expect(of(alb, 'AWS::CloudFront::OriginAccessControl').filter(([id]) => id.includes('Relay') || id.includes('RemotePage'))).toHaveLength(0);
    const pagePermissions = (t: Template) => of(t, 'AWS::Lambda::Permission')
      .filter(([, r]) => r.Properties.Principal === 'cloudfront.amazonaws.com' && JSON.stringify(r.Properties.FunctionName).includes('RemotePage'));
    // The page stays invokable by this distribution only, so a rollback serves it at once.
    expect(pagePermissions(gateway)).toHaveLength(2);
    expect(pagePermissions(alb).map(([id]) => id)).toEqual(['RelayPageEdgeUrl', 'RelayPageEdgeInvoke']);
    for (const [id, r] of pagePermissions(alb)) {
      expect(r).toEqual(resources(parallel)[id]);
      expect(JSON.stringify(r.Properties.SourceArn)).toContain('distribution/');
    }
    expect(of(alb, 'AWS::ApiGatewayV2::Api')).toHaveLength(2);
  });

  it('never changes a CloudFront Function or policy in place between stages, so a switch cannot break new sockets', () => {
    const stages = [gateway, parallel, alb, only];
    for (const type of ['AWS::CloudFront::Function', 'AWS::CloudFront::OriginRequestPolicy']) {
      for (const a of stages) for (const b of stages) {
        for (const [id, r] of of(a, type)) if (resources(b)[id]) expect(resources(b)[id], id).toEqual(r);
      }
    }
    const routes = (t: Template) => of(t, 'AWS::CloudFront::Function').map(([id]) => id).filter(id => id.startsWith('Relay'));
    expect(routes(parallel)).toHaveLength(2);
    expect(routes(alb).filter(id => routes(parallel).includes(id))).toEqual([]);
  });

  it('alarms on a missing task or target, 5xx, refused sockets, faults and memory, and sends ALARM and OK to the fixed topic', () => {
    const alarms = Object.fromEntries(of(parallel, 'AWS::CloudWatch::Alarm').map(([, r]) =>
      [r.Properties.MetricName + '/' + (r.Properties.Statistic ?? r.Properties.ExtendedStatistic), r.Properties]));
    expect(Object.keys(alarms).sort()).toEqual(['CPUUtilization/SampleCount', 'ConnectFailed/Sum', 'Fault/Sum', 'HTTPCode_ELB_5XX_Count/Sum',
      'HTTPCode_Target_5XX_Count/Sum', 'HealthyHostCount/Minimum', 'MemoryUtilization/Maximum', 'UnHealthyHostCount/Maximum']);
    for (const name of ['CPUUtilization/SampleCount', 'HealthyHostCount/Minimum']) {
      expect(alarms[name]).toMatchObject({ TreatMissingData: 'breaching', ComparisonOperator: 'LessThanThreshold', Threshold: 1 });
    }
    expect(alarms['ConnectFailed/Sum'].Dimensions).toEqual([{ Name: 'Stack', Value: 'Test' }]);
    const topic = { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:sns:${REGION}:${ACCOUNT}:remarp-relay-alarms`]] };
    for (const t of [parallel, alb, only]) {
      const made = of(t, 'AWS::CloudWatch::Alarm');
      expect(made).toHaveLength(8);
      for (const [, r] of made) {
        // The account and region come from the stack; no context value is needed or can drop them.
        expect(r.Properties).toMatchObject({ AlarmActions: [topic], OKActions: [topic] });
      }
      // The topic and its subscriber stay out of the stack and this public repository.
      expect(of(t, 'AWS::SNS::Topic')).toHaveLength(0);
      expect(of(t, 'AWS::SNS::Subscription')).toHaveLength(0);
    }
  });

  it('refuses every URI but the exact relay paths at the edge, without rewriting them', () => {
    const code = (name: string) => one(alb, 'AWS::CloudFront::Function', name)[1].Properties.FunctionCode as string;
    const run = (source: string, uri: string) => new Function(`${source}; return handler({ request: { uri: ${JSON.stringify(uri)} } });`)();
    expect(run(code('RelayAlbSocketRoute'), '/relay/ws')).toEqual({ uri: '/relay/ws' });
    expect(run(code('RelayAlbPageRoute'), '/relay/')).toEqual({ uri: '/relay/' });
    for (const uri of ['/relay/ws/', '/relay/%77s', '/relay//ws', '/healthz']) expect(run(code('RelayAlbSocketRoute'), uri).statusCode).toBe(404);
    for (const uri of ['/relay/index.html', '/relay/healthz']) expect(run(code('RelayAlbPageRoute'), uri).statusCode).toBe(404);
  });

  it('alb-only removes the WebSocket API, the phone API, both Lambdas and the Function URL, and keeps the data', () => {
    expect(of(only, 'AWS::ApiGatewayV2::Api')).toHaveLength(0);
    const pageUrls = (t: Template) => of(t, 'AWS::Lambda::Url').filter(([id]) => id.startsWith('RemotePage'));
    expect(pageUrls(alb)).toHaveLength(1);
    expect(pageUrls(only)).toHaveLength(0);
    const names = of(only, 'AWS::Lambda::Function').map(([id]) => id);
    expect(names.filter(id => id.startsWith('RemoteRelay') || id.startsWith('RemotePage'))).toEqual([]);
    const [, api] = of(only, 'AWS::Lambda::Function').find(([id]) => id.startsWith('Api'))!;
    const env = api.Properties.Environment.Variables;
    expect(env.REMOTE_CALLBACK).toBeUndefined();
    expect(env).toMatchObject({ REMOTE_WS: 'wss://presentation.atomai.click/relay/ws', REMOTE_PHONE: 'https://presentation.atomai.click/relay/' });
    expect(JSON.stringify(only.toJSON())).not.toContain('execute-api:ManageConnections');
    // Same table and secret in every stage: rooms and the CloudFront header survive the switch.
    for (const t of [gateway, parallel, alb, only]) {
      expect(one(t, 'AWS::DynamoDB::Table', 'RemoteSessions')[0]).toBe(one(gateway, 'AWS::DynamoDB::Table', 'RemoteSessions')[0]);
      expect(one(t, 'AWS::SecretsManager::Secret', 'RemoteEdgeSecret')[0]).toBe(one(gateway, 'AWS::SecretsManager::Secret', 'RemoteEdgeSecret')[0]);
    }
  });

  it('takes the backend only from a known remoteRelayBackend, committed in cdk.json', () => {
    const committed = JSON.parse(readFileSync(new URL('../cdk.json', import.meta.url), 'utf8')).context;
    expect(committed.remoteRelayBackend).toBe('alb-only');
    expect(() => synth({ remoteRelayBackend: undefined })).toThrow(/remoteRelayBackend/);
    expect(() => synth({ remoteRelayBackend: 'ecs' })).toThrow(/gateway, parallel, alb, alb-only/);
    expect(() => synth({ remoteRelayBackend: 'alb', remoteRelayStage: 'paths' })).toThrow(/requires remoteRelayStage urls or enforce/);
  });

  it('fails synthesis when the private subnets are not one per AZ', () => {
    const [key, vpc] = Object.entries(LOOKUPS)[0] as [string, any];
    const broken = structuredClone(vpc);
    broken.subnetGroups[3].subnets[0].availabilityZone = 'ap-northeast-2a';
    expect(() => synth({ remoteRelayBackend: 'parallel', [key]: broken })).toThrow(/one subnet per AZ/);
    const missing = structuredClone(vpc);
    missing.subnetGroups.splice(2, 1);
    expect(() => synth({ remoteRelayBackend: 'parallel', [key]: missing })).toThrow();
  });
});

describe('temporary test stack', () => {
  it('switches between a stand-in on the internal ALB and the container with the production functions, with nothing public', () => {
    const at = (backend: 'parallel' | 'alb') => Template.fromStack(new RelayTestStack(app(LOOKUPS), 'RemarpRelayAlbTest', {
      backend, env: { account: ACCOUNT, region: REGION } }));
    const before = at('parallel'), after = at('alb');
    for (const t of [before, after]) {
      assertPolicy(t);
      for (const type of ['AWS::ApiGatewayV2::Api', 'AWS::Lambda::Url', 'AWS::Lambda::Function']) expect(of(t, type)).toHaveLength(0);
    }
    const production = synth({ remoteRelayBackend: 'parallel' });
    const code = (t: Template, id: string) => one(t, 'AWS::CloudFront::Function', id)[1].Properties.FunctionCode;
    for (const id of ['RelayPageRoute', 'RelaySocketRoute']) expect(code(before, id)).toBe(code(production, id));
    expect(of(after, 'AWS::CloudFront::Function').map(([id]) => id).filter(id => /^Relay(Page|Socket)Route/.test(id))).toEqual([]);
  });

  it('uses the same construct, its own distribution and destroys everything it creates', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let t: Template;
    try {
      const stack: Stack = new RelayTestStack(app(LOOKUPS), 'RemarpRelayAlbTest', { env: { account: ACCOUNT, region: REGION } });
      t = Template.fromStack(stack);
    } finally {
      stderr.mockRestore();
    }
    assertPolicy(t);
    expect(of(t, 'AWS::CloudFront::Distribution')).toHaveLength(1);
    for (const [id, r] of Object.entries(resources(t))) {
      if (['AWS::DynamoDB::Table', 'AWS::SecretsManager::Secret', 'AWS::Logs::LogGroup'].includes(r.Type)) {
        expect((r as { DeletionPolicy?: string }).DeletionPolicy, id).toBe('Delete');
      }
    }
    const config = of(t, 'AWS::CloudFront::Distribution')[0][1].Properties.DistributionConfig;
    expect(config.Aliases).toBeUndefined();
    expect(config.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern)).toEqual(['/relay/', '/relay/ws']);
  });
});
