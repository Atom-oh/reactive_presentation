import { createFolder, getFolders, moveDeck } from './folders.js';
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from 'aws-lambda';
import { createSession, deleteSession } from './remote.js';
import { requireCaller } from './auth.js';
import { getDraft, preview, previewPath, publishDraft, publishPath, restoreVersion, saveDraft, savePathDraft, workspace } from './workspace.js';
import { putLogo, deleteCustomer, getCustomerCatalog, getCustomerPassword, getCustomers, putCustomer } from './customers.js';
import {
  createDeck,
  deleteDeck,
  getDeckDetail,
  getDeckFiles,
  getMe,
  patchDeck,
  putEditors,
  releaseDeck,
  takedownDeck,
} from './decks.js';
import { customerLibrary } from './customer-library.js';
import { edgeMap } from './edge-map.js';
import { HttpError } from './http-error.js';
import type { Deps, Route } from './route.js';
import { correctSentence, endTranslation, getTranslation, leaveWhisper, readyWhisper, startTranslation, translateSentence, wakeWhisper } from './translation.js';
import { commitVersion, publishStatic, requestAdminUploads, requestUploads } from './versions.js';

/** The Function URL (payload v2) fields the API reads. */
export type FunctionUrlRequest = {
  rawPath: string;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { http: { method: string } };
};

export type FunctionUrlResponse = { statusCode: number; headers: Record<string, string>; body?: string };

// Register new routes here.
export const routes: Route[] = [
  { method: 'POST', path: '/api/v1/remote/sessions', run: createSession },
  { method: 'DELETE', path: '/api/v1/remote/sessions/{sid}', run: deleteSession },
  { method: 'GET', path: '/api/v1/folders', run: getFolders },
  { method: 'POST', path: '/api/v1/folders', run: createFolder },
  { method: 'PUT', path: '/api/v1/decks/{slug}/folder', run: moveDeck },
  { method: 'GET', path: '/api/v1/workspace', run: workspace },
  { method: 'GET', path: '/api/v1/drafts/{slug}', run: getDraft },
  { method: 'PUT', path: '/api/v1/drafts/{slug}', run: saveDraft },
  { method: 'PUT', path: '/api/v1/drafts/{slug}/path', run: savePathDraft },
  { method: 'POST', path: '/api/v1/drafts/{slug}/path-preview', run: previewPath },
  { method: 'POST', path: '/api/v1/drafts/{slug}/publish-path', run: publishPath },
  { method: 'POST', path: '/api/v1/preview', run: preview },
  { method: 'POST', path: '/api/v1/drafts/{slug}/publish', run: publishDraft },
  { method: 'POST', path: '/api/v1/decks/{slug}/restore', run: restoreVersion },
  { method: 'PUT', path: '/api/v1/admin/customers/{customer}/logo', run: putLogo },
  { method: 'GET', path: '/api/v1/customer-library', run: customerLibrary },
  { method: 'GET', path: '/api/v1/me', run: getMe },
  { method: 'POST', path: '/api/v1/decks', run: createDeck },
  { method: 'GET', path: '/api/v1/decks/{slug}', run: getDeckDetail },
  { method: 'PATCH', path: '/api/v1/decks/{slug}', run: patchDeck },
  { method: 'DELETE', path: '/api/v1/decks/{slug}', run: deleteDeck },
  { method: 'DELETE', path: '/api/v1/decks/{slug}/cleanup', run: ctx => deleteDeck(ctx, true) },
  { method: 'GET', path: '/api/v1/decks/{slug}/files', run: getDeckFiles },
  { method: 'PUT', path: '/api/v1/decks/{slug}/editors', run: putEditors },
  { method: 'POST', path: '/api/v1/decks/{slug}/takedown', run: takedownDeck },
  { method: 'POST', path: '/api/v1/decks/{slug}/release', run: releaseDeck },
  { method: 'POST', path: '/api/v1/decks/{slug}/uploads', run: requestUploads },
  { method: 'POST', path: '/api/v1/decks/{slug}/versions', run: commitVersion },
  { method: 'POST', path: '/api/v1/admin/uploads', run: requestAdminUploads },
  { method: 'POST', path: '/api/v1/admin/static', run: publishStatic },
  { method: 'PUT', path: '/api/v1/admin/customers/{customer}', run: putCustomer },
  { method: 'DELETE', path: '/api/v1/admin/customers/{customer}', run: deleteCustomer },
  { method: 'GET', path: '/api/v1/customers', run: getCustomers },
  { method: 'GET', path: '/api/v1/customers/{customer}/catalog', run: getCustomerCatalog },
  { method: 'GET', path: '/api/v1/customers/{customer}/password', run: getCustomerPassword },
  { method: 'GET', path: '/api/v1/translation', run: getTranslation },
  { method: 'POST', path: '/api/v1/translation/sessions', run: startTranslation },
  { method: 'POST', path: '/api/v1/translation/sessions/{id}/translate', run: translateSentence },
  { method: 'POST', path: '/api/v1/translation/sessions/{id}/correct', run: correctSentence },
  { method: 'POST', path: '/api/v1/translation/sessions/{id}/whisper', run: wakeWhisper },
  { method: 'GET', path: '/api/v1/translation/sessions/{id}/whisper', run: readyWhisper },
  { method: 'DELETE', path: '/api/v1/translation/sessions/{id}/whisper', run: leaveWhisper },
  { method: 'DELETE', path: '/api/v1/translation/sessions/{id}', run: endTranslation },
];

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };

const respond = (status: number, body?: unknown): FunctionUrlResponse =>
  status === 204 || body === undefined
    ? { statusCode: status, headers: { ...HEADERS } }
    : { statusCode: status, headers: { ...HEADERS }, body: JSON.stringify(body) };

/** Splits `/a/{b}` into segments; `{name}` captures one non-empty segment. */
function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split('/');
  const got = path.split('/');
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i];
    if (w.startsWith('{') && w.endsWith('}')) {
      if (got[i] === '') return null;
      try {
        params[w.slice(1, -1)] = decodeURIComponent(got[i]);
      } catch {
        return null;
      }
    } else if (w !== got[i]) {
      return null;
    }
  }
  return params;
}

function parseBody(req: FunctionUrlRequest): unknown {
  if (!req.body) return undefined;
  const text = req.isBase64Encoded ? Buffer.from(req.body, 'base64').toString('utf8') : req.body;
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad_request', 'body is not valid JSON');
  }
}

export function createHandler(overrides: Partial<Deps> = {}) {
  const deps: Deps = { edgeMap, ...overrides };
  return async (req: FunctionUrlRequest): Promise<FunctionUrlResponse> => {
    try {
      if (req.requestContext.http.method === 'OPTIONS' && req.rawPath.startsWith('/api/v1/')) {
        return respond(204);
      }
      // Every route, known or not, needs a valid token first.
      const caller = await requireCaller(req.headers ?? {}, deps.verifier);
      const method = req.requestContext.http.method.toUpperCase();
      for (const route of routes) {
        if (route.method !== method) continue;
        const params = matchPath(route.path, req.rawPath);
        if (!params) continue;
        const result = await route.run({
          caller,
          params,
          query: req.queryStringParameters ?? {},
          body: parseBody(req),
          deps,
        });
        return respond(result.status, result.body);
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return respond(e.status, { ...e.details, error: e.message, code: e.code });
      console.error(e);
      return respond(500, { error: 'internal error', code: 'internal' });
    }
  };
}

export const handler: (event: LambdaFunctionURLEvent) => Promise<LambdaFunctionURLResult> = createHandler();
