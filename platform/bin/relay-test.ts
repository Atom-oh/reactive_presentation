import { App } from 'aws-cdk-lib';
import { RelayTestStack } from '../lib/relay-test-stack.js';

// Temporary proof stack for the container relay. Deploy and destroy explicitly:
//   npx cdk deploy --app "npx tsx bin/relay-test.ts" RemarpRelayAlbTest
//   npx cdk destroy --app "npx tsx bin/relay-test.ts" RemarpRelayAlbTest
// Add -c relayTestBackend=parallel for the state before the switch (default: alb).
const app = new App();
new RelayTestStack(app, 'RemarpRelayAlbTest', {
  backend: app.node.tryGetContext('relayTestBackend'),
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-2' },
});
