import { randomInt } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { isSilentMp4, motionLimit } from '../../lib/dashboard/motion.js';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { catalogEntries } from './catalog.js';
import { deleteSecret, getSecret, openPassword, putSecret, routeDigest, sealPassword, secretDigests } from './customer-secrets.js';
import { KeyExistsError } from './edge-map.js';
import { canViewPasswords } from './password-view.js';
import { customerHash, customerValue, isCustomerValue, listCustomers } from './customer.js';
import { forbidden, notFound, requireCustomerReader } from './deck-access.js';
import { HttpError } from './http-error.js';
import { publishListings } from './listings.js';
import { badRequest, objectBody, type RouteContext, type RouteResult } from './route.js';
import { validateSlug } from './slug.js';
import { getDeck, listDecks, listUndeletedDecks } from './store.js';

const MIN_PASSWORD_LENGTH = 8;
// Far below the 4 KB KMS plaintext limit; nobody retypes more.
const MAX_PASSWORD_LENGTH = 128;

/** A name that is a customer in the KVS, else 404. */
async function requireCustomer({ params, deps }: RouteContext): Promise<string> {
  const name = params.customer;
  if (!validateSlug(name).ok || !isCustomerValue(await deps.edgeMap.get(name))) throw notFound();
  return name;
}

// No 0/O/1/l/I: the password is read aloud or retyped by the customer.
const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Four groups of four from 56 symbols, about 93 bits. */
export function generatePassword(): string {
  const groups = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''));
  return groups.join('-');
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

const customerExists = (name: string) => new HttpError(409, 'customer_exists', `${name} is already a customer`);
const routeTaken = (name: string) => new HttpError(409, 'route_taken', `${name} is already a site path`);

/**
 * Creates a customer or changes its password; only the hash reaches the KVS.
 * Body: `{ password }` or `{ generate: true }`, plus optional `create: true`, which refuses
 * (409 customer_exists) to touch a customer that already exists. The password is also kept
 * KMS-encrypted for getCustomerPassword; a generated one is returned in this response too.
 */
export async function putCustomer({ caller, params, body, deps }: RouteContext): Promise<RouteResult> {
  if (!caller.isAdmin) throw forbidden();
  const name = params.customer;
  const check = validateSlug(name);
  if (!check.ok) throw new HttpError(400, check.reason === 'reserved' ? 'reserved' : 'invalid_slug');
  const fields = objectBody(body);
  const create = fields.create ?? false;
  if (typeof create !== 'boolean') throw badRequest('create must be a boolean');
  let password: unknown = fields.password;
  const generated = 'generate' in fields;
  if (generated) {
    if (fields.generate !== true) throw badRequest('generate must be true');
    if (password !== undefined) throw badRequest('send either password or generate');
    password = generatePassword();
  }
  // Counted in code points and without edge whitespace, so 8 spaces or 4 emoji are not 8 characters.
  // Only a check: the gate hashes what the customer types, so the stored value is never trimmed.
  if (typeof password !== 'string' || [...password.trim()].length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, 'weak_password', `password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, 'password_too_long', `password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  // A deleted deck item still owns its name (customers share the slug namespace).
  if (await getDeck(name)) throw new HttpError(409, 'deck_route', `a deck is named ${name}`);
  const current = await deps.edgeMap.get(name);
  if (current !== undefined && !isCustomerValue(current)) throw routeTaken(name);
  if (current !== undefined && create) throw customerExists(name);
  // Encrypt before any write, so a KMS failure leaves the customer untouched.
  const ciphertext = await sealPassword(name, password);
  // A refused create must leave a concurrent winner's logo alone, so it clears the logo only after winning.
  if (current === undefined && !create) await writeLogo(name, null);
  const value = customerValue(customerHash(name, password));
  try {
    if (create) await deps.edgeMap.put(name, value, { ifAbsent: true });
    else await deps.edgeMap.put(name, value);
  } catch (error) {
    if (!(error instanceof KeyExistsError)) throw error;
    throw isCustomerValue(error.value) ? customerExists(name) : routeTaken(name);
  }
  const created = current === undefined;
  const at = new Date().toISOString();
  // The secret and the audit line come before every other write, so nothing after them can lose the password.
  // After the KVS write: a failure here only leaves a secret that no longer matches, shown as reset_required.
  let stored = true;
  try {
    await putSecret({ customer: name, ciphertext, routeDigest: routeDigest(value), updatedAt: at, updatedBy: caller.sub });
  } catch (error) {
    stored = false;
    console.error('customer secret not stored', { customer: name, error: errorName(error) });
  }
  console.info(JSON.stringify({
    event: 'customer_password_set', customer: name, sub: caller.sub, email: caller.email, created, generated, stored, at,
  }));
  // The gate already uses the new password, so these steps only report a failure instead of losing the response.
  const warnings: string[] = [];
  const attempt = async (warning: string, step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      warnings.push(warning);
      console.error('customer update step failed', { customer: name, step: warning, error: errorName(error) });
    }
  };
  if (current === undefined && create) await attempt('logo_not_cleared', () => writeLogo(name, null));
  // The customer exists in the KVS either way, so its catalog must too.
  await attempt('catalog_not_published', () => publishListings(deps.edgeMap));
  const extra = warnings.length ? { warnings } : {};
  if (!stored) {
    // The gate already uses a generated password, so hand it over rather than lock every viewer out.
    throw new HttpError(503, 'password_not_stored',
      `${name} now uses the new password, but it could not be stored for viewing; reset it again without create`,
      generated ? { customer: name, created, password, generated: true, ...extra } : { customer: name, created, ...extra });
  }
  const result = { customer: name, created, ...extra };
  return { status: 200, body: generated ? { ...result, password, generated: true } : result };
}

export async function deleteCustomer(ctx: RouteContext): Promise<RouteResult> {
  if (!ctx.caller.isAdmin) throw forbidden();
  const name = await requireCustomer(ctx);
  // Taken-down decks count: restoring one must not route to a customer that is gone.
  if ((await listUndeletedDecks()).some((d) => d.customer === name)) {
    throw new HttpError(409, 'customer_has_decks', `${name} still has decks (taken-down ones included)`);
  }
  await writeLogo(name, null);
  // Secret first: once the KVS key is gone a retry is 404 and could no longer reach the secret.
  await deleteSecret(name);
  await ctx.deps.edgeMap.remove(name);
  // A reset racing this delete can store a secret after the first delete; once the key is gone nothing reads it,
  // so this second pass only keeps an orphan password copy from lingering and may fail without undoing the delete.
  await deleteSecret(name).catch((error: unknown) => {
    console.error('customer secret not removed after delete', { customer: name, error: errorName(error) });
  });
  return { status: 204 };
}

export async function getCustomers({ caller, deps }: RouteContext): Promise<RouteResult> {
  requireCustomerReader(caller);
  // Publishing reads this list, so a secrets outage only drops the password field.
  const [decks, routes, digests] = await Promise.all([
    listDecks(),
    deps.edgeMap.list(),
    secretDigests().catch((error: unknown) => {
      console.error('customer secrets unavailable', { error: errorName(error) });
      return undefined;
    }),
  ]);
  const values = new Map(routes.map((r) => [r.key, r.value]));
  const customers = (await listCustomers(deps.edgeMap, routes)).map((name) => ({
    name,
    decks: catalogEntries(decks, name).length,
    ...(digests && { password: digests.get(name) === routeDigest(values.get(name)!) ? 'stored' : 'reset_required' }),
  }));
  // Lets the app and the dashboard hide "view" for accounts that would get password_view_denied.
  return { status: 200, body: { customers, canViewPasswords: canViewPasswords(caller) } };
}

type PasswordView =
  | { customer: string; status: 'available'; password: string; updatedAt: string }
  | { customer: string; status: 'reset_required'; reason: 'not_stored' | 'out_of_sync' };

// The path is unvalidated on 403 and 404, so its audit copy is capped (JSON.stringify escapes the rest).
const MAX_AUDITED_NAME = 128;

/** Any customer reader may see the password; every authenticated attempt is logged once, without it. */
export async function getCustomerPassword(ctx: RouteContext): Promise<RouteResult> {
  const { caller } = ctx;
  const audit = (outcome: string) => console.info(JSON.stringify({
    event: 'customer_password_view', customer: String(ctx.params.customer ?? '').slice(0, MAX_AUDITED_NAME),
    sub: caller.sub, email: caller.email, outcome, at: new Date().toISOString(),
  }));
  let view: PasswordView;
  try {
    view = await readPassword(ctx);
  } catch (error) {
    audit(error instanceof HttpError && error.status === 403 ? (error.code === 'forbidden' ? 'forbidden' : 'denied')
      : error instanceof HttpError && error.status === 404 ? 'not_found' : 'error');
    throw error;
  }
  audit(view.status === 'available' ? 'shown' : view.reason);
  return { status: 200, body: view };
}

async function readPassword(ctx: RouteContext): Promise<PasswordView> {
  requireCustomerReader(ctx.caller);
  const name = await requireCustomer(ctx);
  if (!canViewPasswords(ctx.caller)) throw new HttpError(403, 'password_view_denied', 'this account may not view customer passwords');
  const secret = await getSecret(name);
  if (!secret) return { customer: name, status: 'reset_required', reason: 'not_stored' };
  const password = await openPassword(name, secret.ciphertext);
  // The KVS decides who gets in, so the stored copy is only shown while it still opens the gate.
  return (await ctx.deps.edgeMap.get(name)) === customerValue(customerHash(name, password))
    ? { customer: name, status: 'available', password, updatedAt: secret.updatedAt }
    : { customer: name, status: 'reset_required', reason: 'out_of_sync' };
}

export async function getCustomerCatalog(ctx: RouteContext): Promise<RouteResult> {
  requireCustomerReader(ctx.caller);
  const name = await requireCustomer(ctx);
  return { status: 200, body: catalogEntries(await listDecks(), name) };
}

type Logo = string | { poster: string; video?: string; displayName?: string } | null;

function decode(value: unknown, mime: string, limit: number): Buffer {
  const prefix = 'data:' + mime + ';base64,';
  if (typeof value !== 'string' || !value.startsWith(prefix) ||
      value.length > prefix.length + 4 * Math.ceil(limit / 3)) throw new HttpError(400, 'invalid_logo');
  const encoded = value.slice(prefix.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== encoded) throw new HttpError(400, 'invalid_logo');
  return bytes;
}

function png(value: unknown): string {
  const bytes = decode(value, 'image/png', 250_000);
  if (bytes.length < 57 || bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) ||
      bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082') throw new HttpError(400, 'invalid_logo');
  let hasData = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) {
      throw new HttpError(400, 'invalid_logo');
    }
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT' && size) hasData = true;
    if (type === 'IEND') {
      if (hasData && end + 4 === bytes.length) return value as string;
      break;
    }
    offset = end + 4;
  }
  throw new HttpError(400, 'invalid_logo');
}

function parseLogo(value: unknown): Logo {
  if (value === null) return null;
  if (typeof value === 'string') return png(value);
  if (!value || typeof value !== 'object' || !('poster' in value)) throw new HttpError(400, 'invalid_logo');
  const poster = png(value.poster);
  let displayName: string | undefined;
  if ('displayName' in value) {
    if (typeof value.displayName !== 'string' || /\p{Cc}/u.test(value.displayName)) throw new HttpError(400, 'invalid_logo');
    displayName = value.displayName.trim().normalize('NFC');
    if (!displayName || displayName.length > 60) throw new HttpError(400, 'invalid_logo');
  }
  if (!('video' in value)) {
    if (!displayName) throw new HttpError(400, 'invalid_logo');
    return { poster, displayName };
  }
  if (typeof value.video !== 'string' || !isSilentMp4(decode(value.video, 'video/mp4', motionLimit))) {
    throw new HttpError(400, 'invalid_logo');
  }
  return { poster, video: value.video, displayName };
}

async function writeLogo(customer: string, logo: Logo) {
  const target = { Bucket: requiredEnv('BUCKET'), Key: `meta/customers/${customer}/logo.json` };
  let condition: { IfMatch?: string; IfNoneMatch?: string } = {};
  // Dashboard uploads only replace the artwork. Guard the read/modify/write
  // against a concurrent rename or deletion. Explicit null clears everything.
  if (logo && (typeof logo === 'string' || !logo.displayName)) {
    try {
      const current = await s3().send(new GetObjectCommand(target));
      const saved = JSON.parse(await current.Body!.transformToString());
      if (typeof saved?.displayName === 'string' && saved.displayName.trim()) {
        const artwork = typeof logo === 'string' ? { poster: logo } : logo;
        logo = { ...artwork, displayName: saved.displayName };
      }
      condition = { IfMatch: current.ETag };
    } catch (error) {
      if (!(error instanceof Error && error.name === 'NoSuchKey')) throw error;
      condition = { IfNoneMatch: '*' };
    }
  }
  // Keep the catalog label atomic with the artwork and readable via HeadObject.
  const label = logo && typeof logo === 'object' && logo.displayName || customer;
  await s3().send(new PutObjectCommand({
    ...target,
    ...condition,
    Metadata: { 'display-name': Buffer.from(label).toString('base64') },
    Body: JSON.stringify(logo),
    ContentType: 'application/json',
    CacheControl: 'private, no-store',
  }));
}

export async function putLogo(ctx: RouteContext): Promise<RouteResult> {
  if (!ctx.caller.isAdmin) throw forbidden();
  const customer = await requireCustomer(ctx);
  const { logo } = objectBody(ctx.body);
  try {
    await writeLogo(customer, parseLogo(logo));
  } catch (error) {
    if (error instanceof Error && ['PreconditionFailed', 'ConditionalRequestConflict'].includes(error.name)) {
      throw new HttpError(409, 'conflict');
    }
    throw error;
  }
  return { status: 204 };
}
