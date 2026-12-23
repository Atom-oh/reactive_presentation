import { ArnFormat, CfnOutput, RemovalPolicy, SecretValue, type Stack } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { ApplicationLoadBalancer } from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { exactPath, socketRequestPolicy } from './remote.js';

/** What Remarp uses of TTOBAK's live caption stack. TTOBAK owns all of it; nothing here changes it. */
const TTOBAK = {
  stack: 'TtobakLiveSttStack',
  group: 'ttobak-live-stt',
  wakePolicy: 'ttobak-live-stt-wake',
  port: 80,
  proofHeader: 'x-origin-verify',
};
/** The only path TTOBAK's load balancer forwards. */
export const WHISPER_SOCKET_PATH = '/live-stt/ws';
export const WHISPER_SECRET_NAME = '/remarp/live-stt/origin-verify';

export type LiveWhisperOptions = {
  baseUrl: string;
  /**
   * 'false' (default) creates nothing, 'prepare' only the secret, which TTOBAK's side needs first, 'true' everything.
   * After 'prepare', off means 'prepare': 'false' would leave the retained secret behind and its name taken.
   */
  enabled?: string;
  /** Secrets Manager VersionId CloudFront sends. Unset: the version current at the first deploy. */
  secretVersion?: string;
};

/**
 * Korean captions from Whisper on TTOBAK's GPU hosts (api/src/whisper-pool.ts):
 * CloudFront /live-stt/ws → Remarp's own VPC origin → TTOBAK's internal ALB → host.
 * The path is open like TTOBAK's own: the host checks the Cognito ID token in the first message and enforces the limits.
 * Returns what adds the path to the platform distribution.
 */
export function addLiveWhisper(stack: Stack, api: LambdaFunction, options: LiveWhisperOptions) {
  const { enabled = 'false', secretVersion } = options;
  if (!['false', 'prepare', 'true'].includes(enabled)) throw new Error('CDK context "liveWhisper" must be false, prepare or true');
  if (secretVersion !== undefined && !/^[\w-]{32,64}$/.test(secretVersion)) {
    throw new Error('liveWhisperSecretVersion must be a Secrets Manager VersionId');
  }
  if (enabled === 'false') return undefined;
  // TTOBAK's load balancer forwards Remarp's requests only with this value.
  const proof = new Secret(stack, 'LiveWhisperProof', {
    secretName: WHISPER_SECRET_NAME,
    description: 'Remarp live captions: header CloudFront sends to the TTOBAK load balancer',
    generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
    removalPolicy: RemovalPolicy.RETAIN,
  });
  new CfnOutput(stack, 'LiveWhisperProofArn', { value: proof.secretArn });
  if (enabled === 'prepare') return undefined;

  api.addEnvironment('WHISPER_GROUP', TTOBAK.group);
  api.addEnvironment('WHISPER_POLICY', TTOBAK.wakePolicy);
  api.addEnvironment('WHISPER_URL', `wss://${new URL(options.baseUrl).host}${WHISPER_SOCKET_PATH}`);
  // Neither read has a resource to name.
  api.addToRolePolicy(new iam.PolicyStatement({
    actions: ['autoscaling:DescribeAutoScalingGroups', 'elasticloadbalancing:DescribeTargetHealth'],
    resources: ['*'],
    conditions: { StringEquals: { 'aws:RequestedRegion': stack.region } },
  }));
  api.addToRolePolicy(new iam.PolicyStatement({
    actions: ['autoscaling:ExecutePolicy'],
    resources: [stack.formatArn({
      service: 'autoscaling', resource: 'autoScalingGroup', arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      resourceName: `*:autoScalingGroupName/${TTOBAK.group}`,
    })],
  }));

  // Found at synth time by its stack, so no ID is in this public repository. None or several fail synthesis.
  const alb = ApplicationLoadBalancer.fromLookup(stack, 'TtobakLiveStt', {
    loadBalancerTags: { 'aws:cloudformation:stack-name': TTOBAK.stack },
  });
  const vpcOrigin = new cloudfront.VpcOrigin(stack, 'LiveWhisperVpcOrigin', {
    endpoint: cloudfront.VpcOriginEndpoint.applicationLoadBalancer(alb),
    httpPort: TTOBAK.port,
    // The ALB's own DNS name cannot carry a certificate. The hop stays inside AWS.
    protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
  });
  return (cdn: cloudfront.Distribution) => cdn.addBehavior(WHISPER_SOCKET_PATH,
    origins.VpcOrigin.withVpcOrigin(vpcOrigin, {
      customHeaders: { [TTOBAK.proofHeader]: SecretValue.secretsManager(proof.secretArn, { versionId: secretVersion }).unsafeUnwrap() },
    }), {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      compress: false,
      originRequestPolicy: socketRequestPolicy(stack, 'LiveWhisperRequestPolicy'),
      functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
        function: exactPath(stack, 'LiveWhisperRoute', WHISPER_SOCKET_PATH, WHISPER_SOCKET_PATH) }],
    });
}
