import { createHash } from 'node:crypto';
import type { EdgeMap } from './edge-map.js';

const PREFIX = 'c:';

/** sha256_hex("remarp-customer:" + customer + ":" + password) over UTF-8; the gate page must match it. */
export function customerHash(customer: string, password: string): string {
  return createHash('sha256').update(`remarp-customer:${customer}:${password}`, 'utf8').digest('hex');
}

/** The KVS value of a customer key. */
export const customerValue = (hash: string): string => `${PREFIX}${hash}`;

export const isCustomerValue = (v: string | undefined): v is string =>
  v !== undefined && v.startsWith(PREFIX) && v.length > PREFIX.length;

/** Every customer name in the KVS, sorted by code unit. */
export async function listCustomers(edgeMap: EdgeMap, items?: { key: string; value: string }[]): Promise<string[]> {
  return (items ?? await edgeMap.list())
    .filter((i) => isCustomerValue(i.value))
    .map((i) => i.key)
    .sort();
}
