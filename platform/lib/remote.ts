import { fileURLToPath } from 'node:url';
import { Duration, SecretValue, type Stack } from 'aws-cdk-lib';
import { HttpApi, HttpMethod, HttpStage, WebSocketApi, WebSocketStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';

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

export type RemoteOptions = {
  /** The platform's public origin, e.g. https://presentation.atomai.click. */
  baseUrl: string;
  stage: RelayStage;
  /** Secrets Manager VersionId CloudFront sends. Unset: the version current at first deploy. */
  edgeSecretVersion?: string;
};

export function addRemote(stack: Stack, api: NodejsFunction, options: RemoteOptions) {
  if (!RELAY_STAGES.includes(options.stage)) throw new Error(`remoteRelayStage must be one of ${RELAY_STAGES.join(', ')}`);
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
  const websocket = new WebSocketApi(stack, 'RemoteSocket');
  const stage = new WebSocketStage(stack, 'RemoteLive', {
    webSocketApi: websocket, stageName: 'live', autoDeploy: true,
    throttle: { rateLimit: 100, burstLimit: 150 },
  });
  // Only CloudFront knows this value. It goes into the distribution as a dynamic reference.
  const edgeSecret = new Secret(stack, 'RemoteEdgeSecret', {
    description: 'Remarp relay: CloudFront origin header for the WebSocket API',
    generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
  });
  // Legacy phone page on its own execute-api origin. Kept until phase 2 removes it.
  const phone = new HttpApi(stack, 'RemotePhone', { createDefaultStage: false });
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
      REMOTE_EDGE_ENFORCE: String(enforceEdge),
      // Browser origins allowed to open a socket. Native clients send none.
      REMOTE_ORIGINS: enforceEdge ? base.origin : `${base.origin} ${phone.apiEndpoint}`,
    },
  });
  edgeSecret.grantRead(relay);
  for (const fn of [api, relay]) {
    fn.addEnvironment('REMOTE_TABLE', table.tableName);
    fn.addEnvironment('REMOTE_WS', socketUrl);
    // PostToConnection stays on the API's own endpoint (a custom domain after phase 2b).
    fn.addEnvironment('REMOTE_CALLBACK', stage.callbackUrl);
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
    cdn.addBehavior(RELAY_PAGE_PATH, origins.FunctionUrlOrigin.withOriginAccessControl(pageUrl), {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
        function: exact('RelayPageRoute', RELAY_PAGE_PATH, '/') }],
    });
    cdn.addBehavior(RELAY_SOCKET_PATH, new origins.HttpOrigin(
      `${websocket.apiId}.execute-api.${stack.region}.${stack.urlSuffix}`, {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
        // Rotation changes the pinned version, so CloudFormation re-resolves the header (README).
        customHeaders: { [EDGE_HEADER]: SecretValue.secretsManager(edgeSecret.secretArn, {
          versionId: options.edgeSecretVersion,
        }).unsafeUnwrap() },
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
