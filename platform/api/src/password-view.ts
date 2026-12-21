import type { Caller } from './auth.js';

/** Used when PASSWORD_VIEW_DENY is unset, so a missing setting still keeps the shared demo account out. */
export const DEFAULT_PASSWORD_VIEW_DENY = 'demo@atomai.click';

const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+$/;

export const normalizeEmail = (email: string): string => email.trim().normalize('NFC').toLowerCase();

export type DenyList = { emails: ReadonlySet<string>; subs: ReadonlySet<string> };

/**
 * Comma-separated emails and Cognito subs; `none` denies nobody. A sub is listed because a user who
 * may write their own email attribute could otherwise change it to leave the list.
 */
export function parseDenyList(raw: string): DenyList {
  const emails = new Set<string>();
  const subs = new Set<string>();
  const entries = raw.split(',').map((e) => e.trim()).filter(Boolean);
  if (entries.length === 1 && entries[0].toLowerCase() === 'none') return { emails, subs };
  for (const entry of entries) {
    const lower = normalizeEmail(entry);
    if (SUB.test(lower)) subs.add(lower);
    else if (EMAIL.test(lower)) emails.add(lower);
    else throw new Error(`password view deny entry is neither an email nor a Cognito sub: ${entry}`);
  }
  return { emails, subs };
}

/**
 * Judged only from the verified ID token: `sub` and the `email` claim the pool issued.
 * Nothing the client sends in the request takes part.
 */
export function canViewPasswords(caller: Caller): boolean {
  let deny: DenyList;
  try {
    deny = parseDenyList(process.env.PASSWORD_VIEW_DENY ?? DEFAULT_PASSWORD_VIEW_DENY);
  } catch (error) {
    // The stack validates the list at synth; a broken one here fails closed instead of failing the request.
    console.error('password view deny list unreadable', { error: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
  if (deny.subs.has(caller.sub.toLowerCase())) return false;
  return !(caller.email && deny.emails.has(normalizeEmail(caller.email)));
}
