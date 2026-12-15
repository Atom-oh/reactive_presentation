import { PutObjectCommand } from '@aws-sdk/client-s3';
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

async function writeLogo(customer: string, logo: string | null) {
  await s3().send(new PutObjectCommand({
    Bucket: requiredEnv('BUCKET'),
    Key: `meta/customers/${customer}/logo.json`,
    Body: JSON.stringify(logo),
    ContentType: 'application/json',
    CacheControl: 'private, no-store',
  }));
}

export async function putLogo(ctx: RouteContext): Promise<RouteResult> {
  if (!ctx.caller.isAdmin) throw forbidden();
  const customer = await requireCustomer(ctx);
  const { logo } = objectBody(ctx.body);
  if (logo !== null) {
    if (typeof logo !== 'string' || logo.length > 350_000 ||
        !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(logo)) {
      throw new HttpError(400, 'invalid_logo');
    }
  }
  await writeLogo(customer, logo);
  return { status: 204 };
}
