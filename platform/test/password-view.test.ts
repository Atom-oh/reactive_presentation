import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../api/src/auth.js';
import { canViewPasswords, parseDenyList } from '../api/src/password-view.js';

const SUB = '0a1b2c3d-1111-4222-8333-444455556666';
const caller = (email: string, sub = 'sub-x'): Caller => ({ sub, name: '', email, groups: [], isAdmin: false });

afterEach(() => vi.unstubAllEnvs());

describe('parseDenyList', () => {
  it('splits emails and subs, trimming and lower-casing both', () => {
    const list = parseDenyList(' Demo@AtomAI.Click , ' + SUB.toUpperCase() + ',,');
    expect([...list.emails]).toEqual(['demo@atomai.click']);
    expect([...list.subs]).toEqual([SUB]);
  });

  it('treats none as an empty list', () => {
    expect(parseDenyList('none')).toEqual({ emails: new Set(), subs: new Set() });
  });

  it.each(['demo', 'a b@c.d', 'none,demo@atomai.click'])('rejects %s', (raw) => {
    expect(() => parseDenyList(raw)).toThrow();
  });
});

describe('canViewPasswords', () => {
  it('denies the shared demo account by default, in any case and with stray spaces, and by sub', () => {
    expect(canViewPasswords(caller('demo@atomai.click'))).toBe(false);
    expect(canViewPasswords(caller('changed@else.where', 'd4a80dfc-5071-7081-26ba-fa037d655bdd'))).toBe(false);
    expect(canViewPasswords(caller(' DEMO@AtomAI.click '))).toBe(false);
    expect(canViewPasswords(caller('someone@atomai.click'))).toBe(true);
    expect(canViewPasswords(caller(''))).toBe(true);
  });

  it('follows PASSWORD_VIEW_DENY, including subs that survive an email change', () => {
    vi.stubEnv('PASSWORD_VIEW_DENY', 'guest@x.io,' + SUB);
    expect(canViewPasswords(caller('demo@atomai.click'))).toBe(true);
    expect(canViewPasswords(caller('GUEST@x.io'))).toBe(false);
    expect(canViewPasswords(caller('renamed@else.where', SUB))).toBe(false);
    vi.stubEnv('PASSWORD_VIEW_DENY', 'none');
    expect(canViewPasswords(caller('demo@atomai.click'))).toBe(true);
  });

  it.each(['', '  '])('keeps the default for a blank PASSWORD_VIEW_DENY %j instead of denying nobody', (raw) => {
    vi.stubEnv('PASSWORD_VIEW_DENY', raw);
    expect(canViewPasswords(caller('demo@atomai.click'))).toBe(false);
    expect(canViewPasswords(caller('changed@else.where', 'd4a80dfc-5071-7081-26ba-fa037d655bdd'))).toBe(false);
    expect(canViewPasswords(caller('someone@atomai.click'))).toBe(true);
  });

  it('fails closed on an unreadable list', () => {
    vi.stubEnv('PASSWORD_VIEW_DENY', 'not-an-entry');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(canViewPasswords(caller('anyone@x.io'))).toBe(false);
    error.mockRestore();
  });
});
