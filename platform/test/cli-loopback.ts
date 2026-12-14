import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { createHandler } from '../api/src/handler.js';

/** Exercise the CLI's real HTTP transport. Only Cognito and the S3 PUT destination are substituted. */
export async function cliLoopback(handle: ReturnType<typeof createHandler>, putBlob: (body: string) => string) {
  const root = mkdtempSync(join(tmpdir(), 'remarp-test-'));
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    const digest = createHash('sha256').update(data).digest();
    const token = req.headers['x-remarp-token'];
    if (req.method === 'PUT') {
      if (token || url.pathname !== '/blobs/' + digest.toString('hex') ||
          req.headers['x-amz-checksum-sha256'] !== digest.toString('base64')) {
        res.writeHead(400).end();
        return;
      }
      putBlob(data.toString());
      res.writeHead(200).end();
      return;
    }
    if (typeof token !== 'string' || req.headers['x-amz-content-sha256'] !== digest.toString('hex')) {
      res.writeHead(401).end();
      return;
    }
    const response = await handle({
      rawPath: url.pathname,
      queryStringParameters: Object.fromEntries(url.searchParams),
      requestContext: { http: { method: req.method! } },
      headers: { 'x-remarp-token': token },
      body: data.toString(),
    });
    const body = response.body && JSON.parse(response.body);
    for (const upload of body?.uploads ?? []) {
      upload.url = base + new URL(upload.url).pathname;
    }
    res.writeHead(response.statusCode, response.headers).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP listener');
  const base = 'http://127.0.0.1:' + address.port;
  mkdirSync(join(root, 'remarp'));
  writeFileSync(join(root, 'remarp/credentials.json'), JSON.stringify({
    [base]: { idToken: 'publisher', refreshToken: 'fake', expiresAt: 4102444800, username: 'publisher' },
  }));
  return {
    root,
    base,
    publish: (...args: string[]) => promisify(execFile)('python3', ['cli/remarp', '--base-url', base, 'publish', ...args], {
      env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root, NO_PROXY: '127.0.0.1' },
      timeout: 10000,
    }),
    close() {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
