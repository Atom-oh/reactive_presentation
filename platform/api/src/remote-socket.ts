import type { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { deliver, relay } from './remote.js';

type SocketEvent = Pick<APIGatewayProxyWebsocketEventV2, 'body' | 'isBase64Encoded'> & {
  requestContext: Pick<APIGatewayProxyWebsocketEventV2['requestContext'], 'routeKey' | 'connectionId'>;
  headers?: Record<string, string>;
};

function parseFrame(event: SocketEvent) {
  const raw = event.body || '';
  if (event.isBase64Encoded || Buffer.byteLength(raw) > 30000) return;
  try {
    return JSON.parse(raw);
  } catch {
    return;
  }
}

export async function handler(event: SocketEvent) {
  const { routeKey, connectionId } = event.requestContext;
  if (routeKey === '$connect') {
    const origin = event.headers?.origin ?? event.headers?.Origin;
    return { statusCode: origin && origin + '/' !== process.env.REMOTE_PHONE ? 403 : 200 };
  }
  try {
    if (routeKey === '$disconnect') {
      await relay(connectionId, { op: 'disconnect' }, async (to, message) =>
        to === connectionId ? true : deliver(to, message));
    } else {
      const frame = parseFrame(event);
      if (!frame || typeof frame.op !== 'string' || frame.op === 'disconnect') {
        await deliver(connectionId, { op: 'error', code: 'invalid' });
      } else {
        await relay(connectionId, frame);
      }
    }
  } catch {
    // Never send events, bearer credentials or SDK exception details to logs.
    await deliver(connectionId, { op: 'error', code: 'limit' });
  }
  return { statusCode: 200 };
}
