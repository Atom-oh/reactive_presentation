import type { Caller, IdTokenVerifier } from './auth.js';
import type { EdgeMap } from './edge-map.js';
import { HttpError } from './http-error.js';

export type Deps = { verifier?: IdTokenVerifier; edgeMap: EdgeMap };

export type RouteContext = {
  caller: Caller;
  /** Decoded `{name}` path segments. */
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  /** Parsed JSON body; undefined when the request had none. */
  body: unknown;
  deps: Deps;
};

export type RouteResult = { status: number; body?: unknown };

export type Route = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** e.g. `/api/v1/decks/{slug}/files` */
  path: string;
  run: (ctx: RouteContext) => Promise<RouteResult>;
};

export const badRequest = (message = 'bad_request') => new HttpError(400, 'bad_request', message);

export function objectBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('body must be a JSON object');
  // SAFETY: checked to be a non-array object above.
  return body as Record<string, unknown>;
}

export const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
