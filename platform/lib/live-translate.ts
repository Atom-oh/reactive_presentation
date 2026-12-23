import { Annotations, ArnFormat, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';
import { DEFAULT_TRANSLATION_DENY, parseDenyList } from '../api/src/password-view.js';

const MODEL = 'openai.gpt-6-luna';
/** Seoul has no regional profile for this model, so caption text may be processed in another Region. */
const PROFILE = `global.${MODEL}`;

/**
 * Live translation for Remarp for Mac (api/src/translation.ts). The app streams audio straight to Transcribe with a
 * signed URL from the API and sends each finished sentence back for translation. The API stores no audio or text; Amazon
 * Bedrock may keep what its abuse detection flags (platform/README.md).
 */
export function addLiveTranslate(scope: Construct, api: LambdaFunction, denied = DEFAULT_TRANSLATION_DENY): void {
  const deny = parseDenyList(denied, 'translation');
  if (deny.emails.size && !deny.subs.size) {
    Annotations.of(scope).addWarning(
      'translationDeny lists emails but no Cognito sub: a user who changes their own email attribute leaves the list');
  }
  const { region } = Stack.of(scope);

  // Daily counters and open session times. Losing them only resets today's limits, so it is neither kept nor backed up.
  const usage = new dynamodb.Table(scope, 'TranslationUsage', {
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
    timeToLiveAttribute: 'expiresAt',
    removalPolicy: RemovalPolicy.DESTROY,
  });
  usage.grant(api, 'dynamodb:GetItem', 'dynamodb:PutItem');

  // Signs the URLs. The API cannot start a stream with its own role, and a URL cannot do anything else.
  const stream = new iam.Role(scope, 'TranslationStream', {
    description: 'Remarp: starts one Transcribe stream through a signed URL',
    assumedBy: api.grantPrincipal,
    maxSessionDuration: Duration.hours(1),
  });
  // Transcribe streaming has no resources to name.
  stream.addToPolicy(new iam.PolicyStatement({ actions: ['transcribe:StartStreamTranscriptionWebSocket'], resources: ['*'] }));
  stream.grantAssumeRole(api.grantPrincipal);

  // A global profile needs the profile, the model here and the model without a Region, both only through the profile.
  const profile = Stack.of(scope).formatArn({ service: 'bedrock', resource: 'inference-profile', resourceName: PROFILE });
  const model = (at: string) => Stack.of(scope).formatArn({
    service: 'bedrock', region: at, account: '', resource: 'foundation-model', resourceName: MODEL, arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
  });
  const invoke = (resource: string, conditions?: Record<string, Record<string, string>>) =>
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: [resource], conditions }));
  invoke(profile);
  invoke(model(region), { StringEquals: { 'bedrock:InferenceProfileArn': profile } });
  invoke(model(''), { StringEquals: { 'bedrock:InferenceProfileArn': profile, 'aws:RequestedRegion': 'unspecified' } });
  // Without a custom terminology TranslateText has no resource to name.
  api.addToRolePolicy(new iam.PolicyStatement({ actions: ['translate:TranslateText'], resources: ['*'] }));

  api.addEnvironment('TRANSLATION_TABLE', usage.tableName);
  api.addEnvironment('TRANSLATION_ROLE', stream.roleArn);
  api.addEnvironment('TRANSLATION_MODEL', PROFILE);
  api.addEnvironment('TRANSLATION_DENY', denied);
}
