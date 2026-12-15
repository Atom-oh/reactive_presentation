import { createHash } from 'node:crypto';
import html from './remote.html.txt?raw';
import script from './remote.js.txt?raw';

export async function handler() {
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
