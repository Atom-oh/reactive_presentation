import { describe, expect, it, vi } from 'vitest';
import { customerHash, customerValue, isCustomerValue, listCustomers } from '../api/src/customer.js';
import type { EdgeMap } from '../api/src/edge-map.js';

describe('customerHash', () => {
  it.each([
    ['acme', 'correct-horse-9', '32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25'],
    ['acme', '비밀번호한글1', '590825cd3bb0faac93b1227d21701d6921abdba75033eb1c1646dbf044e4d8c2'],
    ['beta', 'correct-horse-9', '6b3aecc4658c9bcd22cb74d4836755b8444efbd07517d84675a0db8311aef8a0'],
  ])('hashes %s / %s over UTF-8', (customer, password, hex) => {
    expect(customerHash(customer, password)).toBe(hex);
  });

  it('does not trim the password', () => {
    expect(customerHash('acme', ' correct-horse-9')).not.toBe(customerHash('acme', 'correct-horse-9'));
  });
});

describe('customerValue / isCustomerValue', () => {
  it('prefixes the hash with c:', () => {
    expect(customerValue('abc')).toBe('c:abc');
    expect(isCustomerValue(customerValue('abc'))).toBe(true);
  });

  it('rejects an empty hash, other routes and a missing key', () => {
    expect(isCustomerValue('c:')).toBe(false);
    expect(isCustomerValue('d:v1-aa')).toBe(false);
    expect(isCustomerValue('p:acme:v1-aa')).toBe(false);
    expect(isCustomerValue('s')).toBe(false);
    expect(isCustomerValue(undefined)).toBe(false);
  });
});

describe('listCustomers', () => {
  it('returns the keys holding a customer value, sorted by code unit', async () => {
    const map: EdgeMap = {
      get: vi.fn(),
      put: vi.fn(),
      remove: vi.fn(),
      list: vi.fn(async () => [
        { key: 'beta', value: 'c:1' },
        { key: 'common', value: 's' },
        { key: 'acme', value: 'c:2' },
        { key: 'deck-a', value: 'p:acme:v1-aa' },
      ]),
    };
    expect(await listCustomers(map)).toEqual(['acme', 'beta']);
  });
});
