import { crc32 } from 'node:zlib';
import { isSilentMp4, motionLimit } from '../../lib/dashboard/motion.js';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { catalogEntries } from './catalog.js';
import { customerHash, customerValue, isCustomerValue, listCustomers } from './customer.js';
import { forbidden, notFound, requireCustomerReader } from './deck-access.js';
import { HttpError } from './http-error.js';
import { publishListings } from './listings.js';
import { objectBody, type RouteContext, type RouteResult } from './route.js';
import { validateSlug } from './slug.js';
import { getDeck, listDecks, listUndeletedDecks } from './store.js';

const MIN_PASSWORD_LENGTH = 8;

/** A name that is a customer in the KVS, else 404. */
async function requireCustomer({ params, deps }: RouteContext): Promise<string> {
  const name = params.customer;
  if (!validateSlug(name).ok || !isCustomerValue(await deps.edgeMap.get(name))) throw notFound();
  return name;
}

/** Creates a customer or changes its password; only the hash reaches the KVS. */
export async function putCustomer({ caller, params, body, deps }: RouteContext): Promise<RouteResult> {
  if (!caller.isAdmin) throw forbidden();
  const name = params.customer;
  const check = validateSlug(name);
  if (!check.ok) throw new HttpError(400, check.reason === 'reserved' ? 'reserved' : 'invalid_slug');
  const { password } = objectBody(body);
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, 'weak_password', `password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  // A deleted deck item still owns its name (customers share the slug namespace).
  if (await getDeck(name)) throw new HttpError(409, 'deck_route', `a deck is named ${name}`);
  const current = await deps.edgeMap.get(name);
  if (current !== undefined && !isCustomerValue(current)) throw new HttpError(409, 'route_taken', `${name} is already a site path`);
  if (current === undefined) await writeLogo(name, null);
  await deps.edgeMap.put(name, customerValue(customerHash(name, password)));
  await publishListings(deps.edgeMap);
  return { status: 200, body: { customer: name, created: current === undefined } };
}

export async function deleteCustomer(ctx: RouteContext): Promise<RouteResult> {
  if (!ctx.caller.isAdmin) throw forbidden();
  const name = await requireCustomer(ctx);
  // Taken-down decks count: restoring one must not route to a customer that is gone.
  if ((await listUndeletedDecks()).some((d) => d.customer === name)) {
    throw new HttpError(409, 'customer_has_decks', `${name} still has decks (taken-down ones included)`);
  }
  await writeLogo(name, null);
  await ctx.deps.edgeMap.remove(name);
  return { status: 204 };
}

export async function getCustomers({ caller, deps }: RouteContext): Promise<RouteResult> {
  requireCustomerReader(caller);
  const decks = await listDecks();
  const names = await listCustomers(deps.edgeMap);
  const customers = names.map((name) => ({ name, decks: catalogEntries(decks, name).length }));
  return { status: 200, body: { customers } };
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
  await s3().send(new PutObjectCommand({
    ...target,
    ...condition,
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
