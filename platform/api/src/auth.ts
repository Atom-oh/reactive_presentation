import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { HttpError } from './http-error.js';

export type Caller = { sub: string; name: string; email: string; groups: string[]; isAdmin: boolean };

export interface IdTokenVerifier {
  verify(token: string): Promise<Record<string, unknown>>;
}

let cached: IdTokenVerifier | undefined;

function defaultVerifier(): IdTokenVerifier {
  if (cached) return cached;
  const userPoolId = process.env.USER_POOL_ID;
  const clientId = process.env.CLIENT_ID;
  if (!userPoolId || !clientId) throw new Error('USER_POOL_ID and CLIENT_ID must be set');
  // tokenUse 'id' rejects access tokens.
  const v = CognitoJwtVerifier.create({ userPoolId, tokenUse: 'id', clientId: process.env.WEB_CLIENT_ID ? [clientId, process.env.WEB_CLIENT_ID] : clientId });
  cached = { verify: async (t) => ({ ...(await v.verify(t)) }) };
  return cached;
}

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export async function getCaller(
  headers: Record<string, string | undefined>,
  verifier?: IdTokenVerifier,
): Promise<Caller | null> {
  const token = headerValue(headers, 'x-remarp-token');
  if (!token) return null;
  const v = verifier ?? defaultVerifier(); // missing env throws a plain Error (500), not a 401
  let claims: Record<string, unknown>;
  try {
    claims = await v.verify(token);
  } catch {
    throw new HttpError(401, 'invalid_token');
  }
  if (!str(claims.sub)) throw new HttpError(401, 'invalid_token');
  const raw = claims['cognito:groups'];
  const groups = Array.isArray(raw) ? raw.filter((g): g is string => typeof g === 'string') : [];
  const email = str(claims.email);
  return {
    sub: str(claims.sub),
    name: str(claims.name) || email,
    email,
    groups,
    isAdmin: groups.includes('admins'),
  };
}

export async function requireCaller(
  headers: Record<string, string | undefined>,
  verifier?: IdTokenVerifier,
): Promise<Caller> {
  const caller = await getCaller(headers, verifier);
  if (!caller) throw new HttpError(401, 'missing_token');
  return caller;
}

export function canPublishAtAll(c: Caller, publisherGroup?: string): boolean {
  return !publisherGroup || c.groups.includes(publisherGroup);
}
