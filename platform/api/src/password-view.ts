import type { Caller } from './auth.js';

/**
 * The shared demo account by email and by its Cognito sub in the production pool. The sub matters:
 * the pool's other app clients let users write their own email, which would otherwise leave the list.
 * Also used when PASSWORD_VIEW_DENY is unset, so a missing setting still keeps the account out.
 */
export const DEFAULT_PASSWORD_VIEW_DENY = 'demo@atomai.click,d4a80dfc-5071-7081-26ba-fa037d655bdd';
/** Live translation costs money and the demo account's password is published. */
export const DEFAULT_TRANSLATION_DENY = DEFAULT_PASSWORD_VIEW_DENY;

const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+$/;

export const normalizeEmail = (email: string): string => email.trim().normalize('NFC').toLowerCase();

export type DenyList = { emails: ReadonlySet<string>; subs: ReadonlySet<string> };

/**
 * Comma-separated emails and Cognito subs; `none` denies nobody. A sub is listed because a user who
 * may write their own email attribute could otherwise change it to leave the list.
 */
export function parseDenyList(raw: string, what = 'password view'): DenyList {
  const emails = new Set<string>();
  const subs = new Set<string>();
  const entries = raw.split(',').map((e) => e.trim()).filter(Boolean);
  if (entries.length === 1 && entries[0].toLowerCase() === 'none') return { emails, subs };
  for (const entry of entries) {
    const lower = normalizeEmail(entry);
    if (SUB.test(lower)) subs.add(lower);
    else if (EMAIL.test(lower)) emails.add(lower);
    else throw new Error(`${what} deny entry is neither an email nor a Cognito sub: ${entry}`);
  }
  return { emails, subs };
}

/**
 * Judged only from the verified ID token: `sub` and the `email` claim the pool issued.
 * Nothing the client sends in the request takes part.
 */
export function isAllowed(caller: Caller, raw: string | undefined, fallback: string, what: string): boolean {
  let deny: DenyList;
  try {
    // Blank counts as unset, so clearing the variable by hand keeps the default rather than denying nobody.
    deny = parseDenyList(raw?.trim() || fallback, what);
  } catch (error) {
    // The stack validates the list at synth; a broken one here fails closed instead of failing the request.
    console.error(`${what} deny list unreadable`, { error: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
  if (deny.subs.has(caller.sub.toLowerCase())) return false;
  return !(caller.email && deny.emails.has(normalizeEmail(caller.email)));
}

export const canViewPasswords = (caller: Caller): boolean =>
  isAllowed(caller, process.env.PASSWORD_VIEW_DENY, DEFAULT_PASSWORD_VIEW_DENY, 'password view');
