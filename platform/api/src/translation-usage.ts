import { setTimeout as delay } from 'node:timers/promises';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { dynamo } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { HttpError } from './http-error.js';

export const USER_LIMITS = {
  maxSessionSeconds: 3300,
  openSessions: 2,
  sessionsPerDay: 15,
  audioSecondsPerDay: 21_600,
  charactersPerDay: 200_000,
  charactersPerRequest: 1000,
};
/** All users together. Transcribe's quota of concurrent streams is shared by the whole account and region. */
export const SERVICE_LIMITS = { openSessions: 10, sessionsPerDay: 40, charactersPerDay: 1_000_000 };

const MIN_SESSION_SECONDS = 60;
const MIN_CHARGED_CHARACTERS = 20;
/** The last sentences arrive just after the audio ends. */
const TRANSLATE_GRACE_SECONDS = 60;
const DAY = 86_400;
const KST = 9 * 3600;
const KEEP_SECONDS = 3 * DAY;
/** Every sentence of every user updates the service's item. 20 calls at the same instant got through with this. */
const ATTEMPTS = 12;

/** `whisperAt`: since when the session holds its user's Whisper place. */
type OpenSession = { startedAt: number; endsAt: number; whisperAt?: number };
/** Counters only, for one user or for the service: no text, language or URL. */
type Usage = {
  id: string;
  day: number;
  starts: number;
  seconds: number;
  chars: number;
  open: Record<string, OpenSession>;
  version: number;
  expiresAt: number;
};

const SERVICE = 'service';
const userId = (sub: string) => `user#${sub}`;
const dayOf = (time: number) => Math.floor((time + KST) / DAY);
const resetsAt = (now: number) => (dayOf(now) + 1) * DAY - KST;
export const seconds = () => Math.floor(Date.now() / 1000);

export const unavailable = (retryAfter: number) =>
  new HttpError(503, 'temporarily_unavailable', 'temporarily unavailable', { retryAfter });
export const sessionEnded = () => new HttpError(409, 'session_ended', 'the session is over or unknown');
const limitReached = (limit: 'sessions' | 'audio' | 'characters', scope: 'user' | 'service', now: number) =>
  new HttpError(429, 'limit_reached', `daily ${limit} limit reached`, { limit, scope, resetsAt: resetsAt(now) });

/** Error names only: messages can quote what was sent. */
export const errorName = (e: unknown): string => (e instanceof Error ? e.name : 'unknown');

async function read(id: string, now: number): Promise<Usage> {
  const { Item } = await dynamo().send(new GetCommand({ TableName: requiredEnv('TRANSLATION_TABLE'), Key: { id }, ConsistentRead: true }));
  // SAFETY: only `change` below writes this table.
  const saved = Item as Usage | undefined;
  const today = dayOf(now);
  const usage: Usage = {
    id, day: today, starts: 0, seconds: 0, chars: 0,
    ...(saved?.day === today ? { starts: saved.starts, seconds: saved.seconds, chars: saved.chars } : {}),
    open: {},
    version: saved?.version ?? 0,
    expiresAt: now + KEEP_SECONDS,
  };
  for (const [sid, session] of Object.entries(saved?.open ?? {})) {
    if (session.endsAt + TRANSLATE_GRACE_SECONDS > now) usage.open[sid] = session;
  }
  return usage;
}

const running = (usage: Usage, now: number) =>
  Object.entries(usage.open)
    .filter(([, s]) => s.endsAt > now)
    .map(([id, { startedAt, endsAt }]) => ({ id, startedAt, endsAt }))
    .sort((a, b) => a.startedAt - b.startedAt);

/** What a session reserved today and has not used yet. */
const unused = (s: OpenSession, now: number) => (dayOf(s.startedAt) === dayOf(now) ? Math.max(0, s.endsAt - now) : 0);

const put = (usage: Usage) => ({
  Put: {
    TableName: requiredEnv('TRANSLATION_TABLE'),
    Item: { ...usage, version: usage.version + 1 },
    ConditionExpression: 'attribute_not_exists(id) OR version = :version',
    ExpressionAttributeValues: { ':version': usage.version },
  },
});

/**
 * Applies `edit` to the caller's and the service's counters in one transaction, so concurrent requests cannot
 * pass a limit together. `edit` may run again after a conflict; it throws to refuse, or returns false to write nothing.
 */
async function change(sub: string, now: number, edit: (user: Usage, service: Usage) => void | false): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const [user, service] = await Promise.all([read(userId(sub), now), read(SERVICE, now)]);
      if (edit(user, service) === false) return;
      await dynamo().send(new TransactWriteCommand({ TransactItems: [put(user), put(service)] }));
      return;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (errorName(e) !== 'TransactionCanceledException' || attempt === ATTEMPTS) {
        console.error('translation usage failed', { error: errorName(e), attempt });
        throw unavailable(2);
      }
    }
    await delay(Math.random() * 40 * attempt);
  }
}

export async function usageOf(sub: string) {
  const now = seconds();
  let user: Usage;
  try {
    user = await read(userId(sub), now);
  } catch (e) {
    console.error('translation usage failed', { error: errorName(e) });
    throw unavailable(2);
  }
  const reserved = Object.values(user.open).reduce((sum, s) => sum + unused(s, now), 0);
  return {
    used: { sessions: user.starts, audioSeconds: Math.max(0, user.seconds - reserved), characters: user.chars },
    resetsAt: resetsAt(now),
    open: running(user, now),
  };
}

/** Reserves the whole session up front: the server cannot see or stop the audio stream afterwards. */
export async function openSession(sub: string, sid: string, now: number): Promise<OpenSession> {
  let session: OpenSession = { startedAt: now, endsAt: now };
  await change(sub, now, (user, service) => {
    const mine = running(user, now);
    if (mine.length >= USER_LIMITS.openSessions) {
      throw new HttpError(409, 'too_many_sessions', 'too many open sessions', {
        retryAt: Math.min(...mine.map((s) => s.endsAt)), open: mine,
      });
    }
    if (user.starts >= USER_LIMITS.sessionsPerDay) throw limitReached('sessions', 'user', now);
    const reserve = Math.min(USER_LIMITS.maxSessionSeconds, USER_LIMITS.audioSecondsPerDay - user.seconds);
    if (reserve < MIN_SESSION_SECONDS) throw limitReached('audio', 'user', now);
    if (service.starts >= SERVICE_LIMITS.sessionsPerDay) throw limitReached('sessions', 'service', now);
    if (running(service, now).length >= SERVICE_LIMITS.openSessions) throw unavailable(30);
    session = { startedAt: now, endsAt: now + reserve };
    for (const usage of [user, service]) {
      usage.starts += 1;
      usage.seconds += reserve;
      usage.open[sid] = session;
    }
  });
  return session;
}

/** Charged before the call and kept when it fails, so failing calls are bounded too. */
export async function chargeCharacters(sub: string, sid: string, characters: number): Promise<void> {
  const now = seconds();
  const charge = Math.max(MIN_CHARGED_CHARACTERS, characters);
  await change(sub, now, (user, service) => {
    if (!user.open[sid]) throw sessionEnded();
    if (user.chars + charge > USER_LIMITS.charactersPerDay) throw limitReached('characters', 'user', now);
    if (service.chars + charge > SERVICE_LIMITS.charactersPerDay) throw limitReached('characters', 'service', now);
    user.chars += charge;
    service.chars += charge;
  });
}

/**
 * The session's turn for Whisper: how many other users asked before, and since when this one waits. With `take` the
 * session gets its user's only place; it moves there from the user's other session and keeps its turn (`moved`). The
 * place ends with whisperLeave or with the session.
 */
export async function whisperPlace(sub: string, sid: string, take: boolean): Promise<{ ahead: number; since: number; moved: boolean }> {
  const now = seconds();
  let place = { ahead: 0, since: now, moved: false };
  await change(sub, now, (user, service) => {
    const session = user.open[sid];
    if (!session || session.endsAt <= now) throw sessionEnded();
    const places = Object.values(user.open).flatMap((s) => s.whisperAt ?? []);
    const since = Math.min(now, ...places);
    const ahead = Object.entries(service.open).filter(([id, { endsAt, whisperAt }]) =>
      !user.open[id] && endsAt > now && whisperAt !== undefined && (whisperAt < since || (whisperAt === since && id < sid))).length;
    const takes = take && session.whisperAt === undefined;
    place = { ahead, since, moved: takes && places.length > 0 };
    if (!takes) return false;
    for (const { open } of [user, service]) {
      for (const id of Object.keys(user.open)) if (open[id]) delete open[id].whisperAt;
      if (open[sid]) open[sid].whisperAt = since;
    }
  });
  return place;
}

export async function whisperLeave(sub: string, sid: string): Promise<void> {
  await change(sub, seconds(), (user, service) => {
    if (user.open[sid]?.whisperAt === undefined) return false;
    for (const { open } of [user, service]) if (open[sid]) delete open[sid].whisperAt;
  });
}

/** Gives the unused seconds back. The start stays counted: its URL may have been used. */
export async function closeSession(sub: string, sid: string): Promise<void> {
  const now = seconds();
  await change(sub, now, (user, service) => {
    const session = user.open[sid];
    if (!session) return false;
    for (const usage of [user, service]) {
      usage.seconds = Math.max(0, usage.seconds - unused(session, now));
      delete usage.open[sid];
    }
  });
}
