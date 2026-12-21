import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchMacInstaller } from '../lib/mac-installer.js';
import { PlatformStack } from '../lib/platform-stack.js';

const CONTEXT = { userPoolId: 'ap-northeast-2_TEST', authDomain: 'example-auth' };

const outdirs: string[] = [];
afterAll(() => outdirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function synth(context: Record<string, string>, account?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'remarp-stack-'));
  outdirs.push(dir);
  const app = new App({ context, outdir: dir });
  // Silences CDK's "Bundling asset ..." progress line.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const stack = new PlatformStack(app, 'Test', { env: { account, region: 'ap-northeast-2' } });
    return { app, stack, template: Template.fromStack(stack) };
  } finally {
    stderr.mockRestore();
  }
}

type Statement = { Effect: string; Principal?: unknown; Action: string | string[]; Resource?: unknown; Condition?: unknown };
type Resource = { Type: string; Properties: Record<string, any> };

const actionsOf = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

let template: Template;
let resources: Record<string, Resource>;
let outdir: string;

beforeAll(() => {
  const r = synth(CONTEXT);
  template = r.template;
  resources = template.toJSON().Resources;
  outdir = r.app.outdir;
}, 180_000);

const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const onlyOne = (type: string) => {
  const found = ofType(type);
  expect(found).toHaveLength(1);
  return found[0];
};
const resource = (type: string, prefix: string) => {
  const found = ofType(type).filter(([id]) => id.startsWith(prefix));
  expect(found).toHaveLength(1);
  return found[0];
};
const deploymentTo = (prefix: string) => {
  const found = ofType('Custom::CDKBucketDeployment').filter(([, r]) => r.Properties.DestinationBucketKeyPrefix === prefix);
  expect(found).toHaveLength(1);
  return found[0][1];
};

describe('PlatformStack', () => {
  describe('phone relay', () => {
    const PROD = { ...CONTEXT, baseUrl: 'https://presentation.atomai.click', remoteRelay: 'true', remoteRelayStage: 'paths' };
    const DOMAIN = {
      productionCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789abc',
      remoteRelayOriginDomain: 'remarp-relay-origin.atomai.click',
      remoteRelayOriginCertificateId: '12345678-1234-1234-1234-123456789abc',
      remoteRelayOriginZoneId: 'Z0123456789ABCDEFGHIJ',
    };
    let relay: Template;
    let edge: Template;
    beforeAll(() => {
      relay = synth(PROD).template;
      edge = synth({ ...PROD, remoteRelayStage: 'urls' }).template;
    }, 360_000);
    const of = (t: Template, type: string) => Object.entries(t.toJSON().Resources as Record<string, Resource>).filter(([, r]) => r.Type === type);
    const fn = (t: Template, prefix: string) => of(t, 'AWS::Lambda::Function').filter(([id]) => id.startsWith(prefix)).map(([, r]) => r.Properties);
    const behavior = (t: Template, path: string) => {
      const [[, cdn]] = of(t, 'AWS::CloudFront::Distribution').filter(([id]) => id.startsWith('Cdn'));
      const cfg = cdn.Properties.DistributionConfig;
      const b = cfg.CacheBehaviors.find((x: { PathPattern: string }) => x.PathPattern === path);
      return { b, origin: cfg.Origins.find((o: { Id: string }) => o.Id === b.TargetOriginId), cfg };
    };

    it('caps the WebSocket relay and keeps the legacy page for phase 1', () => {
      relay.hasResourceProperties('AWS::ApiGatewayV2::Api', { ProtocolType: 'WEBSOCKET' });
      // The legacy execute-api page stays until phase 2; old QRs and sockets keep working.
      relay.hasResourceProperties('AWS::ApiGatewayV2::Api', { ProtocolType: 'HTTP' });
      relay.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /' });
      relay.hasResourceProperties('AWS::Lambda::Function', { ReservedConcurrentExecutions: 12 });
      relay.hasResourceProperties('AWS::DynamoDB::Table', {
        TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
      });
      for (const api of of(relay, 'AWS::ApiGatewayV2::Api')) expect(api[1].Properties.DisableExecuteApiEndpoint).toBeUndefined();
    });

    it('serves /relay/ from an IAM-auth Function URL behind OAC on the platform domain', () => {
      const { b, origin } = behavior(relay, '/relay/');
      expect(b.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad'); // CACHING_DISABLED
      expect(b.ViewerProtocolPolicy).toBe('https-only');
      expect(b.AllowedMethods).toEqual(['GET', 'HEAD']);
      expect(b.OriginRequestPolicyId).toBeUndefined();
      expect(b.FunctionAssociations).toHaveLength(1);
      expect(origin.OriginAccessControlId).toBeDefined();
      // Signed by OAC, and carrying the header the page checks once enforced.
      expect(origin.OriginCustomHeaders.map((h: { HeaderName: string }) => h.HeaderName)).toEqual(['x-remarp-edge']);
      expect(JSON.stringify(origin.OriginCustomHeaders[0].HeaderValue)).toMatch(/\{\{resolve:secretsmanager:/);
      const urls = of(relay, 'AWS::Lambda::Url').map(([, r]) => r.Properties);
      expect(urls).toHaveLength(2);
      for (const url of urls) expect(url.AuthType).toBe('AWS_IAM');
      const [[cdnId]] = of(relay, 'AWS::CloudFront::Distribution').filter(([id]) => id.startsWith('Cdn'));
      const perms = of(relay, 'AWS::Lambda::Permission').map(([, r]) => r.Properties)
        .filter(p => p.Principal === 'cloudfront.amazonaws.com');
      expect(perms).toHaveLength(4);
      for (const p of perms) expect(JSON.stringify(p.SourceArn)).toContain(JSON.stringify({ Ref: cdnId }));
    });

    it('routes /relay/ws to the WebSocket API with only the handshake headers and a secret reference', () => {
      const { b, origin } = behavior(relay, '/relay/ws');
      expect(b.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
      expect(b.ViewerProtocolPolicy).toBe('https-only');
      expect(b.AllowedMethods).toEqual(['GET', 'HEAD']);
      expect(b.Compress).toBe(false);
      expect(JSON.stringify(origin.DomainName)).toContain('execute-api');
      expect(origin.CustomOriginConfig).toMatchObject({ OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] });
      expect(origin.OriginCustomHeaders).toHaveLength(1);
      expect(origin.OriginCustomHeaders[0].HeaderName).toBe('x-remarp-edge');
      // A dynamic reference resolved by CloudFormation, never a literal in the template.
      expect(JSON.stringify(origin.OriginCustomHeaders[0].HeaderValue)).toMatch(/\{\{resolve:secretsmanager:/);
      const [[, policy]] = of(relay, 'AWS::CloudFront::OriginRequestPolicy').filter(([id]) => id.startsWith('RelaySocket'));
      const cfg = policy.Properties.OriginRequestPolicyConfig;
      expect(cfg.CookiesConfig.CookieBehavior).toBe('none');
      expect(cfg.QueryStringsConfig.QueryStringBehavior).toBe('none');
      expect(cfg.HeadersConfig.Headers.map((h: string) => h.toLowerCase()).sort()).toEqual([
        'origin', 'sec-websocket-accept', 'sec-websocket-extensions', 'sec-websocket-key', 'sec-websocket-protocol', 'sec-websocket-version',
      ]);
      relay.hasResourceProperties('AWS::SecretsManager::Secret', {
        GenerateSecretString: Match.objectLike({ PasswordLength: 64, ExcludePunctuation: true }),
      });
      const [relayFn] = fn(relay, 'RemoteRelay');
      expect(relayFn.Environment.Variables.REMOTE_EDGE_ENFORCE).toBe('false');
      expect(JSON.stringify(relayFn.Environment.Variables)).not.toContain('resolve:secretsmanager');
    });

    it('rewrites only the exact relay paths at the edge', async () => {
      const code = (t: Template, prefix: string) => of(t, 'AWS::CloudFront::Function').find(([id]) => id.startsWith(prefix))![1].Properties.FunctionCode as string;
      const run = (source: string, uri: string) => new Function(source + '; return handler;')()({ request: { uri } });
      const socketRoute = code(relay, 'RelaySocketRoute');
      expect(run(socketRoute, '/relay/ws')).toEqual({ uri: '/live' });
      for (const uri of ['/relay/ws/', '/relay/%77s', '/relay//ws']) expect(run(socketRoute, uri).statusCode).toBe(404);
      const pageRoute = code(relay, 'RelayPageRoute');
      expect(run(pageRoute, '/relay/')).toEqual({ uri: '/' });
      expect(run(pageRoute, '/relay/index.html').statusCode).toBe(404);
    });

    it('phase 1a keeps the execute-api URLs; phase 1b hands out the CloudFront paths', () => {
      const env = (t: Template, prefix: string) => fn(t, prefix)[0].Environment.Variables;
      for (const name of ['Api', 'RemoteRelay']) {
        expect(JSON.stringify(env(relay, name).REMOTE_WS)).toContain('execute-api');
        expect(env(edge, name).REMOTE_WS).toBe('wss://presentation.atomai.click/relay/ws');
        expect(env(edge, name).REMOTE_PHONE).toBe('https://presentation.atomai.click/relay/');
        // Management calls never go through CloudFront.
        expect(JSON.stringify(env(edge, name).REMOTE_CALLBACK)).toContain('execute-api');
      }
      expect(env(edge, 'RemotePage').REMOTE_WS).toBe('wss://presentation.atomai.click/relay/ws');
      const origins = JSON.stringify(env(edge, 'RemoteRelay').REMOTE_ORIGINS);
      expect(origins).toContain('https://presentation.atomai.click ');
      expect(origins).toContain('RemotePhone');
    });

    describe('phase 2: custom domain origin, enforcement, closed default endpoints', () => {
      let domain: Template;
      let enforced: Template;
      let closed: Template;
      beforeAll(() => {
        domain = synth({ ...PROD, ...DOMAIN, remoteRelayStage: 'urls' }).template;
        enforced = synth({ ...PROD, ...DOMAIN, remoteRelayStage: 'enforce' }).template;
        closed = synth({ ...PROD, ...DOMAIN, remoteRelayStage: 'closed' }).template;
      }, 540_000);
      const changed = (a: Template, b: Template) => {
        const before = a.toJSON().Resources, after = b.toJSON().Resources;
        return [...new Set([...Object.keys(before), ...Object.keys(after)])]
          .filter(id => JSON.stringify(before[id]) !== JSON.stringify(after[id])).sort();
      };

      it('2a-1: moves the CloudFront origin and PostToConnection to the custom domain, still soft', () => {
        domain.hasResourceProperties('AWS::ApiGatewayV2::DomainName', {
          DomainName: 'remarp-relay-origin.atomai.click',
          DomainNameConfigurations: [{
            CertificateArn: Match.anyValue(), EndpointType: 'REGIONAL', SecurityPolicy: 'TLS_1_2',
          }],
        });
        // The ARN comes from the stack's own account and region plus the committed certificate ID.
        const [[, name]] = of(domain, 'AWS::ApiGatewayV2::DomainName');
        expect(JSON.stringify(name.Properties.DomainNameConfigurations[0].CertificateArn))
          .toMatch(new RegExp(`"arn:aws:acm:ap-northeast-2:",\\{"Ref":"AWS::AccountId"\\},":certificate/${DOMAIN.remoteRelayOriginCertificateId}"`));
        domain.hasResourceProperties('AWS::ApiGatewayV2::ApiMapping', { ApiMappingKey: 'live', Stage: Match.anyValue() });
        domain.hasResourceProperties('AWS::Route53::RecordSet', {
          Name: 'remarp-relay-origin.atomai.click.', Type: 'A', HostedZoneId: DOMAIN.remoteRelayOriginZoneId,
          AliasTarget: Match.objectLike({ DNSName: Match.anyValue() }),
        });
        // Existing ACM certificate only, no new one.
        expect(of(domain, 'AWS::CertificateManager::Certificate')).toHaveLength(0);
        const { origin, b } = behavior(domain, '/relay/ws');
        expect(origin.DomainName).toBe('remarp-relay-origin.atomai.click');
        expect(origin.OriginCustomHeaders[0].HeaderName).toBe('x-remarp-edge');
        // The mapping key keeps /live, so the edge function stays as it is.
        expect(b.FunctionAssociations).toEqual(behavior(edge, '/relay/ws').b.FunctionAssociations);
        for (const name of ['Api', 'RemoteRelay']) {
          const vars = fn(domain, name)[0].Environment.Variables;
          expect(vars.REMOTE_CALLBACK).toBe('https://remarp-relay-origin.atomai.click/live');
          expect(vars.REMOTE_WS).toBe('wss://presentation.atomai.click/relay/ws');
        }
        for (const name of ['RemoteRelay', 'RemotePage']) expect(fn(domain, name)[0].Environment.Variables.REMOTE_EDGE_ENFORCE).toBe('false');
        // CloudFront and the Lambdas wait for the mapping and the DNS record.
        const resources = domain.toJSON().Resources as Record<string, Resource & { DependsOn?: string[] }>;
        const ids = (prefix: string) => Object.keys(resources).filter(id => id.startsWith(prefix));
        const [mapping] = ids('RemoteOriginMapping'), [record] = ids('RemoteOriginRecord');
        const waiting = [...ids('Cdn'), ...ids('RemoteRelay'), ...ids('Api')]
          .filter(i => ['AWS::CloudFront::Distribution', 'AWS::Lambda::Function'].includes(resources[i].Type));
        expect(waiting.map(i => resources[i].Type).sort()).toEqual(['AWS::CloudFront::Distribution', 'AWS::Lambda::Function', 'AWS::Lambda::Function']);
        for (const id of waiting) expect(resources[id].DependsOn).toEqual(expect.arrayContaining([mapping, record]));
        // Nothing else under them (OACs, permissions, roles) gains a dependency.
        const others = Object.keys(resources).filter(id => !waiting.includes(id) && (resources[id].DependsOn ?? []).includes(mapping));
        expect(others).toEqual([]);
        for (const api of of(domain, 'AWS::ApiGatewayV2::Api')) expect(api[1].Properties.DisableExecuteApiEndpoint).toBeUndefined();
      });

      it('2a-2: enforcement changes only the relay and page environments', () => {
        for (const name of ['RemoteRelay', 'RemotePage']) expect(fn(enforced, name)[0].Environment.Variables.REMOTE_EDGE_ENFORCE).toBe('true');
        const [vars] = fn(enforced, 'RemoteRelay').map(f => f.Environment.Variables);
        expect(vars.REMOTE_ORIGINS).toBe('https://presentation.atomai.click');
        expect(fn(enforced, 'Api')[0].Environment.Variables.REMOTE_WS).toBe('wss://presentation.atomai.click/relay/ws');
        // CloudFront already sends the header everywhere: no distribution change races the flip.
        const ids = changed(domain, enforced);
        expect(ids.map(id => enforced.toJSON().Resources[id].Type)).toEqual(['AWS::Lambda::Function', 'AWS::Lambda::Function']);
        expect(ids.every(id => /^Remote(Relay|Page)/.test(id))).toBe(true);
        expect(() => synth({ ...PROD, remoteRelayStage: 'enforce' })).toThrow(/requires remoteRelayOriginDomain/);
      });

      it('2b: closed turns off both execute-api endpoints and nothing else', () => {
        const apis = of(closed, 'AWS::ApiGatewayV2::Api');
        expect(apis).toHaveLength(2);
        for (const [, api] of apis) expect(api.Properties.DisableExecuteApiEndpoint).toBe(true);
        const ids = changed(enforced, closed);
        expect(ids.map(id => closed.toJSON().Resources[id].Type)).toEqual(['AWS::ApiGatewayV2::Api', 'AWS::ApiGatewayV2::Api']);
        for (const name of ['RemoteRelay', 'RemotePage']) expect(fn(closed, name)[0].Environment.Variables.REMOTE_EDGE_ENFORCE).toBe('true');
        expect(() => synth({ ...PROD, remoteRelayStage: 'closed' })).toThrow(/requires remoteRelayOriginDomain/);
      });

      it('validates the origin domain context', () => {
        const at = (extra: Record<string, string>) => () => synth({ ...PROD, ...DOMAIN, remoteRelayStage: 'urls', ...extra });
        const { remoteRelayOriginCertificateId: _c, ...noCert } = DOMAIN;
        expect(() => synth({ ...PROD, ...noCert, remoteRelayStage: 'urls' })).toThrow(/"remoteRelayOriginCertificateId".*in cdk\.json/);
        const { remoteRelayOriginZoneId: _z, ...noZone } = DOMAIN;
        expect(() => synth({ ...PROD, ...noZone, remoteRelayStage: 'urls' })).toThrow(/"remoteRelayOriginZoneId".*in cdk\.json/);
        expect(at({ remoteRelayOriginCertificateId: 'arn:aws:acm:ap-northeast-2:123456789012:certificate/12345678-1234-1234-1234-123456789abc' }))
          .toThrow(/not an ARN/);
        // The first draft's flag is accepted only when it names the committed certificate.
        const draftArn = `arn:aws:acm:ap-northeast-2:123456789012:certificate/${DOMAIN.remoteRelayOriginCertificateId}`;
        expect(at({ remoteRelayOriginCertificateArn: draftArn.replace('12345678-', '87654321-') })).toThrow(/conflicts with remoteRelayOriginCertificateId/);
        expect(at({ remoteRelayOriginCertificateArn: draftArn.replace('ap-northeast-2', 'us-east-1') })).toThrow(/conflicts/);
        expect(() => synth({ ...PROD, ...DOMAIN, remoteRelayStage: 'urls', remoteRelayOriginCertificateArn: draftArn }, '210987654321'))
          .toThrow(/conflicts/);
        expect(at({ remoteRelayOriginZoneId: 'zone' })).toThrow(/hosted zone ID/);
        expect(at({ remoteRelayOriginDomain: 'presentation.atomai.click' })).toThrow(/differ from the platform host/);
        for (const bad of ['atomai.click', 'Relay.atomai.click', 'relay.atomai.click/x', 'https://relay.atomai.click']) {
          expect(at({ remoteRelayOriginDomain: bad })).toThrow(/remoteRelayOriginDomain/);
        }
        // Another stack in the account ignores the committed production name and stays soft.
        const { productionCertificateArn: _p, ...elsewhere } = DOMAIN;
        const staging = synth({ ...PROD, ...elsewhere, remoteRelayStage: 'urls' }).template;
        expect(of(staging, 'AWS::ApiGatewayV2::DomainName')).toHaveLength(0);
        expect(JSON.stringify(behavior(staging, '/relay/ws').origin.DomainName)).toContain('execute-api');
        expect(() => synth({ ...PROD, ...elsewhere, remoteRelayStage: 'enforce' })).toThrow(/only the production alias/);
      }, 180_000);

      it('opens no network path and creates no VPC', () => {
        for (const t of [domain, closed]) {
          expect(JSON.stringify(t.toJSON())).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
          for (const type of ['AWS::EC2::VPC', 'AWS::EC2::SecurityGroup', 'AWS::ElasticLoadBalancingV2::LoadBalancer']) {
            expect(of(t, type)).toHaveLength(0);
          }
        }
      });
    });

    it('takes the rollout step only from a known remoteRelayStage, committed in cdk.json', () => {
      const committed = JSON.parse(readFileSync(new URL('../cdk.json', import.meta.url), 'utf8')).context;
      expect(committed.remoteRelayStage).toBe('enforce');
      expect(committed.remoteRelayOriginDomain).toBe(DOMAIN.remoteRelayOriginDomain);
      // The existing production command (no relay-origin flags) gets everything from cdk.json.
      expect(Object.keys(committed).sort())
        .toEqual(['remoteRelayOriginCertificateId', 'remoteRelayOriginDomain', 'remoteRelayOriginZoneId', 'remoteRelayStage']);
      // No account ID in the public repository: only the certificate's ID is committed.
      expect(JSON.stringify(committed)).not.toMatch(/\d{12}|arn:/);
      const account = '123456789012';
      const fromFile = synth({ ...PROD, productionCertificateArn: DOMAIN.productionCertificateArn, ...committed }, account).template;
      fromFile.hasResourceProperties('AWS::ApiGatewayV2::DomainName', {
        DomainName: committed.remoteRelayOriginDomain,
        DomainNameConfigurations: [Match.objectLike({
          CertificateArn: `arn:aws:acm:ap-northeast-2:${account}:certificate/${committed.remoteRelayOriginCertificateId}`,
        })],
      });
      fromFile.hasResourceProperties('AWS::Route53::RecordSet', { HostedZoneId: committed.remoteRelayOriginZoneId });
      // A deploy script that already passes the first draft's flags with the same values gets the same template.
      const withFlags = synth({
        ...PROD, productionCertificateArn: DOMAIN.productionCertificateArn, ...committed,
        remoteRelayOriginCertificateArn: `arn:aws:acm:ap-northeast-2:${account}:certificate/${committed.remoteRelayOriginCertificateId}`,
        remoteRelayOriginZoneId: committed.remoteRelayOriginZoneId,
      }, account).template;
      const resources = (t: Template) => JSON.stringify(t.toJSON().Resources);
      expect(resources(withFlags)).toBe(resources(fromFile));
      const { remoteRelayStage: _, ...missing } = PROD;
      expect(() => synth(missing)).toThrow(/remoteRelayStage/);
      expect(() => synth({ ...PROD, remoteRelayStage: 'url' })).toThrow(/paths, urls, enforce, closed/);
      // The retired per-step flags fail loudly instead of being ignored.
      expect(() => synth({ ...PROD, remoteRelayEdgeUrls: 'true' })).toThrow(/replaced by remoteRelayStage/);
      expect(() => synth({ ...PROD, remoteRelayEnforceEdge: 'true' })).toThrow(/replaced by remoteRelayStage/);
      expect(() => synth({ ...PROD, remoteRelay: 'yes' })).toThrow(/true or false/);
    }, 180_000);

    it('pins the CloudFront header to a secret version only when one is committed', () => {
      const header = (t: Template) => JSON.stringify(behavior(t, '/relay/ws').origin.OriginCustomHeaders[0].HeaderValue);
      expect(header(relay)).toMatch(/:SecretString:::\}\}/);
      const version = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
      const pinned = synth({ ...PROD, remoteRelayEdgeSecretVersion: version }).template;
      expect(header(pinned)).toContain(`:SecretString:::${version}}}`);
      expect(() => synth({ ...PROD, remoteRelayEdgeSecretVersion: 'AWSCURRENT' })).toThrow(/VersionId/);
      // Only the distribution changes: CloudFormation re-resolves the header, nothing else moves.
      const before = relay.toJSON().Resources, after = pinned.toJSON().Resources;
      const changed = Object.keys(after).filter(id => JSON.stringify(before[id]) !== JSON.stringify(after[id]));
      expect(changed.every(id => id.startsWith('Cdn'))).toBe(true);
      expect(changed.some(id => after[id].Type === 'AWS::CloudFront::Distribution')).toBe(true);
    }, 180_000);

    it('opens no network path and creates no VPC', () => {
      const json = JSON.stringify(edge.toJSON());
      expect(json).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
      for (const type of ['AWS::EC2::VPC', 'AWS::EC2::SecurityGroup', 'AWS::ElasticLoadBalancingV2::LoadBalancer']) {
        expect(of(edge, type)).toHaveLength(0);
      }
    });
  });

  it('only attaches the production alias with an explicit CloudFront certificate', () => {
    const arn = 'arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789abc';
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: { Aliases: Match.absent() },
    });
    expect(() => synth({ ...CONTEXT, productionCertificateArn: arn.replace('us-east-1', 'ap-northeast-2') }))
      .toThrow(/us-east-1/);
    expect(() => synth({ ...CONTEXT, productionCertificateArn: arn, baseUrl: 'https://staging.example.com' }))
      .toThrow(/baseUrl/);
    // The alias must state the relay: dropping the flag would plan its deletion.
    expect(() => synth({ ...CONTEXT, productionCertificateArn: arn })).toThrow(/explicit remoteRelay/);
    const production = synth({ ...CONTEXT, productionCertificateArn: arn, remoteRelay: 'false' }).template;
    production.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        Aliases: ['presentation.atomai.click'],
        ViewerCertificate: { AcmCertificateArn: arn, SslSupportMethod: 'sni-only' },
      },
    });
    production.resourceCountIs('AWS::Route53::RecordSet', 0);
  }, 180_000);

  it('fails with a clear error when userPoolId context is missing', () => {
    expect(() => synth({ authDomain: 'example-auth' })).toThrow(/userPoolId/);
  });

  it('fails with a clear error when authDomain context is missing', () => {
    expect(() => synth({ userPoolId: 'ap-northeast-2_TEST' })).toThrow(/authDomain/);
  });

  it('creates no network, API Gateway or load balancer resources and no user pool', () => {
    const types = Object.values(resources).map((r) => r.Type);
    expect(types.filter((t) => /^AWS::(EC2|ApiGateway|ApiGatewayV2|ElasticLoadBalancing|ElasticLoadBalancingV2)::/.test(t))).toEqual([]);
    expect(types).not.toContain('AWS::Cognito::UserPool');
    expect(JSON.stringify(resources)).not.toContain('0.0.0.0/0');
  });

  it('blocks public access on the bucket and grants nobody an Allow to Principal *', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
      },
    });
    const statements = ofType('AWS::S3::BucketPolicy').flatMap(
      ([, r]) => r.Properties.PolicyDocument.Statement as Statement[],
    );
    expect(statements.length).toBeGreaterThan(0);
    const isStar = (p: unknown) => p === '*' || (typeof p === 'object' && p !== null && (p as { AWS?: unknown }).AWS === '*');
    expect(statements.filter((s) => s.Effect === 'Allow' && isStar(s.Principal))).toEqual([]);
    // enforceSSL
    expect(statements.some((s) => s.Effect === 'Deny' && isStar(s.Principal))).toBe(true);
    // OAC READ+LIST, so missing keys are 404 rather than 403
    const cf = statements.filter((s) => s.Effect === 'Allow' && JSON.stringify(s.Principal).includes('cloudfront.amazonaws.com'));
    expect(cf.flatMap(actionsOf)).toEqual(expect.arrayContaining(['s3:GetObject', 's3:ListBucket']));
    // Only this distribution may read through OAC.
    const [distId] = resource('AWS::CloudFront::Distribution', 'Cdn');
    for (const s of cf as (Statement & { Condition?: Record<string, Record<string, unknown>> })[]) {
      const equals = Object.entries(s.Condition?.StringEquals ?? {});
      const sourceArn = equals.filter(([k]) => k.toLowerCase() === 'aws:sourcearn').map(([, v]) => v);
      expect(sourceArn).toHaveLength(1);
      const isWeb = JSON.stringify(s.Resource).includes('WebAssets');
      const expected = isWeb ? resource('AWS::CloudFront::Distribution', 'Web')[0] : distId;
      expect(JSON.stringify(sourceArn[0])).toContain(JSON.stringify({ Ref: expected }));
    }
  });

  it('exposes the API only through an IAM-auth Function URL behind CloudFront OAC', () => {
    const [, url] = onlyOne('AWS::Lambda::Url');
    expect(url.Properties.AuthType).toBe('AWS_IAM');
    const [distId] = resource('AWS::CloudFront::Distribution', 'Cdn');
    const perms = ofType('AWS::Lambda::Permission').map(([, r]) => r.Properties);
    expect(perms.length).toBeGreaterThan(0);
    for (const p of perms) {
      expect(p.Principal).toBe('cloudfront.amazonaws.com');
      expect(JSON.stringify(p.SourceArn)).toContain(distId);
    }
    // Function URL + OAC needs both actions; InvokeFunction only through the URL.
    expect(perms.map((p) => p.Action).sort()).toEqual(['lambda:InvokeFunction', 'lambda:InvokeFunctionUrl']);
    for (const p of perms) {
      expect(JSON.stringify(p.SourceArn)).toContain(JSON.stringify({ Ref: distId }));
      if (p.Action === 'lambda:InvokeFunction') expect(p.InvokedViaFunctionUrl).toBe(true);
    }
    const oacTypes = ofType('AWS::CloudFront::OriginAccessControl').map(
      ([, r]) => r.Properties.OriginAccessControlConfig.OriginAccessControlOriginType,
    );
    expect(oacTypes.sort()).toEqual(['lambda', 's3', 's3']);
  });

  it('routes /api/* to the Function URL uncached, forwarding only the API headers', () => {
    const [, dist] = resource('AWS::CloudFront::Distribution', 'Cdn');
    const cfg = dist.Properties.DistributionConfig;
    const api = cfg.CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern === '/api/*');
    expect(api.AllowedMethods).toHaveLength(7);
    expect(api.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad'); // CACHING_DISABLED
    expect(api.FunctionAssociations).toBeUndefined();
    expect(api.ViewerProtocolPolicy).not.toBe('allow-all');
    const apiOrigin = cfg.Origins.find((o: { Id: string }) => o.Id === api.TargetOriginId);
    expect(apiOrigin.OriginAccessControlId).toBeDefined();
    expect(apiOrigin.CustomOriginConfig.OriginReadTimeout).toBe(60);

    const [orpId, orp] = onlyOne('AWS::CloudFront::OriginRequestPolicy');
    expect(api.OriginRequestPolicyId).toEqual({ Ref: orpId });
    const orpCfg = orp.Properties.OriginRequestPolicyConfig;
    expect(orpCfg.QueryStringsConfig.QueryStringBehavior).toBe('all');
    expect(orpCfg.HeadersConfig.HeaderBehavior).toBe('whitelist');
    const headers = (orpCfg.HeadersConfig.Headers as string[]).map((h) => h.toLowerCase()).sort();
    expect(headers).toEqual(['content-type', 'x-remarp-token']);
  });

  it('never lists x-amz-content-sha256 in any origin request policy', () => {
    const policies = ofType('AWS::CloudFront::OriginRequestPolicy');
    expect(policies.length).toBeGreaterThan(0);
    for (const [, orp] of policies) {
      const headers: string[] = orp.Properties.OriginRequestPolicyConfig.HeadersConfig.Headers ?? [];
      expect(headers.map((h) => h.toLowerCase())).not.toContain('x-amz-content-sha256');
    }
  });

  it('runs the router on the default behavior with the KVS id substituted', () => {
    const [kvsId] = onlyOne('AWS::CloudFront::KeyValueStore');
    const [fnId, fn] = resource('AWS::CloudFront::Function', 'Router');
    expect(fn.Properties.FunctionConfig.Runtime).toBe('cloudfront-js-2.0');
    expect(JSON.stringify(fn.Properties.FunctionConfig.KeyValueStoreAssociations)).toContain(kvsId);
    const code = JSON.stringify(fn.Properties.FunctionCode);
    expect(code).not.toContain('__KVS_ID__');
    expect(code).toContain(JSON.stringify({ 'Fn::GetAtt': [kvsId, 'Id'] }));

    const cfg = resource('AWS::CloudFront::Distribution', 'Cdn')[1].Properties.DistributionConfig;
    const def = cfg.DefaultCacheBehavior;
    expect(def.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(cfg.DefaultRootObject).toBe('index.html');
    expect(def.FunctionAssociations).toEqual([
      { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': [fnId, 'FunctionARN'] } },
    ]);
  });

  it('serves 404s from /hub/404.html through a behavior the router never rewrites', () => {
    const cfg = resource('AWS::CloudFront::Distribution', 'Cdn')[1].Properties.DistributionConfig;
    expect(cfg.CustomErrorResponses).toEqual([
      expect.objectContaining({ ErrorCode: 404, ResponseCode: 404, ResponsePagePath: '/hub/404.html' }),
    ]);
    // Not cached: the distribution-wide error response also covers /api/* (R30).
    expect(cfg.CustomErrorResponses[0].ErrorCachingMinTTL).toBe(0);
    const page = cfg.CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern === '/hub/404.html');
    expect(page.TargetOriginId).toBe(cfg.DefaultCacheBehavior.TargetOriginId);
    expect(page.FunctionAssociations).toBeUndefined();
    expect(page.ViewerProtocolPolicy).toBe('redirect-to-https');
  });

  it('seeds the KVS with the meta keys', () => {
    const [, kvs] = onlyOne('AWS::CloudFront::KeyValueStore');
    expect(kvs.Properties.ImportSource.SourceType).toBe('S3');
    const seed = JSON.parse(readFileSync(new URL('../lib/edge/kvs-seed.json', import.meta.url), 'utf8'));
    expect(seed.data).toEqual(
      ['config.json', 'sitemap.xml', 'robots.txt', 'catalog.json'].map((key) => ({ key, value: 'm' })),
    );
  });

  it('adds the remarp-app client to the imported pool', () => {
    template.resourceCountIs('AWS::Cognito::UserPoolClient', 2);
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      UserPoolId: 'ap-northeast-2_TEST',
      ClientName: 'remarp-app',
      GenerateSecret: false,
      CallbackURLs: ['remarp://auth/callback'],
      LogoutURLs: ['remarp://auth/signout'],
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: Match.arrayEquals(['openid', 'email', 'profile']),
      SupportedIdentityProviders: ['COGNITO'],
      ExplicitAuthFlows: Match.arrayWith(['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH']),
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      ReadAttributes: Match.arrayEquals(['email', 'name']),
      WriteAttributes: Match.arrayEquals(['email', 'name']),
    });
    const [clientId] = resource('AWS::Cognito::UserPoolClient', 'PoolRemarpApp');
    template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UserPoolId: 'ap-northeast-2_TEST',
      ClientId: { Ref: clientId },
      UseCognitoProvidedValues: true,
    });
  });

  it('creates encrypted, PITR-enabled, retained tables with the keys the API uses', () => {
    const tables = ofType('AWS::DynamoDB::Table');
    expect(tables).toHaveLength(4);
    for (const [, t] of tables) {
      expect((t as Resource & { DeletionPolicy?: string }).DeletionPolicy).toBe('Retain');
      expect(t.Properties.TableName).toBeUndefined();
      expect(t.Properties.SSESpecification).toEqual({ SSEEnabled: true });
      expect(t.Properties.PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    }
    const schemas = tables.map(([, t]) => JSON.stringify(t.Properties.KeySchema)).sort();
    expect(schemas).toEqual(
      [
        [{ AttributeName: 'slug', KeyType: 'HASH' }],
        [{ AttributeName: 'customer', KeyType: 'HASH' }],
        [{ AttributeName: 'ownerSub', KeyType: 'HASH' }, { AttributeName: 'slug', KeyType: 'RANGE' }],
        [
          { AttributeName: 'slug', KeyType: 'HASH' },
          { AttributeName: 'rev', KeyType: 'RANGE' },
        ],
      ]
        .map((s) => JSON.stringify(s))
        .sort(),
    );
  });

  it('configures the API Lambda with the env the handler reads', () => {
    const [, url] = onlyOne('AWS::Lambda::Url');
    const fnId = url.Properties.TargetFunctionArn['Fn::GetAtt'][0];
    const p = resources[fnId].Properties;
    expect(p.Runtime).toBe('nodejs22.x');
    expect(p.Architectures).toEqual(['arm64']);
    expect(p.MemorySize).toBe(1024);
    expect(p.Timeout).toBe(55);
    expect(p.VpcConfig).toBeUndefined();
    const env = p.Environment.Variables;
    expect(Object.keys(env).sort()).toEqual(
      ['BASE_URL', 'BUCKET', 'CLIENT_ID', 'WEB_CLIENT_ID', 'TABLE_DRAFTS', 'KVS_ARN', 'TABLE_DECKS', 'TABLE_VERSIONS', 'USER_POOL_ID',
        'TABLE_CUSTOMER_SECRETS', 'CUSTOMER_KEY_ID', 'PASSWORD_VIEW_DENY'].sort(),
    );
    expect(env.USER_POOL_ID).toBe('ap-northeast-2_TEST');
    expect(env.BASE_URL).toBe('https://presentation.atomai.click');
    expect(env.PASSWORD_VIEW_DENY).toBe('demo@atomai.click,d4a80dfc-5071-7081-26ba-fa037d655bdd');
    // A distribution reference here would be a dependency cycle (R6).
    expect(JSON.stringify(env)).not.toContain('Distribution');
  });

  it('takes the password view deny list from context and refuses a malformed one', () => {
    const sub = '0a1b2c3d-1111-4222-8333-444455556666';
    const { template: t } = synth({ ...CONTEXT, passwordViewDeny: 'demo@atomai.click,' + sub });
    t.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ PASSWORD_VIEW_DENY: 'demo@atomai.click,' + sub }) },
    });
    expect(() => synth({ ...CONTEXT, passwordViewDeny: 'demo' })).toThrow(/neither an email nor a Cognito sub/);
    const emailOnly = synth({ ...CONTEXT, passwordViewDeny: 'guest@x.io' });
    Annotations.fromStack(emailOnly.stack).hasWarning('*', Match.stringLikeRegexp('no Cognito sub'));
    Annotations.fromStack(synth(CONTEXT).stack).hasNoWarning('*', Match.stringLikeRegexp('no Cognito sub'));
  }, 180_000);

  it('passes PUBLISHER_GROUP and baseUrl from context', () => {
    const { template: t } = synth({ ...CONTEXT, publisherGroup: 'publishers', baseUrl: 'https://example.test' });
    t.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ PUBLISHER_GROUP: 'publishers', BASE_URL: 'https://example.test' }) },
    });
  }, 180_000);

  const env = (fnId: string) => resources[fnId].Properties.Environment.Variables;

  it('grants the API role the S3, DynamoDB, KVS, KMS and ListUsers access it needs', () => {
    const [, url] = onlyOne('AWS::Lambda::Url');
    const fnId = url.Properties.TargetFunctionArn['Fn::GetAtt'][0];
    const roleId = resources[fnId].Properties.Role['Fn::GetAtt'][0];
    // Only the API role's policy: the BucketDeployment role also has bucket access.
    const statements = ofType('AWS::IAM::Policy')
      .filter(([, r]) => JSON.stringify(r.Properties.Roles) === JSON.stringify([{ Ref: roleId }]))
      .flatMap(([, r]) => r.Properties.PolicyDocument.Statement as Statement[]);
    const actions = statements.flatMap(actionsOf);
    for (const a of ['s3:GetObject*', 's3:PutObject', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem']) {
      expect(actions).toContain(a);
    }
    expect(actions.filter((a) => a.startsWith('s3:Delete'))).toEqual([]);
    // ListBucket on the bucket itself, so HeadObject on a missing blob is 404 rather than 403.
    const [bucketId] = resource('AWS::S3::Bucket', 'Content');
    const list = statements.find((s) => actionsOf(s).includes('s3:List*'));
    expect(list!.Resource).toEqual(expect.arrayContaining([{ 'Fn::GetAtt': [bucketId, 'Arn'] }]));
    const kvs = statements.find((s) => actionsOf(s).includes('cloudfront-keyvaluestore:PutKey'));
    expect(actionsOf(kvs!).sort()).toEqual([
      'cloudfront-keyvaluestore:DeleteKey',
      'cloudfront-keyvaluestore:DescribeKeyValueStore',
      'cloudfront-keyvaluestore:GetKey',
      'cloudfront-keyvaluestore:ListKeys',
      'cloudfront-keyvaluestore:PutKey',
    ]);
    const [kvsId] = onlyOne('AWS::CloudFront::KeyValueStore');
    expect(kvs!.Resource).toEqual({ 'Fn::GetAtt': [kvsId, 'Arn'] });
    const [keyId, key] = onlyOne('AWS::KMS::Key');
    expect(key.Properties.EnableKeyRotation).toBe(true);
    expect((key as Resource & { DeletionPolicy?: string }).DeletionPolicy).toBe('Retain');
    expect(env(fnId).CUSTOMER_KEY_ID).toEqual({ 'Fn::GetAtt': [keyId, 'Arn'] });
    const crypt = statements.filter((s) => actionsOf(s).some((a) => a.startsWith('kms:')));
    expect(crypt).toHaveLength(1);
    expect(actionsOf(crypt[0]).sort()).toEqual(['kms:Decrypt', 'kms:Encrypt']);
    expect(crypt[0].Resource).toEqual({ 'Fn::GetAtt': [keyId, 'Arn'] });
    expect(crypt[0].Condition).toEqual({ StringEquals: { 'kms:EncryptionContext:purpose': 'remarp-customer-password' } });
    const [secretsId] = resource('AWS::DynamoDB::Table', 'CustomerSecrets');
    expect(env(fnId).TABLE_CUSTOMER_SECRETS).toEqual({ Ref: secretsId });
    // Only the four calls customer-secrets.ts makes on the password copies.
    const onSecrets = statements.filter((s) => JSON.stringify(s.Resource).includes(`"${secretsId}"`));
    expect(onSecrets.flatMap(actionsOf).sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Scan']);
    const listUsers = statements.find((s) => actionsOf(s).includes('cognito-idp:ListUsers'));
    expect(JSON.stringify(listUsers!.Resource)).toContain('userpool/ap-northeast-2_TEST');
    expect(statements.filter((s) => s.Resource === '*')).toEqual([]);
  });

  it('publishes the client bootstrap through SSM, outputs and meta/config.json', () => {
    const params: Record<string, { Type: string; Value: unknown }> = Object.fromEntries(
      ofType('AWS::SSM::Parameter').map(([, r]) => [r.Properties.Name, r.Properties]),
    );
    expect(Object.keys(params).sort()).toEqual([
      '/remarp/api/base-url',
      '/remarp/auth/client-id',
      '/remarp/auth/domain',
      '/remarp/auth/user-pool-id',
    ]);
    for (const p of Object.values(params)) expect(p.Type).toBe('String');
    expect(params['/remarp/auth/user-pool-id'].Value).toBe('ap-northeast-2_TEST');
    expect(params['/remarp/auth/domain'].Value).toBe('example-auth.auth.ap-northeast-2.amazoncognito.com');
    const [distId] = resource('AWS::CloudFront::Distribution', 'Cdn');
    expect(JSON.stringify(params['/remarp/api/base-url'].Value)).toContain(distId);
    expect(JSON.stringify(params['/remarp/api/base-url'].Value)).toContain('https://');

    const outputs = template.toJSON().Outputs;
    expect(Object.keys(outputs)).toEqual(expect.arrayContaining(['BucketName', 'DistributionId']));

    const deploy = deploymentTo('meta');
    expect(deploy.Properties.Prune).toBe(false);
    expect(deploy.Properties.DestinationBucketKeyPrefix).toBe('meta');
    expect(deploy.Properties.SystemMetadata).toEqual(
      expect.objectContaining({ 'cache-control': 'public, max-age=300', 'content-type': 'application/json' }),
    );
  });

  it('deploys the customer pages to hub/ uncached, without pruning the imported hub', () => {
    const deploys = ofType('Custom::CDKBucketDeployment').filter(([id]) => !id.startsWith('WebFiles'));
    expect(deploys.map(([, r]) => r.Properties.DestinationBucketKeyPrefix).sort()).toEqual(['hub', 'meta']);
    // One shared provider: no new Lambda for the second deployment.
    expect(new Set(deploys.map(([, r]) => JSON.stringify(r.Properties.ServiceToken))).size).toBe(1);
    const deploy = deploymentTo('hub');
    expect(deploy.Properties.Prune).toBe(false);
    expect(deploy.Properties.SystemMetadata).toEqual({
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
    });
  });

  it('bundles the AWS SDK and the pure-JS SigV4A signer into the API asset', () => {
    const dirs = readdirSync(outdir).filter((d) => d.startsWith('asset.') && existsSync(join(outdir, d, 'index.js')));
    const bundles = dirs.map((d) => readFileSync(join(outdir, d, 'index.js'), 'utf8')).filter((s) => s.includes('KVS_ARN'));
    expect(bundles).toHaveLength(1);
    const bundle = bundles[0];
    // The signer registers itself with the SDK when edge-map.ts loads it.
    expect(bundle).toContain('// node_modules/@aws-sdk/signature-v4a/');
    expect(bundle).toContain('signatureV4aContainer.SignatureV4a = SignatureV4a');
    expect(bundle).toContain('// node_modules/@aws-sdk/client-cloudfront-keyvaluestore/');
    // No SDK module left external (the SDK's error messages quote require() calls, so match statements only).
    expect(bundle).not.toMatch(/(?:=|^)\s*require\(["']@aws-sdk\//m);
    expect(bundle).not.toContain('// node_modules/@aws-sdk/signature-v4-crt/');
  });
});

describe('isolated web publisher', () => {
  it('isolates only the fixed account shell and prevents other pages from framing it', () => {
    const cfg = resource('AWS::CloudFront::Distribution', 'Cdn')[1].Properties.DistributionConfig;
    const [id, policy] = resource('AWS::CloudFront::ResponseHeadersPolicy', 'PortalSecurity');
    const [route, fn] = resource('AWS::CloudFront::Function', 'PortalRoute');
    const headers = policy.Properties.ResponseHeadersPolicyConfig;
    expect(headers.SecurityHeadersConfig.FrameOptions.FrameOption).toBe('DENY');
    expect(headers.CustomHeadersConfig.Items).toEqual(expect.arrayContaining([
      { Header: 'Cross-Origin-Opener-Policy', Value: 'same-origin', Override: true },
      { Header: 'Cross-Origin-Embedder-Policy', Value: 'require-corp', Override: true },
    ]));
    const isolated = cfg.CacheBehaviors.filter((b: any) => b.ResponseHeadersPolicyId?.Ref === id);
    expect(isolated.map((b: any) => b.PathPattern).sort()).toEqual([
      '/hub/auth/', '/hub/customers/', '/hub/mine/', '/hub/signin/',
    ]);
    for (const behavior of isolated) {
      expect(behavior.FunctionAssociations).toEqual([
        { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': [route, 'FunctionARN'] } },
      ]);
    }
    const handler = new Function(fn.Properties.FunctionCode + '\nreturn handler;')();
    expect(handler({ request: { uri: '/hub/mine/' } }).uri).toBe('/hub/portal.html');
    expect(cfg.DefaultCacheBehavior.ResponseHeadersPolicyId).toBeUndefined();
  });

  it('keeps the private UI and API CORS isolated behind the public OAuth return path', () => {
    const [web, distribution] = resource('AWS::CloudFront::Distribution', 'Web');
    const [assets] = resource('AWS::S3::Bucket', 'WebAssets');
    const [api] = resource('AWS::CloudFront::Distribution', 'Cdn');
    const webConfig = distribution.Properties.DistributionConfig;
    expect(JSON.stringify(webConfig.Origins)).toContain(assets);
    expect(webConfig.Origins).toHaveLength(1);
    expect(webConfig.DefaultCacheBehavior.ResponseHeadersPolicyId).toBeDefined();
    const [, client] = resource('AWS::Cognito::UserPoolClient', 'PoolWebApp');
    for (const [, auth] of ofType('AWS::Cognito::UserPoolClient')) {
      expect(auth.Properties.IdTokenValidity).toBe(60);
      expect(auth.Properties.AccessTokenValidity).toBe(60);
      expect(auth.Properties.RefreshTokenValidity).toBe(43200);
    }
    expect(client.Properties.AllowedOAuthFlows).toEqual(['code']);
    expect(client.Properties.GenerateSecret).toBe(false);
    expect(client.Properties.CallbackURLs[0]).toBe('https://presentation.atomai.click/hub/auth/');
    expect(client.Properties.LogoutURLs[0]).toBe('https://presentation.atomai.click/');
    for (const [urls, path] of [
      [client.Properties.CallbackURLs, '/index.html'],
      [client.Properties.LogoutURLs, '/signed-out.html'],
    ]) {
      expect(urls).toHaveLength(2);
      expect(JSON.stringify(urls[1])).toContain(web);
      expect(JSON.stringify(urls[1])).toContain(path);
    }
    const [, security] = resource('AWS::CloudFront::ResponseHeadersPolicy', 'WebSecurity');
    expect(JSON.stringify(security)).toContain('frame-ancestors https://presentation.atomai.click;');
    const [, cors] = resource('AWS::CloudFront::ResponseHeadersPolicy', 'WebApiCors');
    const config = cors.Properties.ResponseHeadersPolicyConfig.CorsConfig;
    expect(config.AccessControlAllowOrigins.Items).toHaveLength(1);
    expect(JSON.stringify(config.AccessControlAllowOrigins)).toContain(web);
    expect(config.AccessControlAllowCredentials).toBe(false);
    const [, url] = onlyOne('AWS::Lambda::Url');
    const role = resources[url.Properties.TargetFunctionArn['Fn::GetAtt'][0]].Properties.Role['Fn::GetAtt'][0];
    const grants = ofType('AWS::IAM::Policy').filter(([, policy]) => JSON.stringify(policy.Properties.Roles).includes(role));
    expect(JSON.stringify(grants)).not.toContain(assets);
  });
});

describe('Mac installer', () => {
  const commit = 'a'.repeat(40);
  const bytes = Buffer.from('#!/bin/sh\n# harmless synthetic fixture\r\nexit 0');
  const digest = createHash('sha256').update(bytes).digest('hex');

  it('defaults to the router 404 and rejects incomplete pins before downloading', () => {
    expect(JSON.stringify(resources)).not.toContain('MacInstaller');
    const download = vi.spyOn(childProcess, 'execFileSync');
    try {
      for (const [ref, hash] of [['main', digest], [commit, ''], ['', digest], [commit, 'x'.repeat(64)]]) {
        expect(() => fetchMacInstaller(ref, hash)).toThrow(/macInstallerCommit/);
      }
      expect(download).not.toHaveBeenCalled();
      download.mockReturnValueOnce(bytes);
      expect(() => fetchMacInstaller(commit, '0'.repeat(64))).toThrow(/mismatch/);
      download.mockReturnValueOnce(Buffer.alloc(0));
      expect(() => fetchMacInstaller(commit, createHash('sha256').digest('hex'))).toThrow(/Empty/);
      download.mockImplementationOnce(() => { throw new Error('404'); });
      expect(() => fetchMacInstaller(commit, digest)).toThrow(/404/);
    } finally {
      download.mockRestore();
    }
  });

  it.each(['', 'true'])('keeps exact bytes on an isolated origin (disable staging: %s)', (disabled) => {
    const exec = childProcess.execFileSync;
    const download = vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, ...args: any[]) => {
      if (file === 'curl') return bytes;
      return exec(file, ...args);
    });
    try {
      const result = synth({
        ...CONTEXT, remoteRelay: 'true', remoteRelayStage: 'paths', macInstallerCommit: commit, macInstallerSha256: digest,
        'aws:cdk:disable-asset-staging': disabled,
      });
      expect(download).toHaveBeenCalledWith('curl', expect.arrayContaining([
        `https://raw.githubusercontent.com/Atom-oh/oh-my-cloud-skills/${commit}/tools/remarp-mac/scripts/install-personal.sh`,
      ]));
      const asset = readdirSync(result.app.outdir).map(d => join(result.app.outdir, d, 'install.sh')).find(existsSync);
      expect(readFileSync(asset!)).toEqual(bytes);
      const all = result.template.toJSON().Resources;
      const find = (prefix: string, type: string) =>
        all[Object.keys(all).find(k => k.startsWith(prefix) && all[k].Type === type)!];
      const upload = find('MacInstallerUpload', 'Custom::CDKBucketDeployment').Properties;
      expect(upload.DestinationBucketKeyPrefix).toBe(digest);
      expect(upload.DestinationBucketName.Ref).toMatch(/^MacInstallers/);
      expect(upload.SystemMetadata).toEqual({ 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
      const cdn = find('Cdn', 'AWS::CloudFront::Distribution');
      expect(cdn.DependsOn).toContainEqual(expect.stringMatching(/^MacInstallerUpload/));
      const config = cdn.Properties.DistributionConfig;
      const behavior = config.CacheBehaviors.find((b: any) => b.PathPattern === '/mac/install.sh');
      expect(behavior.CachePolicyId).toBe(config.CacheBehaviors.find((b: any) => b.PathPattern === '/api/*').CachePolicyId);
      expect(behavior.Compress).toBe(false);
      const headers = all[behavior.ResponseHeadersPolicyId.Ref].Properties.ResponseHeadersPolicyConfig;
      expect(headers.SecurityHeadersConfig.ContentTypeOptions.Override).toBe(true);
      const origin = config.Origins.find((o: any) => o.Id === behavior.TargetOriginId);
      expect(origin.OriginPath).toBe('/' + digest);
      expect(origin.DomainName['Fn::GetAtt'][0]).toBe(upload.DestinationBucketName.Ref);
      const guard = new Function(find('MacInstallerRoute', 'AWS::CloudFront::Function').Properties.FunctionCode + '\nreturn handler;')();
      expect(guard({ request: { uri: '/mac/install.sh' } }).uri).toBe('/install.sh');
      expect(guard({ request: { uri: '/deck/../mac/install.sh' } }).statusCode).toBe(404);
    } finally {
      download.mockRestore();
    }
  }, 180_000);
});
