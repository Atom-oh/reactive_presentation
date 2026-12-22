import { CfnOutput, Lazy, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { CfnListenerRule } from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import { RelayService } from './relay-service.js';
import { RELAY_PAGE_PATH, RELAY_SOCKET_PATH, addContainerBehaviors, addGatewayBehaviors, edgeHeader } from './remote.js';

/** Marks requests of the stand-in origin. A test value, not a credential. */
const STAND_IN = { 'x-relay-stand-in': 'gateway' };

/**
 * Temporary proof of the container relay (bin/relay-test.ts). The same RelayService and
 * CloudFront behaviors as RemarpPlatform, with its own table, secret and distribution on the
 * default cloudfront.net name. Everything is destroyed with the stack. Never production.
 *
 * `backend: 'parallel'` puts the gateway behaviors (the same functions, rewrites and policy) in
 * front of a stand-in for API Gateway, so a deploy to `alb` and back runs the real switch. The
 * stand-in is a second origin on the internal ALB, never a public endpoint: like API Gateway it
 * serves only `/live` and `/`, and answers 404 to the container's paths. Its sockets end in the
 * same task, so it proves the update order, not API Gateway itself or a split room.
 */
export class RelayTestStack extends Stack {
  constructor(scope: Construct, id: string, { backend = 'alb', ...props }: StackProps & { backend?: 'parallel' | 'alb' }) {
    super(scope, id, props);
    if (backend !== 'parallel' && backend !== 'alb') throw new Error('relayTestBackend must be parallel or alb');
    const table = new Table(this, 'RemoteSessions', {
      partitionKey: { name: 'id', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const edgeSecret = new Secret(this, 'RemoteEdgeSecret', {
      description: 'Remarp relay test: CloudFront origin header',
      generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    let cdn: cloudfront.Distribution | undefined;
    const host = Lazy.string({ produce: () => cdn!.distributionDomainName });
    const service = new RelayService(this, 'RemoteRelayService', {
      table, edgeSecret, removalPolicy: RemovalPolicy.DESTROY,
      socketUrl: `wss://${host}${RELAY_SOCKET_PATH}`, allowedOrigins: `https://${host}`,
    });
    const origin = service.origin(edgeHeader(edgeSecret));
    cdn = new cloudfront.Distribution(this, 'Cdn', {
      comment: 'Remarp relay ALB test (temporary)',
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: new cloudfront.Function(this, 'NotFound', {
          runtime: cloudfront.FunctionRuntime.JS_2_0,
          code: cloudfront.FunctionCode.fromInline('function handler() { return { statusCode: 404, statusDescription: \'Not Found\' }; }'),
        }) }],
      },
    });

    // The stand-in, present in both states like the gateway resources in production.
    const fromStandIn = { field: 'http-header', httpHeaderConfig: { httpHeaderName: 'x-relay-stand-in', values: [STAND_IN['x-relay-stand-in']] } };
    [['Socket', '/live', RELAY_SOCKET_PATH], ['Page', '/', RELAY_PAGE_PATH]].forEach(([name, path, target], i) => {
      new CfnListenerRule(this, 'StandIn' + name, {
        listenerArn: service.listener.listenerArn, priority: i + 1,
        conditions: [fromStandIn, { field: 'path-pattern', pathPatternConfig: { values: [path] } }],
        transforms: [{ type: 'url-rewrite', urlRewriteConfig: { rewrites: [{ regex: `^${path}$`, replace: target }] } }],
        actions: [{ type: 'forward', targetGroupArn: service.targetGroup.targetGroupArn }],
      });
    });
    new CfnListenerRule(this, 'StandInRest', {
      listenerArn: service.listener.listenerArn, priority: 3, conditions: [fromStandIn],
      actions: [{ type: 'fixed-response', fixedResponseConfig: { statusCode: '404' } }],
    });
    if (backend === 'alb') {
      addContainerBehaviors(this, cdn, origin);
    } else {
      const standIn = service.origin({ ...edgeHeader(edgeSecret), ...STAND_IN });
      addGatewayBehaviors(this, cdn, standIn, standIn, '/live');
    }

    new CfnOutput(this, 'DistributionDomainName', { value: cdn.distributionDomainName });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'ClusterName', { value: service.service.cluster.clusterName });
    new CfnOutput(this, 'ServiceName', { value: service.service.serviceName });
    new CfnOutput(this, 'LoadBalancerArn', { value: service.loadBalancer.loadBalancerArn });
    new CfnOutput(this, 'LoadBalancerDnsName', { value: service.loadBalancer.loadBalancerDnsName });
  }
}
