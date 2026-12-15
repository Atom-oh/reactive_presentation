import { fileURLToPath } from 'node:url';
import { Duration, type Stack } from 'aws-cdk-lib';
import { HttpApi, HttpMethod, HttpStage, WebSocketApi, WebSocketStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export function addRemote(stack: Stack, api: NodejsFunction) {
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
  // This API owns its execute-api origin. No user-controlled deck paths or scripts.
  const phone = new HttpApi(stack, 'RemotePhone', { createDefaultStage: false });
  new HttpStage(stack, 'RemotePhoneStage', {
    httpApi: phone, stageName: '$default', autoDeploy: true,
    throttle: { rateLimit: 10, burstLimit: 20 },
  });
  const settings = {
    runtime: Runtime.NODEJS_22_X, architecture: Architecture.ARM_64,
    timeout: Duration.seconds(10), memorySize: 256,
    projectRoot: file('..'), depsLockFilePath: file('../package-lock.json'),
    bundling: { bundleAwsSDK: true, logLevel: LogLevel.WARNING },
  };
  const page = new NodejsFunction(stack, 'RemotePage', {
    ...settings, entry: file('../api/src/remote-page.ts'), handler: 'handler',
    environment: { REMOTE_WS: stage.url },
  });
  phone.addRoutes({ path: '/', methods: [HttpMethod.GET], integration: new HttpLambdaIntegration('Page', page) });
  const relay = new NodejsFunction(stack, 'RemoteRelay', {
    ...settings, entry: file('../api/src/remote-socket.ts'), handler: 'handler',
    reservedConcurrentExecutions: 12,
  });
  for (const fn of [api, relay]) {
    fn.addEnvironment('REMOTE_TABLE', table.tableName);
    fn.addEnvironment('REMOTE_WS', stage.url);
    fn.addEnvironment('REMOTE_PHONE', phone.apiEndpoint + '/');
    table.grantReadWriteData(fn);
    stage.grantManagementApiAccess(fn);
  }
  for (const route of ['$connect', '$disconnect', '$default']) {
    websocket.addRoute(route, { integration: new WebSocketLambdaIntegration('Relay', relay) });
  }
}
