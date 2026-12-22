import { randomUUID } from 'node:crypto';
import { canPublishAtAll, type Caller } from './auth.js';
import { forbidden } from './deck-access.js';
import { HttpError } from './http-error.js';
import { DEFAULT_TRANSLATION_DENY, isAllowed } from './password-view.js';
import { badRequest, isStringArray, objectBody, type RouteContext, type RouteResult } from './route.js';
import { CONNECT_SECONDS, transcribeUrl } from './transcribe-url.js';
import { LANGUAGES, translateText, type Language } from './translate-text.js';
import { chargeCharacters, closeSession, errorName, openSession, sessionEnded, unavailable, usageOf, USER_LIMITS } from './translation-usage.js';

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PREVIOUS = { count: 2, characters: 300 };

function requireTranslator(caller: Caller): void {
  if (!canPublishAtAll(caller, process.env.PUBLISHER_GROUP)
    || !isAllowed(caller, process.env.TRANSLATION_DENY, DEFAULT_TRANSLATION_DENY, 'translation')) throw forbidden();
}

const isLanguage = (v: unknown): v is Language => LANGUAGES.some((l) => l === v);
const length = (text: string) => [...text].length;

function fixedPair({ source, target }: Record<string, unknown>): { source: Language; target: Language } {
  if (typeof source !== 'string' || typeof target !== 'string') throw badRequest('source and target must be strings');
  if (isLanguage(source) && isLanguage(target) && source !== target) return { source, target };
  throw new HttpError(400, 'unsupported_language_pair', 'unsupported language pair');
}

export async function getTranslation({ caller }: RouteContext): Promise<RouteResult> {
  requireTranslator(caller);
  return { status: 200, body: { languages: LANGUAGES, auto: ['ko', 'en'], limits: USER_LIMITS, ...(await usageOf(caller.sub)) } };
}

export async function startTranslation({ caller, body }: RouteContext): Promise<RouteResult> {
  requireTranslator(caller);
  const input = objectBody(body);
  // `auto` is Korean and English, both ways.
  const both = input.source === 'auto' && input.target === 'auto';
  const { source, target } = both ? { source: 'auto' as const, target: 'auto' as const } : fixedPair(input);
  const id = randomUUID();
  // Signed before the reservation: if that is refused the URL never leaves the server, so nothing needs undoing.
  const signed = await transcribeUrl(caller.sub, id, source).catch((e: unknown) => {
    console.error('translation sign failed', { error: errorName(e) });
    throw unavailable(10);
  });
  const { startedAt, endsAt } = await openSession(caller.sub, id, signed.signedAt);
  return {
    status: 201,
    body: {
      id, url: signed.url, connectBy: signed.signedAt + CONNECT_SECONDS,
      startedAt, endsAt, maxSeconds: endsAt - startedAt, source, target,
    },
  };
}

export async function translateSentence({ caller, params, body }: RouteContext): Promise<RouteResult> {
  requireTranslator(caller);
  const input = objectBody(body);
  const { source, target } = fixedPair(input);
  if (typeof input.text !== 'string' || !input.text.trim()) throw badRequest('text must be a non-empty string');
  const text = input.text.trim();
  const max = USER_LIMITS.charactersPerRequest;
  if (length(text) > max) throw new HttpError(400, 'text_too_long', `text is longer than ${max} characters`, { max });
  const previous = input.previous ?? [];
  if (!isStringArray(previous) || previous.length > PREVIOUS.count || previous.some((p) => length(p) > PREVIOUS.characters)) {
    throw badRequest(`previous must be up to ${PREVIOUS.count} strings of up to ${PREVIOUS.characters} characters`);
  }
  if (!SESSION_ID.test(params.id)) throw sessionEnded();
  // `previous` is not charged: it only adds model input, at most 600 characters a call ($0.10 per million tokens).
  await chargeCharacters(caller.sub, params.id, length(text));
  return { status: 200, body: await translateText({ text, source, target, previous }) };
}

/** 204 for an unknown session too, so the app can repeat it. Open to everybody: it only frees the caller's own. */
export async function endTranslation({ caller, params }: RouteContext): Promise<RouteResult> {
  if (SESSION_ID.test(params.id)) await closeSession(caller.sub, params.id);
  return { status: 204 };
}
