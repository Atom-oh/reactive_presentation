import { fileURLToPath } from 'node:url';
import { Duration, SecretValue, type Stack } from 'aws-cdk-lib';
import { HttpApi, HttpMethod, HttpStage, WebSocketApi, WebSocketStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, CfnPermission, FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Secret, type ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import { RelayService } from './relay-service.js';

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
 * - enforce: refuse sockets without the CloudFront header and the legacy page origin.
 */
export const RELAY_STAGES = ['paths', 'urls', 'enforce'] as const;
export type RelayStage = typeof RELAY_STAGES[number];

/**
 * Which backend serves /relay/ and /relay/ws, committed in cdk.json as `remoteRelayBackend`.
 * - gateway: API Gateway WebSocket API + RemoteRelay/RemotePage Lambdas (before the move).
 * - parallel: also build the internal ALB, the Fargate relay and the CloudFront VPC origin.
 *   CloudFront still sends /relay/* to API Gateway and the Function URL.
 * - alb: CloudFront sends /relay/* to the VPC origin. The gateway resources stay for rollback.
 * - alb-only: remove the WebSocket API, the phone HTTP API, both Lambdas and the Function URL.
 */
export const RELAY_BACKENDS = ['gateway', 'parallel', 'alb', 'alb-only'] as const;
export type RelayBackend = typeof RELAY_BACKENDS[number];

export type RemoteOptions = {
  /** The platform's public origin, e.g. https://presentation.atomai.click. */
  baseUrl: string;
  stage: RelayStage;
  backend: RelayBackend;
  /** Secrets Manager VersionId CloudFront sends. Unset: the version current at first deploy. */
  edgeSecretVersion?: string;
};

/**
 * SNS topic for the relay alarms, in the stack's own account and region. It is created once
 * outside this stack (README, Alarms), because its subscriber's address must not be in this
 * public repository. A constant, not a flag: no deploy can leave the alarm actions out.
 */
export const RELAY_ALARM_TOPIC = 'remarp-relay-alarms';

export function addRemote(stack: Stack, api: NodejsFunction, options: RemoteOptions) {
  if (!RELAY_STAGES.includes(options.stage)) throw new Error(`remoteRelayStage must be one of ${RELAY_STAGES.join(', ')}`);
  if (!RELAY_BACKENDS.includes(options.backend)) {
    throw new Error(`remoteRelayBackend must be one of ${RELAY_BACKENDS.join(', ')}`);
  }
  // The container serves only the CloudFront URLs. Rooms must already get them (stage urls).
  if (options.backend !== 'gateway' && options.stage === 'paths') {
    throw new Error(`remoteRelayBackend ${options.backend} requires remoteRelayStage urls or enforce`);
  }
  if (options.edgeSecretVersion !== undefined && !/^[\w-]{32,64}$/.test(options.edgeSecretVersion)) {
    throw new Error('remoteRelayEdgeSecretVersion must be a Secrets Manager VersionId');
  }
  const edgeUrls = options.stage !== 'paths';
  const enforceEdge = options.stage === 'enforce';
  const base = new URL(options.baseUrl);
  const table = new Table(stack, 'RemoteSessions', {
    partitionKey: { name: 'id', type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
    timeToLiveAttribute: 'expiresAt',
    maxReadRequestUnits: 500,
    maxWriteRequestUnits: 500,
  });
  // Only CloudFront knows this value. It goes into the distribution as a dynamic reference.
  const edgeSecret = new Secret(stack, 'RemoteEdgeSecret', {
    description: 'Remarp relay: CloudFront origin header for the WebSocket API',
    generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
  });
  const edgePhone = base.origin + RELAY_PAGE_PATH;
  const edgeSocket = 'wss://' + base.host + RELAY_SOCKET_PATH;
  const header = edgeHeader(edgeSecret, options.edgeSecretVersion);
  const gateway = options.backend === 'alb-only' ? undefined : addGateway(stack, api, table, edgeSecret, {
    edgeUrls, enforceEdge, base, edgePhone, edgeSocket,
  });
  if (!gateway) {
    api.addEnvironment('REMOTE_TABLE', table.tableName);
    api.addEnvironment('REMOTE_WS', edgeSocket);
    api.addEnvironment('REMOTE_PHONE', edgePhone);
    table.grantReadWriteData(api);
  }
  const service = options.backend === 'gateway' ? undefined : new RelayService(stack, 'RemoteRelayService', {
    table, edgeSecret, socketUrl: edgeSocket, allowedOrigins: base.origin,
    alarmTopicArn: stack.formatArn({ service: 'sns', resource: RELAY_ALARM_TOPIC }),
  });

  /** Adds /relay/ and /relay/ws to the platform distribution. */
  return function attach(cdn: cloudfront.Distribution) {
    // Permanent while both backends exist: a rollback to `parallel` must not wait for it.
    if (options.backend !== 'gateway') gateway?.keepPageAccess(cdn);
    if (options.backend === 'gateway' || options.backend === 'parallel') return gateway!.attach(cdn, header);
    addContainerBehaviors(stack, cdn, service!.origin(header));
  };
}

/** The CloudFront origin header, from the pinned secret version (README: rotation). */
export function edgeHeader(secret: ISecret, versionId?: string): Record<string, string> {
  // Rotation changes the pinned version, so CloudFormation re-resolves the header (README).
  return { [EDGE_HEADER]: SecretValue.secretsManager(secret.secretArn, { versionId }).unsafeUnwrap() };
}

// CloudFront picks a behavior by normalized path but forwards the raw URI, so each behavior
// accepts only its exact path, optionally rewritten for the origin.
export function exactPath(stack: Stack, id: string, path: string, target: string) {
  return new cloudfront.Function(stack, id, {
    runtime: cloudfront.FunctionRuntime.JS_2_0,
    code: cloudfront.FunctionCode.fromInline(`function handler(event) {
        if (event.request.uri !== '${path}') return { statusCode: 404, statusDescription: 'Not Found' };
        event.request.uri = '${target}';
        return event.request;
      }`),
  });
}

// Only the upgrade handshake and Origin. No Host, cookies (rp_c_*) or query strings.
export function socketRequestPolicy(stack: Stack, id: string, ...extra: string[]) {
  return new cloudfront.OriginRequestPolicy(stack, id, {
    comment: 'Remarp relay WebSocket: handshake headers and Origin only',
    headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
      'Origin', 'Sec-WebSocket-Key', 'Sec-WebSocket-Version', 'Sec-WebSocket-Protocol',
      'Sec-WebSocket-Extensions', 'Sec-WebSocket-Accept', ...extra),
    cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
    queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
  });
}

/**
 * /relay/ and /relay/ws on the VPC origin (internal ALB). The container serves both raw paths,
 * so the viewer functions only refuse every other URI. Shared with the temporary test stack.
 *
 * The functions and the policy have their own IDs, never the gateway's. CloudFront applies an
 * updated function to every behavior at once, before the distribution gets its new origin, so a
 * shared function would send new sockets to a path the old origin does not serve. With separate
 * IDs CloudFormation creates the new ones, switches the distribution, then deletes the old ones.
 */
export function addContainerBehaviors(stack: Stack, cdn: cloudfront.Distribution, origin: cloudfront.IOrigin) {
  cdn.addBehavior(RELAY_PAGE_PATH, origin, {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
    allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      function: exactPath(stack, 'RelayAlbPageRoute', RELAY_PAGE_PATH, RELAY_PAGE_PATH) }],
  });
  cdn.addBehavior(RELAY_SOCKET_PATH, origin, {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
    allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    compress: false,
    // The container limits sockets without a login per viewer address.
    originRequestPolicy: socketRequestPolicy(stack, 'RelayAlbSocketRequestPolicy', 'CloudFront-Viewer-Address'),
    functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      function: exactPath(stack, 'RelayAlbSocketRoute', RELAY_SOCKET_PATH, RELAY_SOCKET_PATH) }],
  });
}

/**
 * /relay/ and /relay/ws on the API Gateway relay, rewritten to its page and stage paths. Shared
 * with the temporary test stack, which puts a stand-in behind these origins.
 */
export function addGatewayBehaviors(stack: Stack, cdn: cloudfront.Distribution, page: cloudfront.IOrigin, socket: cloudfront.IOrigin, stagePath: string) {
  cdn.addBehavior(RELAY_PAGE_PATH, page, {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
    allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      function: exactPath(stack, 'RelayPageRoute', RELAY_PAGE_PATH, '/') }],
  });
  cdn.addBehavior(RELAY_SOCKET_PATH, socket, {
    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
    allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
    compress: false,
    originRequestPolicy: socketRequestPolicy(stack, 'RelaySocketRequestPolicy'),
    functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      function: exactPath(stack, 'RelaySocketRoute', RELAY_SOCKET_PATH, stagePath) }],
  });
}

type GatewayOptions = { edgeUrls: boolean; enforceEdge: boolean; base: URL; edgePhone: string; edgeSocket: string };

/** The API Gateway relay: WebSocket API, legacy phone HTTP API, RemotePage and RemoteRelay. */
function addGateway(stack: Stack, api: NodejsFunction, table: Table, edgeSecret: Secret, o: GatewayOptions) {
  const websocket = new WebSocketApi(stack, 'RemoteSocket');
  const stage = new WebSocketStage(stack, 'RemoteLive', {
    webSocketApi: websocket, stageName: 'live', autoDeploy: true,
    throttle: { rateLimit: 100, burstLimit: 150 },
  });
  // Legacy phone page on its own execute-api origin. Kept until phase 2 removes it.
  const phone = new HttpApi(stack, 'RemotePhone', { createDefaultStage: false });
  new HttpStage(stack, 'RemotePhoneStage', {
    httpApi: phone, stageName: '$default', autoDeploy: true,
    throttle: { rateLimit: 10, burstLimit: 20 },
  });
  const phoneUrl = o.edgeUrls ? o.edgePhone : phone.apiEndpoint + '/';
  const socketUrl = o.edgeUrls ? o.edgeSocket : stage.url;
  const settings = {
    runtime: Runtime.NODEJS_22_X, architecture: Architecture.ARM_64,
    timeout: Duration.seconds(10), memorySize: 256,
    projectRoot: file('..'), depsLockFilePath: file('../package-lock.json'),
    bundling: { bundleAwsSDK: true, logLevel: LogLevel.WARNING },
  };
  const page = new NodejsFunction(stack, 'RemotePage', {
    ...settings, entry: file('../api/src/remote-page.ts'), handler: 'handler',
    environment: { REMOTE_WS: socketUrl },
  });
  // CloudFront signs requests to this URL with OAC; nothing else can invoke it.
  const pageUrl = page.addFunctionUrl({ authType: FunctionUrlAuthType.AWS_IAM });
  phone.addRoutes({ path: '/', methods: [HttpMethod.GET], integration: new HttpLambdaIntegration('Page', page) });
  const relay = new NodejsFunction(stack, 'RemoteRelay', {
    ...settings, entry: file('../api/src/remote-socket.ts'), handler: 'handler',
    reservedConcurrentExecutions: 12,
    environment: {
      REMOTE_EDGE_SECRET: edgeSecret.secretArn,
      REMOTE_EDGE_ENFORCE: String(o.enforceEdge),
      // Browser origins allowed to open a socket. Native clients send none.
      REMOTE_ORIGINS: o.enforceEdge ? o.base.origin : `${o.base.origin} ${phone.apiEndpoint}`,
    },
  });
  edgeSecret.grantRead(relay);
  for (const fn of [api, relay]) {
    fn.addEnvironment('REMOTE_TABLE', table.tableName);
    fn.addEnvironment('REMOTE_WS', socketUrl);
    // PostToConnection stays on the API's own endpoint, never the public CloudFront URL.
    fn.addEnvironment('REMOTE_CALLBACK', stage.callbackUrl);
    fn.addEnvironment('REMOTE_PHONE', phoneUrl);
    table.grantReadWriteData(fn);
    stage.grantManagementApiAccess(fn);
  }
  for (const route of ['$connect', '$disconnect', '$default']) {
    websocket.addRoute(route, { integration: new WebSocketLambdaIntegration('Relay', relay) });
  }

  function attach(cdn: cloudfront.Distribution, header: Record<string, string>) {
    const socket = new origins.HttpOrigin(`${websocket.apiId}.execute-api.${stack.region}.${stack.urlSuffix}`, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      customHeaders: header,
    });
    addGatewayBehaviors(stack, cdn, origins.FunctionUrlOrigin.withOriginAccessControl(pageUrl), socket, '/' + stage.stageName);
  }

  // CDK grants CloudFront the page URL only while a behavior uses it, and CloudFormation adds
  // that grant after the distribution update. Without this copy the page would answer 403 during
  // a rollback. Scoped to this distribution, like CDK's own grant.
  function keepPageAccess(cdn: cloudfront.Distribution) {
    const grant = {
      functionName: pageUrl.functionArn, principal: 'cloudfront.amazonaws.com', sourceArn: cdn.distributionArn,
    };
    new CfnPermission(stack, 'RelayPageEdgeUrl', { ...grant, action: 'lambda:InvokeFunctionUrl' });
    new CfnPermission(stack, 'RelayPageEdgeInvoke', { ...grant, action: 'lambda:InvokeFunction', invokedViaFunctionUrl: true });
  }
  return { attach, keepPageAccess };
}
