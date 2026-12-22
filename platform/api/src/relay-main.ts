import { checkDependencies } from './relay-check.js';
import { createRelayServer } from './relay-server.js';

// The container entry point (relay/Dockerfile). Refuse to start without the origin check:
// admitConnect admits everything when REMOTE_EDGE_SECRET is unset.
for (const name of ['REMOTE_TABLE', 'REMOTE_WS', 'REMOTE_EDGE_SECRET', 'REMOTE_ORIGINS']) {
  if (!process.env[name]) throw new Error(`${name} is required`);
}
if (process.env.REMOTE_EDGE_ENFORCE !== 'true') throw new Error('REMOTE_EDGE_ENFORCE must be true');

const port = Number(process.env.PORT ?? 8080);
try {
  await checkDependencies();
} catch (error) {
  // The message holds the failed dependency and an error name, nothing else.
  console.log(JSON.stringify({ event: 'startup-failed', message: (error as Error).message }));
  process.exit(1);
}
const relay = createRelayServer();
relay.server.listen(port, () => console.log(JSON.stringify({ event: 'listening', port })));

let stopping = false;
process.on('SIGTERM', () => {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ event: 'sigterm', sockets: relay.connections.size }));
  relay.shutdown().finally(() => process.exit(0));
});
