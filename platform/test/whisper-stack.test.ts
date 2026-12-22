import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlatformStack } from '../lib/platform-stack.js';

const CONTEXT = { userPoolId: 'ap-northeast-2_TEST', authDomain: 'example-auth', 'aws:cdk:bundling-stacks': [] };
const VERSION = '0a1b2c3d-0000-4000-8000-000000000000';
const outdirs: string[] = [];
afterAll(() => outdirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Without cached context the load balancer lookup returns CDK's placeholder and records what it asked for. */
function synth(context: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'remarp-whisper-'));
  outdirs.push(dir);
  const app = new App({ context: { ...CONTEXT, ...context }, outdir: dir });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const stack = new PlatformStack(app, 'Test', { env: { account: '111111111111', region: 'ap-northeast-2' } });
    const template = Template.fromStack(stack).toJSON() as { Resources: Record<string, Resource>; Outputs?: object };
    return { resources: template.Resources, outputs: Object.keys(template.Outputs ?? {}), missing: app.synth().manifest.missing ?? [] };
  } finally {
    stderr.mockRestore();
  }
}
type Resource = { Type: string; Properties: Record<string, any>; DeletionPolicy?: string };
type Resources = Record<string, Resource>;

const of = (all: Resources, type: string) => Object.entries(all).filter(([, r]) => r.Type === type);
const cdn = (all: Resources) => of(all, 'AWS::CloudFront::Distribution').find(([id]) => id.startsWith('Cdn'))![1].Properties.DistributionConfig;
const apiEnv = (all: Resources) => of(all, 'AWS::Lambda::Function').find(([id]) => /^Api[0-9A-F]{8}$/.test(id))![1].Properties.Environment.Variables;
const statements = (all: Resources) => of(all, 'AWS::IAM::Policy').flatMap(([, p]) => p.Properties.PolicyDocument.Statement);

describe('Whisper on the TTOBAK GPU pool', () => {
  let off: ReturnType<typeof synth>;
  let prepared: ReturnType<typeof synth>;
  let on: ReturnType<typeof synth>;
  beforeAll(() => {
    off = synth({});
    prepared = synth({ liveWhisper: 'prepare' });
    on = synth({ liveWhisper: 'true', liveWhisperSecretVersion: VERSION });
  }, 180_000);

  it('creates nothing while it is off', () => {
    expect(of(off.resources, 'AWS::SecretsManager::Secret')).toEqual([]);
    expect(off.outputs).not.toContain('LiveWhisperProofArn');
    expect(JSON.stringify(off.resources)).not.toMatch(/LiveWhisper|live-stt/);
    expect(of(off.resources, 'AWS::CloudFront::VpcOrigin')).toEqual([]);
    expect(off.missing).toEqual([]);
    expect(Object.keys(apiEnv(off.resources)).filter((k) => k.startsWith('WHISPER'))).toEqual([]);
    expect(JSON.stringify(statements(off.resources))).not.toMatch(/autoscaling|elasticloadbalancing/);
    expect(synth({ liveWhisper: 'false' }).resources).toEqual(off.resources);
  }, 60_000);

  it('adds only the retained header secret with prepare', () => {
    const secrets = of(prepared.resources, 'AWS::SecretsManager::Secret');
    expect(secrets).toHaveLength(1);
    const [[id, secret]] = secrets;
    const { [id]: _, ...rest } = prepared.resources;
    expect(rest).toEqual(off.resources);
    expect(prepared.outputs.filter((o) => !off.outputs.includes(o))).toEqual(['LiveWhisperProofArn']);
    expect(prepared.missing).toEqual([]);
    expect(secret.Properties).toMatchObject({
      Name: '/remarp/live-stt/origin-verify',
      GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false },
    });
    expect(secret.DeletionPolicy).toBe('Retain');
  });

  it('adds nothing public: no VPC, load balancer, security group or rule, and finds the ALB by its stack', () => {
    for (const { resources } of [off, prepared, on]) {
      expect(Object.values(resources).filter((r) => /^AWS::(EC2|ElasticLoadBalancingV2|AutoScaling)::/.test(r.Type))).toEqual([]);
    }
    // CDK also reads the VPC and security group of the load balancer it found.
    expect(on.missing.map((m) => m.provider).sort()).toEqual(['load-balancer', 'security-group', 'vpc-provider']);
    expect(on.missing.find((m) => m.provider === 'load-balancer')).toMatchObject({
      props: { loadBalancerType: 'application', loadBalancerTags: [{ key: 'aws:cloudformation:stack-name', value: 'TtobakLiveSttStack' }] },
    });
  });

  it('serves exactly /live-stt/ws through its own VPC origin with the pinned header', () => {
    const [[originId, vpcOrigin]] = of(on.resources, 'AWS::CloudFront::VpcOrigin');
    expect(vpcOrigin.Properties.VpcOriginEndpointConfig).toMatchObject({ HTTPPort: 80, OriginProtocolPolicy: 'http-only' });
    const config = cdn(on.resources);
    const paths = config.CacheBehaviors.filter((b: any) => b.PathPattern.includes('live-stt'));
    expect(paths).toHaveLength(1);
    const [b] = paths;
    expect(b).toMatchObject({
      PathPattern: '/live-stt/ws', ViewerProtocolPolicy: 'https-only', AllowedMethods: ['GET', 'HEAD'], Compress: false,
      CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // CACHING_DISABLED
    });
    const origin = config.Origins.find((o: any) => o.Id === b.TargetOriginId);
    expect(origin.VpcOriginConfig.VpcOriginId).toEqual({ 'Fn::GetAtt': [originId, 'Id'] });
    expect(origin.OriginCustomHeaders).toHaveLength(1);
    expect(origin.OriginCustomHeaders[0].HeaderName).toBe('x-origin-verify');
    const [[secretId]] = of(on.resources, 'AWS::SecretsManager::Secret');
    expect(origin.OriginCustomHeaders[0].HeaderValue).toEqual({
      'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: secretId }, `:SecretString:::${VERSION}}}`]],
    });
    const { CookiesConfig, QueryStringsConfig } = on.resources[b.OriginRequestPolicyId.Ref].Properties.OriginRequestPolicyConfig;
    expect([CookiesConfig.CookieBehavior, QueryStringsConfig.QueryStringBehavior]).toEqual(['none', 'none']);

    const code = on.resources[b.FunctionAssociations[0].FunctionARN['Fn::GetAtt'][0]].Properties.FunctionCode;
    const route = new Function('event', `${code}; return handler(event);`) as (e: unknown) => any;
    expect(route({ request: { uri: '/live-stt/ws' } })).toEqual({ uri: '/live-stt/ws' });
    expect(route({ request: { uri: '/live-stt//ws' } }).statusCode).toBe(404);
  });

  it('lets the API read the pool and run policies of that one group', () => {
    const own = statements(on.resources).filter((s: any) => /autoscaling|elasticloadbalancing/.test(JSON.stringify(s.Action)));
    expect(own).toHaveLength(2);
    expect(own[0]).toMatchObject({
      Action: ['autoscaling:DescribeAutoScalingGroups', 'elasticloadbalancing:DescribeTargetHealth'],
      Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': 'ap-northeast-2' } },
    });
    expect(own[1].Action).toBe('autoscaling:ExecutePolicy');
    expect(JSON.stringify(own[1].Resource)).toContain(':autoscaling:ap-northeast-2:111111111111:autoScalingGroup:*:autoScalingGroupName/ttobak-live-stt');
    expect(apiEnv(on.resources)).toMatchObject({
      WHISPER_GROUP: 'ttobak-live-stt', WHISPER_POLICY: 'ttobak-live-stt-wake', WHISPER_URL: 'wss://presentation.atomai.click/live-stt/ws',
    });
  });

  it('refuses unclear settings', () => {
    expect(() => synth({ liveWhisper: 'yes' })).toThrow(/liveWhisper/);
    expect(() => synth({ liveWhisperSecretVersion: 'latest' })).toThrow(/VersionId/);
  }, 60_000);
});
