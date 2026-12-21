import { createHash } from 'node:crypto';
import html from './remote.html.txt?raw';
import script from './remote.js.txt?raw';
import { admitPage } from './remote-edge.js';

type PageResponse = { statusCode: number; headers: Record<string, string>; body: string };

const refused = (statusCode: 403 | 503): PageResponse => ({
  statusCode,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  body: statusCode === 403 ? 'Forbidden' : 'Service Unavailable',
});

export async function handler(event?: { headers?: Record<string, string | undefined> }): Promise<PageResponse> {
  const admitted = await admitPage(event?.headers);
  if (admitted !== 200) return refused(admitted);
  const ws = process.env.REMOTE_WS!;
  const source = script.replace('__REMOTE_WS__', ws);
  const hash = createHash('sha256').update(source).digest('base64');
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; " +
        `script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; connect-src ${ws}`,
    },
    body: html.replace('<!--remote-->', () => '<script>' + source + '</script>'),
  };
}
