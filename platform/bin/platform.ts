import { App } from 'aws-cdk-lib';
import { PlatformStack } from '../lib/platform-stack.js';

const app = new App();
new PlatformStack(app, 'RemarpPlatform', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-2' },
});
