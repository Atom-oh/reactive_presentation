import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { dynamo } from './aws-clients.js';
import { checkEdgeSecret } from './remote-edge.js';
import { errorName, metric } from './relay-metrics.js';

/**
 * Proves the task can read the edge secret and write, read and delete in the room table. It runs
 * before the port opens, so a task without access never becomes healthy and a deploy keeps the
 * old one. It is not part of /healthz: a short AWS fault must not kill a task with live sockets.
 */
export async function checkDependencies({ attempts = 5, delayMs = 2000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let step = 'secret';
    try {
      await checkEdgeSecret();
      step = 'table';
      const TableName = process.env.REMOTE_TABLE!;
      const Key = { id: 'probe:' + randomUUID() };
      // Not a room (no hostHash). The TTL removes it if the delete below never runs.
      await dynamo().send(new PutCommand({ TableName, Item: { ...Key, expiresAt: Math.floor(Date.now() / 1000) + 300 } }));
      if (!(await dynamo().send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item) throw new Error('missing');
      await dynamo().send(new DeleteCommand({ TableName, Key }));
      return;
    } catch (error) {
      metric('Fault', { Where: 'startup-' + step, Name: errorName(error) });
      if (attempt >= attempts) throw new Error(`startup check failed: ${step} ${errorName(error)}`);
      await delay(delayMs);
    }
  }
}
