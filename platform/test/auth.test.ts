import { describe, expect, it } from 'vitest';
import { canPublishAtAll, getCaller, requireCaller, type IdTokenVerifier } from '../api/src/auth.js';
import { HttpError } from '../api/src/http-error.js';

const ok = (claims: Record<string, unknown>): IdTokenVerifier => ({ verify: async () => claims });
const bad: IdTokenVerifier = {
  verify: async () => {
    throw new Error('Token expired');
  },
};

describe('getCaller', () => {
  it('returns null without a token header', async () => {
    expect(await getCaller({}, ok({}))).toBeNull();
    expect(await getCaller({ 'x-remarp-token': '' }, ok({}))).toBeNull();
  });

  it('maps ID token claims to a caller', async () => {
    const v = ok({ sub: 's1', name: 'Kim', email: 'k@x.io', 'cognito:groups': ['admins', 'g2'] });
    expect(await getCaller({ 'x-remarp-token': 't' }, v)).toEqual({
      sub: 's1',
      name: 'Kim',
      email: 'k@x.io',
      groups: ['admins', 'g2'],
      isAdmin: true,
    });
  });

  it('reads the header case-insensitively and falls back for missing claims', async () => {
    const c = await getCaller({ 'X-Remarp-Token': 't' }, ok({ sub: 's1', email: 'k@x.io' }));
    expect(c).toEqual({ sub: 's1', name: 'k@x.io', email: 'k@x.io', groups: [], isAdmin: false });
    const d = await getCaller({ 'x-remarp-token': 't' }, ok({ sub: 's2' }));
    expect(d).toMatchObject({ name: '', email: '' });
  });

  it('passes the raw header value to the verifier', async () => {
    let seen = '';
    await getCaller({ 'x-remarp-token': 'abc' }, { verify: async (t) => ((seen = t), { sub: 's' }) });
    expect(seen).toBe('abc');
  });

  it('throws 401 invalid_token when verification fails', async () => {
    await expect(getCaller({ 'x-remarp-token': 't' }, bad)).rejects.toMatchObject({
      status: 401,
      code: 'invalid_token',
    });
  });
});

describe('requireCaller', () => {
  it('throws 401 missing_token without a header', async () => {
    const err = await requireCaller({}, ok({})).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 401, code: 'missing_token', message: 'missing_token' });
  });

  it('returns the caller when valid', async () => {
    const c = await requireCaller({ 'x-remarp-token': 't' }, ok({ sub: 's1' }));
    expect(c.sub).toBe('s1');
  });
});

describe('canPublishAtAll', () => {
  const caller = { sub: 's', name: '', email: '', groups: [], isAdmin: false };
  it('allows anyone when no publisher group is set', () => {
    expect(canPublishAtAll(caller)).toBe(true);
  });
  it('requires the group when set', () => {
    expect(canPublishAtAll(caller, 'remarp-publishers')).toBe(false);
    expect(canPublishAtAll({ ...caller, groups: ['remarp-publishers'] }, 'remarp-publishers')).toBe(true);
  });
});
