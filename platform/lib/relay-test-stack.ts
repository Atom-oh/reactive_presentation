import { CfnOutput, Lazy, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import { RelayService } from './relay-service.js';
import { RELAY_SOCKET_PATH, addContainerBehaviors, edgeHeader } from './remote.js';

/**
 * Temporary proof of the container relay (bin/relay-test.ts). The same RelayService and
 * CloudFront behaviors as RemarpPlatform, with its own table, secret and distribution on the
 * default cloudfront.net name. Everything is destroyed with the stack. Never production.
 */
export class RelayTestStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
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
    addContainerBehaviors(this, cdn, origin);

    new CfnOutput(this, 'DistributionDomainName', { value: cdn.distributionDomainName });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'ClusterName', { value: service.service.cluster.clusterName });
    new CfnOutput(this, 'ServiceName', { value: service.service.serviceName });
    new CfnOutput(this, 'LoadBalancerArn', { value: service.loadBalancer.loadBalancerArn });
    new CfnOutput(this, 'LoadBalancerDnsName', { value: service.loadBalancer.loadBalancerDnsName });
  }
}
