import { createHash, createHmac, type Hash, type Hmac } from 'node:crypto';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { SignatureV4 } from '@smithy/signature-v4';
import { requiredEnv } from './env.js';
import type { Language } from './translate-text.js';

/** Time to open the socket. Transcribe refuses a second connection with the same URL. */
export const CONNECT_SECONDS = 30;
/** Transcribe takes WebSockets on this port only. */
const PORT = 8443;
const LOCALES: Record<Language, string> = { ko: 'ko-KR', en: 'en-US', ja: 'ja-JP', zh: 'zh-CN' };

class Sha256 {
  private readonly hash: Hash | Hmac;
  constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
    this.hash = secret === undefined
      ? createHash('sha256')
      : createHmac('sha256', typeof secret === 'string' ? secret : ArrayBuffer.isView(secret)
        ? Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength) : Buffer.from(secret));
  }
  update(data: Uint8Array | string) { this.hash.update(data); }
  async digest() { return new Uint8Array(this.hash.digest()); }
  reset() { throw new Error('not reusable'); }
}

let sts: STSClient | undefined;

/**
 * A `wss://` URL that starts one Transcribe stream and nothing else. It is signed with credentials of a role that
 * can only do that, taken fresh each time so that they outlive the longest session. The URL is a secret until used.
 */
export async function transcribeUrl(sub: string, sid: string, source: Language | 'auto'): Promise<{ url: string; signedAt: number }> {
  const region = requiredEnv('AWS_REGION');
  sts ??= new STSClient({ maxAttempts: 2 });
  const { Credentials: c } = await sts.send(new AssumeRoleCommand({
    RoleArn: requiredEnv('TRANSLATION_ROLE'), RoleSessionName: sub, DurationSeconds: 3600,
  }), { abortSignal: AbortSignal.timeout(5000) });
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error('no credentials');

  const hostname = `transcribestreaming.${region}.amazonaws.com`;
  const signer = new SignatureV4({
    service: 'transcribe', region, sha256: Sha256,
    credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
  });
  const signingDate = new Date();
  const signed = await signer.presign({
    method: 'GET', protocol: 'wss:', hostname, port: PORT, path: '/stream-transcription-websocket',
    headers: { host: `${hostname}:${PORT}` },
    query: {
      'media-encoding': 'pcm', 'sample-rate': '16000', 'session-id': sid,
      ...(source === 'auto'
        ? { 'identify-multiple-languages': 'true', 'language-options': `${LOCALES.ko},${LOCALES.en}` }
        : { 'language-code': LOCALES[source] }),
    },
  }, { expiresIn: CONNECT_SECONDS, signingDate });
  const query = Object.entries(signed.query ?? {}).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return { url: `wss://${hostname}:${PORT}${signed.path}?${query.join('&')}`, signedAt: Math.floor(signingDate.getTime() / 1000) };
}
