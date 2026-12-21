import { fileURLToPath } from 'node:url';
import { ArnFormat, type CfnResource, Duration, SecretValue, Token, type Stack } from 'aws-cdk-lib';
import {
  ApiMapping, CfnApi, DomainName, EndpointType, HttpApi, HttpMethod, HttpStage, SecurityPolicy, WebSocketApi, WebSocketStage,
} from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { ApiGatewayv2DomainProperties } from 'aws-cdk-lib/aws-route53-targets';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { RegionInfo } from 'aws-cdk-lib/region-info';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** CloudFront paths on the platform domain. The router answers 404 for the rest of /relay. */
export const RELAY_PAGE_PATH = '/relay/';
export const RELAY_SOCKET_PATH = '/relay/ws';
/** CloudFront adds this origin header; the $connect handler compares it with the secret. */
export const EDGE_HEADER = 'x-remarp-edge';

/**
 * The rollout step, committed in cdk.json so a deploy cannot silently fall back.
 * - paths: CloudFront serves /relay/ and /relay/ws; rooms still get the execute-api URLs.
 * - urls: new rooms get the CloudFront URLs. Deploy only after `paths` is live.
 * - enforce: refuse sockets and page requests without the CloudFront header, and the legacy
 *   page origin. Requires the origin domain.
 * - closed: enforce, and turn off both execute-api default endpoints. Deploy only after
 *   `enforce` is live, in a window with no live rooms.
 */
export const RELAY_STAGES = ['paths', 'urls', 'enforce', 'closed'] as const;
export type RelayStage = typeof RELAY_STAGES[number];

export type RemoteOptions = {
  /** The platform's public origin, e.g. https://presentation.atomai.click. */
  baseUrl: string;
  stage: RelayStage;
  /** Secrets Manager VersionId CloudFront sends. Unset: the version current at first deploy. */
  edgeSecretVersion?: string;
  /**
   * API Gateway custom domain for the WebSocket API, used as the CloudFront origin and for
   * PostToConnection. It is a public regional endpoint: the header check, not the name,
   * keeps everything but CloudFront out.
   */
  originDomain?: OriginDomain;
};

export type OriginDomain = {
  /** e.g. remarp-relay-origin.atomai.click. The hosted zone is the name without its first label. */
  name: string;
  /**
   * ID (the UUID after `certificate/`) of an existing ACM certificate in the stack's account and
   * region that covers the name. The ARN is built from the stack, so no account ID is committed.
   */
  certificateId: string;
  /** Public hosted zone that gets the alias record. */
  zoneId: string;
};

function checkDomain(stack: Stack, base: URL, domain: OriginDomain) {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain.name) || domain.name.split('.').length < 3) {
    throw new Error('remoteRelayOriginDomain must be a lowercase host name below a hosted zone, e.g. relay.example.com');
  }
  if (domain.name === base.hostname) throw new Error('remoteRelayOriginDomain must differ from the platform host');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(domain.certificateId)) {
    throw new Error('remoteRelayOriginCertificateId must be the ID of an ACM certificate (the UUID after certificate/), not an ARN');
  }
  if (!/^Z[A-Z0-9]{5,31}$/.test(domain.zoneId)) throw new Error('remoteRelayOriginZoneId must be a Route 53 hosted zone ID');
}

export function addRemote(stack: Stack, api: NodejsFunction, options: RemoteOptions) {
  if (!RELAY_STAGES.includes(options.stage)) throw new Error(`remoteRelayStage must be one of ${RELAY_STAGES.join(', ')}`);
  if (options.edgeSecretVersion !== undefined && !/^[\w-]{32,64}$/.test(options.edgeSecretVersion)) {
    throw new Error('remoteRelayEdgeSecretVersion must be a Secrets Manager VersionId');
  }
  const edgeUrls = options.stage !== 'paths';
  const closed = options.stage === 'closed';
  const enforceEdge = options.stage === 'enforce' || closed;
  const base = new URL(options.baseUrl);
  const domain = options.originDomain;
  if (domain) checkDomain(stack, base, domain);
  // Disabling execute-api leaves only the custom domain, for CloudFront and PostToConnection.
  if (enforceEdge && !domain) throw new Error(`remoteRelayStage "${options.stage}" requires remoteRelayOriginDomain`);
  const table = new Table(stack, 'RemoteSessions', {
    partitionKey: { name: 'id', type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
    timeToLiveAttribute: 'expiresAt',
    maxReadRequestUnits: 500,
    maxWriteRequestUnits: 500,
  });
  const websocket = new WebSocketApi(stack, 'RemoteSocket');
  // WebSocketApi has no prop for it. The custom domain keeps working when this is set.
  if (closed) (websocket.node.defaultChild as CfnApi).disableExecuteApiEndpoint = true;
  const stage = new WebSocketStage(stack, 'RemoteLive', {
    webSocketApi: websocket, stageName: 'live', autoDeploy: true,
    throttle: { rateLimit: 100, burstLimit: 150 },
  });
  // The mapping key keeps the stage path, so /relay/ws still maps to /live and the
  // management endpoint is https://<domain>/live.
  const custom = domain && (() => {
    const name = new DomainName(stack, 'RemoteOriginDomain', {
      domainName: domain.name,
      // API Gateway regional domains need a certificate in the stack's own account and region.
      // A concrete region also fixes the partition, so the production template keeps a literal ARN.
      certificate: Certificate.fromCertificateArn(stack, 'RemoteOriginCertificate', stack.formatArn({
        partition: Token.isUnresolved(stack.region) ? undefined : RegionInfo.get(stack.region).partition,
        service: 'acm', resource: 'certificate', resourceName: domain.certificateId, arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
      })),
      endpointType: EndpointType.REGIONAL,
      securityPolicy: SecurityPolicy.TLS_1_2,
    });
    const mapping = new ApiMapping(stack, 'RemoteOriginMapping', {
      api: websocket, domainName: name, stage, apiMappingKey: stage.stageName,
    });
    const record = new ARecord(stack, 'RemoteOriginRecord', {
      zone: HostedZone.fromHostedZoneAttributes(stack, 'RemoteOriginZone', {
        hostedZoneId: domain.zoneId, zoneName: domain.name.slice(domain.name.indexOf('.') + 1),
      }),
      recordName: domain.name + '.',
      target: RecordTarget.fromAlias(new ApiGatewayv2DomainProperties(name.regionalDomainName, name.regionalHostedZoneId)),
    });
    // Only the distribution and function resources wait, not every resource under them.
    const ready = [mapping, record].map(c => c.node.defaultChild as CfnResource);
    const after = (c: { node: { defaultChild?: unknown } }) => ready.forEach(r => (c.node.defaultChild as CfnResource).addDependency(r));
    return { host: domain.name, callback: `https://${domain.name}/${stage.stageName}`, after };
  })();
  // Only CloudFront knows this value. It goes into the distribution as a dynamic reference.
  const edgeSecret = new Secret(stack, 'RemoteEdgeSecret', {
    description: 'Remarp relay: CloudFront origin header for the WebSocket API',
    generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
  });
  // Legacy phone page on its own execute-api origin. CloudFront never sends the header here, so
  // the page refuses it once enforced; `closed` turns the endpoint off.
  const phone = new HttpApi(stack, 'RemotePhone', { createDefaultStage: false, disableExecuteApiEndpoint: closed || undefined });
  new HttpStage(stack, 'RemotePhoneStage', {
    httpApi: phone, stageName: '$default', autoDeploy: true,
    throttle: { rateLimit: 10, burstLimit: 20 },
  });
  const edgePhone = base.origin + RELAY_PAGE_PATH;
  const edgeSocket = 'wss://' + base.host + RELAY_SOCKET_PATH;
  const phoneUrl = edgeUrls ? edgePhone : phone.apiEndpoint + '/';
  const socketUrl = edgeUrls ? edgeSocket : stage.url;
  const settings = {
    runtime: Runtime.NODEJS_22_X, architecture: Architecture.ARM_64,
    timeout: Duration.seconds(10), memorySize: 256,
    projectRoot: file('..'), depsLockFilePath: file('../package-lock.json'),
    bundling: { bundleAwsSDK: true, logLevel: LogLevel.WARNING },
  };
  // The page refuses requests without the CloudFront header once enforced (README, phase 2a).
  const edgeEnv = { REMOTE_EDGE_SECRET: edgeSecret.secretArn, REMOTE_EDGE_ENFORCE: String(enforceEdge) };
  const page = new NodejsFunction(stack, 'RemotePage', {
    ...settings, entry: file('../api/src/remote-page.ts'), handler: 'handler',
    environment: { REMOTE_WS: socketUrl, ...edgeEnv },
  });
  edgeSecret.grantRead(page);
  // CloudFront signs requests to this URL with OAC; nothing else can invoke it.
  const pageUrl = page.addFunctionUrl({ authType: FunctionUrlAuthType.AWS_IAM });
  phone.addRoutes({ path: '/', methods: [HttpMethod.GET], integration: new HttpLambdaIntegration('Page', page) });
  const relay = new NodejsFunction(stack, 'RemoteRelay', {
    ...settings, entry: file('../api/src/remote-socket.ts'), handler: 'handler',
    reservedConcurrentExecutions: 12,
    environment: {
      ...edgeEnv,
      // Browser origins allowed to open a socket. Native clients send none.
      REMOTE_ORIGINS: enforceEdge ? base.origin : `${base.origin} ${phone.apiEndpoint}`,
    },
  });
  edgeSecret.grantRead(relay);
  for (const fn of [api, relay]) {
    fn.addEnvironment('REMOTE_TABLE', table.tableName);
    fn.addEnvironment('REMOTE_WS', socketUrl);
    // PostToConnection uses the API's own endpoint: the custom domain once configured, since
    // phase 2b turns execute-api off. Never the public CloudFront URL.
    fn.addEnvironment('REMOTE_CALLBACK', custom ? custom.callback : stage.callbackUrl);
    custom?.after(fn);
    fn.addEnvironment('REMOTE_PHONE', phoneUrl);
    table.grantReadWriteData(fn);
    stage.grantManagementApiAccess(fn);
  }
  for (const route of ['$connect', '$disconnect', '$default']) {
    websocket.addRoute(route, { integration: new WebSocketLambdaIntegration('Relay', relay) });
  }

  /** Adds /relay/ and /relay/ws to the platform distribution. */
  return function attach(cdn: cloudfront.Distribution) {
    // CloudFront picks a behavior by normalized path but forwards the raw URI, so each
    // behavior accepts only its exact path. The socket path maps to the stage path.
    const exact = (id: string, path: string, target: string) => new cloudfront.Function(stack, id, {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`function handler(event) {
        if (event.request.uri !== '${path}') return { statusCode: 404, statusDescription: 'Not Found' };
        event.request.uri = '${target}';
        return event.request;
      }`),
    });
    // Only CloudFront can sign for the Function URL. The header lets the page refuse the
    // legacy execute-api route once enforced.
    const edgeHeader = () => ({ [EDGE_HEADER]: SecretValue.secretsManager(edgeSecret.secretArn, {
      versionId: options.edgeSecretVersion,
    }).unsafeUnwrap() });
    // Rotation changes the pinned version, so CloudFormation re-resolves the header (README).
    cdn.addBehavior(RELAY_PAGE_PATH, origins.FunctionUrlOrigin.withOriginAccessControl(pageUrl, { customHeaders: edgeHeader() }), {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
        function: exact('RelayPageRoute', RELAY_PAGE_PATH, '/') }],
    });
    custom?.after(cdn);
    cdn.addBehavior(RELAY_SOCKET_PATH, new origins.HttpOrigin(
      custom ? custom.host : `${websocket.apiId}.execute-api.${stack.region}.${stack.urlSuffix}`, {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
        customHeaders: edgeHeader(),
      }), {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      compress: false,
      // Only the upgrade handshake and Origin. No Host, cookies (rp_c_*) or query strings.
      originRequestPolicy: new cloudfront.OriginRequestPolicy(stack, 'RelaySocketRequestPolicy', {
        comment: 'Remarp relay WebSocket: handshake headers and Origin only',
        headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
          'Origin', 'Sec-WebSocket-Key', 'Sec-WebSocket-Version', 'Sec-WebSocket-Protocol',
          'Sec-WebSocket-Extensions', 'Sec-WebSocket-Accept'),
        cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
        queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
      }),
      functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
        function: exact('RelaySocketRoute', RELAY_SOCKET_PATH, '/' + stage.stageName) }],
    });
  };
}
