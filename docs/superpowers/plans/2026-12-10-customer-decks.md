# Customer decks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve per-customer deck lists and decks at `/<customer>/…`, opened with one shared password per customer and checked at the CloudFront edge, published with `remarp publish --customer`, without changing any public deck.

**Architecture:** The KVS gains two value kinds: `c:<hash>` for a customer and `p:<customer>:<vid>` for a customer deck. The CloudFront Function router compares the cookie `rp_c_<customer>` with the customer's hash and rewrites to the gate page, the shared list page, the customer catalog, a static prefix or the deck version. The API reads the KVS for customer checks, writes customer hashes (admin only), routes customer decks with `p:` values and rewrites every customer's catalog with the public listings. Two static pages ship to `hub/` by a CDK `BucketDeployment`.

**Tech Stack:** Existing `platform/`: TypeScript CDK, Node.js 22 Lambda, AWS SDK v3 (`@aws-sdk/client-cloudfront-keyvaluestore`), vitest + `aws-sdk-client-mock`; CloudFront Functions `cloudfront-js-2.0`; CLI in Python 3.9+ standard library; plain HTML/JS pages (SubtleCrypto).

**Spec:** `docs/superpowers/specs/2026-12-10-customer-decks-design.md` (parent: `docs/superpowers/specs/2026-12-04-presentation-platform-design.md`)

## Global Constraints

- This repository and `docs/` are public. Never write a real customer name, a real password, the account id, the user pool id or the CloudFront host into any committed file, test or PR body. The example customer is `acme` (second one `beta`); test passwords are `correct-horse-9` and `비밀번호한글1`.
- Hash: `sha256_hex("remarp-customer:" + customer + ":" + password)` over UTF-8 bytes, no trim, no normalisation. Vectors (both implementations must reproduce them):
  - `acme` / `correct-horse-9` → `32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25`
  - `acme` / `비밀번호한글1` → `590825cd3bb0faac93b1227d21701d6921abdba75033eb1c1646dbf044e4d8c2`
  - `beta` / `correct-horse-9` → `6b3aecc4658c9bcd22cb74d4836755b8444efbd07517d84675a0db8311aef8a0`
- KVS values: customer `c:<hash>`; customer deck `p:<customer>:<vid>`; public deck `d:<vid>` (unchanged); `s` and `m` unchanged.
- Cookie: name `rp_c_<customer>`, value `<hash>`, attributes exactly `Path=/<customer>/; Max-Age=2592000; Secure; SameSite=Lax`.
- Customer names follow the slug rules (`^[a-z0-9][a-z0-9-]{1,62}$`, not in `RESERVED_SLUGS`) and share the slug namespace with decks.
- Passwords are never stored, logged or returned; the API keeps only the hash in the KVS. Minimum length 8.
- Cache-Control: `hub/customer-gate.html` and `hub/customer.html` `no-store`; `meta/customers/<customer>/catalog.json` `private, max-age=60`; everything else unchanged.
- Public `meta/catalog.json`, `meta/sitemap.xml`, the hub and `robots.txt` never contain a customer name or a customer deck slug.
- Anyone with a valid ID token may create a deck for any customer (subject to `PUBLISHER_GROUP` exactly as for public decks), read any deck through the API, and list customers and customer catalogs. Only admins (`admins` group) create, re-password or delete customers.
- Public deck URLs, bytes and behaviour do not change (`verify-parity.py` must stay green).
- No new VPC, security group, load balancer or API Gateway; no Cognito self sign-up; no new AWS resource types (the second `BucketDeployment` reuses the existing provider).
- CloudFront Functions code stays within the syntax `test/router-runtime.test.ts` checks (no spread, destructuring, optional chaining, `??`, classes, async closures).
- Do not run `cdk deploy`, write to the KVS or S3, or call admin routes against AWS without the owner's go-ahead in the conversation (Task 7 asks).
- Never pipe a build or test command to `tail`/`head`; use `/home/atomoh/.tmp` for scratch, never `/tmp`.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Decisions this plan makes (within the spec's "left to the builder")

- **Customer catalogs are rewritten for every customer on every listing change.** One `publishListings(edgeMap)` replaces the four `publishSitemap(); publishCatalog();` pairs; it reads the customer list from the KVS, so a customer whose last deck went away gets `[]`.
- **`GET /api/v1/customers/{customer}/catalog` builds the list from DynamoDB** (same entries as the S3 file) instead of reading S3.
- **`GET /api/v1/customers` counts catalog entries** (live decks with a head version); admin `DELETE` counts undeleted decks (taken-down ones included), as the spec says.
- **The customer pages live in `platform/lib/customer-pages/`** and expose their pure functions so vitest can run them.
- **The CLI prints the deck URL after publish** (`URL: <base>/<customer>/<slug>/` or `URL: <base>/<slug>/`).

## Review Focus

1. A non-ASCII password: the gate page (SubtleCrypto, `TextEncoder`) and the API (`node:crypto`) must give the same hash, or nobody can open the customer (test in Task 5, vectors from Global Constraints).
2. A cookie for another customer, a cookie from before a password change, or a customer deck requested at `/<slug>/` or `/beta/<slug>/`: the gate page or 404, never the deck (test in Task 4).
3. The last deck of a customer deleted or taken down: that customer's `catalog.json` becomes `[]`, not a stale list (test in Task 2).
4. `remarp publish` of an existing customer deck without `--customer` stays a customer deck; with another customer, or `--customer` on a public deck, it is refused before any upload (test in Task 6).
5. The list page receiving the gate HTML or the hub 404 page instead of JSON: one reload, then a message, never a reload loop (test in Task 5).

---

### Task 1: EdgeMap reads and KVS read permissions

**Files:**
- Modify: `platform/api/src/edge-map.ts`
- Modify: `platform/lib/platform-stack.ts` (KVS policy statement)
- Modify test fakes so they still satisfy `EdgeMap`: `platform/test/decks.test.ts:188`, `platform/test/versions.test.ts:224`, `platform/test/deck-route.test.ts:25`
- Test: `platform/test/edge-map.test.ts`, `platform/test/stack.test.ts` (the "grants the API role" test)

**Interfaces:**
- Produces on `EdgeMap`: `get(key: string): Promise<string | undefined>` (`GetKeyCommand`; `ResourceNotFoundException` → `undefined`), `list(): Promise<{ key: string; value: string }[]>` (`ListKeysCommand`, follows `NextToken` until absent). The lazy default `edgeMap` forwards both.

- [ ] **Step 1: Write failing tests**

```ts
// edge-map.test.ts, with mockClient(CloudFrontKeyValueStoreClient)
kvs.on(GetKeyCommand, { Key: 'acme' }).resolves({ Key: 'acme', Value: 'c:abc' });
kvs.on(GetKeyCommand, { Key: 'nope' }).rejects(Object.assign(new Error('x'), { name: 'ResourceNotFoundException' }));
expect(await map.get('acme')).toBe('c:abc');
expect(await map.get('nope')).toBeUndefined();
// any other error propagates
kvs.on(ListKeysCommand).resolvesOnce({ Items: [{ Key: 'a', Value: 's' }], NextToken: 't1' })
  .resolvesOnce({ Items: [{ Key: 'acme', Value: 'c:abc' }] });
expect(await map.list()).toEqual([{ key: 'a', value: 's' }, { key: 'acme', value: 'c:abc' }]);
// stack.test.ts: the KVS statement's sorted actions become
['cloudfront-keyvaluestore:DeleteKey', 'cloudfront-keyvaluestore:DescribeKeyValueStore',
 'cloudfront-keyvaluestore:GetKey', 'cloudfront-keyvaluestore:ListKeys', 'cloudfront-keyvaluestore:PutKey']
```

- [ ] **Step 2: Run `cd platform && npx vitest run test/edge-map.test.ts test/stack.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `get` and `list` in `edge-map.ts`, add `GetKey` and `ListKeys` to the KVS statement, add `get: vi.fn(async () => undefined), list: vi.fn(async () => [])` to the three test fakes.**
- [ ] **Step 4: Run `npx vitest run > /home/atomoh/.tmp/cd-t1.log 2>&1; echo $?` and `npx tsc --noEmit`** — Expected: 0 and no type errors.
- [ ] **Step 5: Commit** `feat(platform): read KVS keys from the API`

### Task 2: Customer hash, customer routes in KVS, and one listings writer

**Files:**
- Create: `platform/api/src/customer.ts`, `platform/api/src/listings.ts`
- Modify: `platform/api/src/store.ts` (`DeckItem.customer?: string`), `platform/api/src/deck-route.ts` (`desiredRoute`), `platform/api/src/catalog.ts`, `platform/api/src/sitemap.ts`, `platform/api/src/decks.ts:140,201,217`, `platform/api/src/versions.ts:230`
- Test: `platform/test/customer.test.ts`, `platform/test/listings.test.ts`, `platform/test/deck-route.test.ts`, existing `decks.test.ts` / `versions.test.ts` catalog assertions

**Interfaces:**
- Consumes: `EdgeMap.get`, `EdgeMap.list` (Task 1).
- Produces in `customer.ts`: `customerHash(customer: string, password: string): string`, `customerValue(hash: string): string` (`c:` + hash), `isCustomerValue(v: string | undefined): v is string` (starts with `c:` and is longer than 2), `listCustomers(edgeMap: EdgeMap): Promise<string[]>` (keys whose value is a customer value, sorted by code unit).
- Produces in `catalog.ts`: `catalogEntries(decks: DeckItem[], customer: string | undefined): CatalogEntry[]` (decks with `headVid` whose `customer === customer`, same pick and order as today). `buildCatalog` and `publishCatalog` are removed. `CatalogEntry` never carries `customer`.
- Produces in `listings.ts`: `publishListings(edgeMap: EdgeMap): Promise<void>`: one `listDecks()`, then `meta/sitemap.xml` (public decks only, via `buildSitemap`), `meta/catalog.json` (`public, max-age=60`), and `meta/customers/<customer>/catalog.json` (`private, max-age=60`) for every customer in `listCustomers`. `publishSitemap` is removed; `buildSitemap` stays.
- Produces: `desiredRoute(deck)` returns `p:<customer>:<headVid>` for a live customer deck, `d:<headVid>` for a live public deck, else `undefined`.

- [ ] **Step 1: Write failing tests**

```ts
// customer.test.ts: the three vectors from Global Constraints
expect(customerHash('acme', '비밀번호한글1')).toBe('590825cd3bb0faac93b1227d21701d6921abdba75033eb1c1646dbf044e4d8c2');
expect(isCustomerValue('c:')).toBe(false); expect(isCustomerValue('d:v1-aa')).toBe(false); expect(isCustomerValue(undefined)).toBe(false);
// listCustomers over list() = [{key:'beta',value:'c:1'},{key:'common',value:'s'},{key:'acme',value:'c:2'},{key:'deck-a',value:'p:acme:v1-aa'}]
expect(await listCustomers(map)).toEqual(['acme', 'beta']);
// deck-route.test.ts
expect(desiredRoute({ ...live, customer: 'acme', headVid: 'v2-bbbbbbbb' })).toBe('p:acme:v2-bbbbbbbb');
// listings.test.ts: decks = public 'pub-a', customer 'cust-a' (acme), taken-down 'cust-b' (beta); customers acme, beta
// - meta/catalog.json slugs == ['pub-a']; its body contains neither 'acme' nor 'cust-a'
// - meta/sitemap.xml contains '/pub-a/' and not 'cust-a' or 'acme'
// - meta/customers/acme/catalog.json slugs == ['cust-a'], CacheControl 'private, max-age=60'
// - meta/customers/beta/catalog.json body is '[]'   (Review Focus 3)
```

- [ ] **Step 2: Run `npx vitest run test/customer.test.ts test/listings.test.ts test/deck-route.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement.** Replace each `publishSitemap(); publishCatalog();` pair with `await publishListings(deps.edgeMap)` (`patchDeck` takes `deps` from its context). Keep the existing public `meta/catalog.json` assertions in `decks.test.ts` and `versions.test.ts` passing.
- [ ] **Step 4: Run `npx vitest run > /home/atomoh/.tmp/cd-t2.log 2>&1; echo $?` and `npx tsc --noEmit`** — Expected: 0, clean.
- [ ] **Step 5: Commit** `feat(platform): route and list customer decks`

### Task 3: Customer API routes and customer decks on create

**Files:**
- Create: `platform/api/src/customers.ts`
- Modify: `platform/api/src/handler.ts` (route table), `platform/api/src/decks.ts` (`createDeck`)
- Test: `platform/test/customers.test.ts`, `platform/test/decks.test.ts`

**Interfaces:**
- Consumes: `customerHash`, `customerValue`, `isCustomerValue`, `listCustomers`, `catalogEntries`, `publishListings` (Task 2); `EdgeMap.get/put/remove`.
- Produces routes:
  - `PUT /api/v1/admin/customers/{customer}` body `{password}` → `putCustomer`: non-admin 403; bad name 400 `invalid_slug` / `reserved`; password not a string or shorter than 8 → 400 `weak_password`; any deck item named so (`getDeck`, deleted ones included) → 409 `deck_route`; a KVS value that is not a customer value → 409 `route_taken`; else `edgeMap.put(name, customerValue(customerHash(name, password)))`, `publishListings`, 200 `{ customer, created: boolean }`.
  - `DELETE /api/v1/admin/customers/{customer}` → `deleteCustomer`: non-admin 403; not a customer → 404; any `listUndeletedDecks()` item with that `customer` → 409 `customer_has_decks`; else `edgeMap.remove(name)`, 204.
  - `GET /api/v1/customers` → `getCustomers`: 200 `{ customers: [{ name, decks }] }`, `decks` = `catalogEntries(listDecks(), name).length`, sorted by name; never a hash.
  - `GET /api/v1/customers/{customer}/catalog` → `getCustomerCatalog`: not a customer → 404; else 200 with the bare array `catalogEntries(listDecks(), name)`.
- `createDeck` changes: after slug validation, a slug whose KVS value is a customer value → 400 `reserved`; optional `customer`: not a string, bad format, or not a customer in the KVS → 400 `unknown_customer`; the item stores `customer`. `deckView` already returns `customer` to every caller.

- [ ] **Step 1: Write failing tests**

```ts
// customers.test.ts (handler-level, like decks.test.ts)
// admin PUT acme {password:'correct-horse-9'} → 200 {customer:'acme', created:true};
//   edgeMap.put called with ('acme','c:32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25')
//   and no response body, console.log/warn/error call or put argument contains 'correct-horse-9'
// non-admin PUT → 403; password 'short' → 400 weak_password; name 'api' → 400 reserved
// a deleted deck item 'acme' → 409 deck_route; KVS 'acme' = 's' → 409 route_taken
// DELETE with a taken-down deck {customer:'acme'} → 409 customer_has_decks; with none → 204 and remove('acme')
// GET /api/v1/customers as a non-admin → 200, body has no 'c:' and no hash
// GET /api/v1/customers/beta/catalog when KVS beta is 'd:v1-aa' → 404
// decks.test.ts
// POST /api/v1/decks {slug:'deck-x', customer:'acme'} with KVS acme = 'c:…' → 201, stored item.customer === 'acme'
// POST {slug:'deck-x', customer:'nobody'} → 400 unknown_customer; POST {slug:'acme'} with KVS acme = 'c:…' → 400 reserved
// GET /api/v1/decks/deck-x as an unrelated signed-in user → 200 with customer 'acme'
```

- [ ] **Step 2: Run `npx vitest run test/customers.test.ts test/decks.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement** `customers.ts`, register the four routes, extend `createDeck`.
- [ ] **Step 4: Run `npx vitest run > /home/atomoh/.tmp/cd-t3.log 2>&1; echo $?` and `npx tsc --noEmit`** — Expected: 0, clean.
- [ ] **Step 5: Commit** `feat(platform): customer API`

### Task 4: Edge router for customer paths

**Files:**
- Modify: `platform/lib/edge/router.js`
- Test: `platform/test/router.test.ts` (and `router-runtime.test.ts` must stay green)

**Interfaces:**
- Consumes: KVS values from Tasks 2 and 3; cookie name and value from Global Constraints.
- Produces rewrites for a first segment whose value is `c:<hash>` (after the existing `..` check and 301 rule):
  - cookie `rp_c_<first>` (from `request.cookies`, which may be absent) not equal to `<hash>` → `/hub/customer-gate.html`
  - `/<c>/`, `/<c>/index.html` → `/hub/customer.html`
  - `/<c>/catalog.json` → `/meta/customers/<c>/catalog.json`
  - `/<c>/<second>/…` where KVS `<second>` is `p:<c>:<vid>` → `/decks/<second>/<vid>/…` (`index.html` appended for `/`); `.md` and hidden segments → 404 as for public decks
  - `/<c>/<second>/…` where KVS `<second>` is `s` → `/static/<second>/…`; hidden segments → 404
  - anything else under `/<c>/` → 404
  - a public path `/<slug>/` whose value is `p:…` keeps falling to the hub (→ 404), unchanged code path

- [ ] **Step 1: Write failing tests** (extend the KVS map with `acme` → `c:32bf…0b25`, `beta` → `c:6b3a…f8a0`, `cust-a` → `p:acme:v1-aaaaaaaa`, `cust-b` → `p:beta:v1-bbbbbbbb`; let `run` accept cookies as `{ rp_c_acme: { value } }`)

```ts
const OK = { rp_c_acme: { value: '32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25' } };
expect(await uriWith('/acme/', OK)).toBe('/hub/customer.html');
expect(await uriWith('/acme/index.html', OK)).toBe('/hub/customer.html');
expect(await uriWith('/acme/catalog.json', OK)).toBe('/meta/customers/acme/catalog.json');
expect(await uriWith('/acme/cust-a/', OK)).toBe('/decks/cust-a/v1-aaaaaaaa/index.html');
expect(await uriWith('/acme/cust-a/01-intro.html', OK)).toBe('/decks/cust-a/v1-aaaaaaaa/01-intro.html');
expect(await uriWith('/acme/favicon.png', OK)).toBe('/static/favicon.png');
expect(await uriWith('/acme/common/theme.css', OK)).toBe('/static/common/theme.css');
for (const u of ['/acme/', '/acme/catalog.json', '/acme/cust-a/index.html']) {
  expect(await uri(u)).toBe('/hub/customer-gate.html');                       // no cookies object at all
  expect(await uriWith(u, { rp_c_acme: { value: 'c:32bf' } })).toBe('/hub/customer-gate.html');
  expect(await uriWith(u, { rp_c_beta: OK.rp_c_acme })).toBe('/hub/customer-gate.html');
}
expect(await statusWith('/acme/cust-b/', OK)).toBe(404);                       // beta's deck under acme
expect(await statusWith('/acme/claude-code-fsi/', OK)).toBe(404);              // public deck under acme
expect(await statusWith('/acme/cust-a/_presentation.md', OK)).toBe(404);
expect(await statusWith('/acme/cust-a/.git/config', OK)).toBe(404);
expect(await statusWith('/acme/nothing-here/', OK)).toBe(404);
expect(await uri('/cust-a/')).toBe('/hub/cust-a/index.html');                  // public path → hub 404
expect(await redirect('/acme')).toEqual({ statusCode: 301, location: '/acme/' });
// existing public-deck tests unchanged
```

- [ ] **Step 2: Run `npx vitest run test/router.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement** in ES5-style code (no spread, `?.`, `??`, destructuring).
- [ ] **Step 4: Run `npx vitest run test/router.test.ts test/router-runtime.test.ts test/stack.test.ts`** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): gate customer paths at the edge`

### Task 5: Gate page, list page and their deployment

**Files:**
- Create: `platform/lib/customer-pages/customer-gate.html`, `platform/lib/customer-pages/customer.html`
- Modify: `platform/lib/platform-stack.ts` (second `BucketDeployment`)
- Test: `platform/test/customer-pages.test.ts`, `platform/test/stack.test.ts`

**Interfaces:**
- Each page has one inline `<script>`: function declarations first, then `if (typeof document !== 'undefined') init();`, so the test can evaluate the script with `new Function(script + '\nreturn {…}')()` under Node 22's global `crypto` and `TextEncoder`.
- `customer-gate.html` script functions: `customerFromPath(pathname: string): string` (first segment), `async customerHash(customer, password): Promise<string>` (SubtleCrypto SHA-256 hex over `TextEncoder` bytes), `cookieFor(customer, hash): string`. `init` reads the password, writes `document.cookie = cookieFor(…)`, sets a sessionStorage flag `rp_gate_tried_<customer>` and reloads; on load, a set flag shows "비밀번호가 맞지 않습니다" and is cleared. The password is never sent anywhere. `<meta name="robots" content="noindex">`.
- `customer.html` script functions: `deckHref(customer, slug, entry): string` (`/<customer>/<slug>/` for `index.html`, else `/<customer>/<slug>/<entry>`), `parseCatalog(text: string): CatalogEntry[] | null` (null for anything that is not a JSON array). `init` fetches `catalog.json` (relative, `cache: 'no-store'`); on null it reloads once per session (sessionStorage flag `rp_list_reload_<customer>`), and the second time shows "목록을 불러오지 못했습니다"; on success it clears the flag, clears the gate flag, and renders cards (title, description, date, duration) with `textContent` only, or "아직 장표가 없습니다" for `[]`. `noindex` as well.
- Stack: `new s3deploy.BucketDeployment(this, 'CustomerPages', { destinationBucket: bucket, destinationKeyPrefix: 'hub', prune: false, sources: [s3deploy.Source.asset(file('./customer-pages'))], cacheControl: [s3deploy.CacheControl.fromString('no-store')], contentType: 'text/html; charset=utf-8' })`.
- Copy is Korean, no em dash or middle dot.

- [ ] **Step 1: Write failing tests**

```ts
// customer-pages.test.ts
expect(await gate.customerHash('acme', '비밀번호한글1')).toBe(customerHash('acme', '비밀번호한글1')); // api/src/customer.ts
expect(await gate.customerHash('acme', 'correct-horse-9')).toBe('32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25');
expect(await gate.customerHash('acme', ' correct-horse-9')).not.toBe(await gate.customerHash('acme', 'correct-horse-9')); // no trim
expect(gate.customerFromPath('/acme/cust-a/01.html')).toBe('acme');
expect(gate.cookieFor('acme', 'ab')).toBe('rp_c_acme=ab; Path=/acme/; Max-Age=2592000; Secure; SameSite=Lax');
expect(list.deckHref('acme', 'cust-a', 'index.html')).toBe('/acme/cust-a/');
expect(list.deckHref('acme', 'vllm', 'toc.html')).toBe('/acme/vllm/toc.html');
expect(list.parseCatalog('<!doctype html><html>')).toBeNull();                 // gate or hub 404 (Review Focus 5)
expect(list.parseCatalog('{"a":1}')).toBeNull();
expect(list.parseCatalog('[]')).toEqual([]);
for (const html of [gateHtml, listHtml]) expect(html).toContain('<meta name="robots" content="noindex">');
expect(listHtml).not.toMatch(/innerHTML/);
// stack.test.ts: a Custom::CDKBucketDeployment with DestinationBucketKeyPrefix 'hub', Prune false,
// SystemMetadata { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8' };
// the existing meta/config.json deployment is unchanged
```

- [ ] **Step 2: Run `npx vitest run test/customer-pages.test.ts test/stack.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement** both pages and the deployment.
- [ ] **Step 4: Run `npx vitest run > /home/atomoh/.tmp/cd-t5.log 2>&1; echo $?`, `npx tsc --noEmit`, and `npx cdk synth -c userPoolId=ap-northeast-2_TEST -c authDomain=example-auth > /home/atomoh/.tmp/cd-synth.log 2>&1; echo $?`** — Expected: 0, clean, 0. Open both pages with `python3 -m http.server` from `platform/lib/customer-pages` and check they render without console errors (the gate form and the list's error message for a missing `catalog.json`).
- [ ] **Step 5: Commit** `feat(platform): customer gate and list pages`

### Task 6: CLI: publish --customer, customer commands, README

**Files:**
- Modify: `platform/cli/remarp_cli/publish.py` (`publish`), `platform/cli/remarp_cli/cli.py`
- Modify: `platform/cli/tests/fake_platform.py` (customers, `customer` on create, the three customer routes)
- Modify: `platform/README.md` (a "Customer decks" section: creating a customer, publishing, the URL shape, that the password is entered in the browser even by signed-in users, and `meta/customers/*/catalog.json` in the re-stamping "leave alone" list)
- Test: `platform/cli/tests/test_publish.py`, `platform/cli/tests/test_customers.py`

**Interfaces:**
- Consumes: the API routes and fields from Task 3.
- `publish(api, folder, slug, allow_common_changes=False, request_id=None, base_rev=None, write_state=True, overwrite=False, customer: Optional[str] = None) -> int`:
  - deck missing → `POST /api/v1/decks` with `customer` only when given.
  - deck exists, `customer` given and `deck.get('customer') != customer` → `CliError` naming the deck's customer (or "public"), before any upload.
  - after a publish or a "no changes" result, print `URL: <base>/<customer>/<slug>/` (customer from the deck) or `URL: <base>/<slug>/`, base from `api.session.base_url`.
- CLI: `remarp publish <dir> --customer NAME`; `remarp customer set NAME` (password twice via `getpass`, mismatch or shorter than 8 → `CliError`, then `PUT /api/v1/admin/customers/NAME`); `remarp customer remove NAME` (`DELETE`); `remarp customer list` (`GET /api/v1/customers`, one line `NAME  N decks` each, `(no customers)` when empty). Names are URL-quoted with `urllib.parse.quote(name, safe='')`.

- [ ] **Step 1: Write failing tests**

```python
# test_publish.py
def test_publish_with_customer_creates_a_customer_deck(self):  # POST body has customer 'acme'; stdout has 'URL: https://fake.test/acme/deck-a/'
def test_republish_without_customer_keeps_the_customer(self):  # seed('deck-a', DECK, customer='acme'); publish without --customer → commit sent, URL under /acme/
def test_other_customer_is_refused_before_upload(self):        # seeded customer 'acme', --customer beta → CliError mentions 'acme'; no POST .../uploads or .../versions
def test_customer_on_a_public_deck_is_refused(self):           # seeded public deck, --customer acme → CliError mentions 'public'; nothing uploaded
def test_public_publish_prints_the_public_url(self):           # 'URL: https://fake.test/deck-a/'
# test_customers.py (run through cli.main with Api patched, getpass patched)
def test_set_sends_the_password_once_and_never_prints_it(self):  # getpass → ['correct-horse-9']*2; one PUT /api/v1/admin/customers/acme {'password': 'correct-horse-9'}; password absent from stdout/stderr
def test_set_refuses_a_mismatch_or_short_password(self):         # no request sent; exit 1
def test_list_prints_names_and_counts(self):                     # 'acme  2 decks'
def test_remove_calls_delete(self):
```

- [ ] **Step 2: Run `cd platform/cli && python3 -B -m unittest discover -s tests -v > /home/atomoh/.tmp/cd-t6.log 2>&1; echo $?`** — Expected: non-zero (new tests fail).
- [ ] **Step 3: Implement** and write the README section.
- [ ] **Step 4: Run the same command** — Expected: 0, and `grep -c FAIL /home/atomoh/.tmp/cd-t6.log` prints 0.
- [ ] **Step 5: Commit** `feat(cli): customer decks`

### Task 7: Deploy to the temporary domain and verify (owner's go-ahead first)

**Files:** none committed (scratch under `/home/atomoh/.tmp`). If a fix is needed, it goes back to the owning task's files with a test.

- [ ] **Step 1: Ask the owner for the go-ahead** to deploy `RemarpPlatform`, create the test customer `acme` and publish and then delete one test deck.
- [ ] **Step 2: Record the parity baseline** by running the Step 7 command before deploying; keep its FAIL lines in `/home/atomoh/.tmp/cd-parity-before.log`. Then **deploy** following `platform/README.md` (pool id and domain looked up in the shell, logs in `/home/atomoh/.tmp`): `cdk diff` first, read its IAM section (expect only `GetKey`/`ListKeys` added and the `CustomerPages` deployment), then `cdk deploy`. Expected: exit 0.
- [ ] **Step 3: Create the test customer** with a random password generated in the shell (`python3 -c 'import secrets;print(secrets.token_urlsafe(12))'`, kept in a shell variable only): `remarp --base-url <base> customer set acme`. Compute the cookie with `python3 -c` from the same variable.
- [ ] **Step 4: Publish a test deck** `zz-customer-smoke` (an `index.html` plus one `common/` file, linking `../favicon.png` and `../index.html`) with `--customer acme`; wait about a minute for the edge.
- [ ] **Step 5: Check with curl** (`-s -o /dev/null -w '%{http_code} %{content_type}'` plus a body grep). Expected:
  - without the cookie, `/acme/`, `/acme/catalog.json` and `/acme/zz-customer-smoke/index.html` return the gate page;
  - with the cookie, the same three return the list page, a JSON array holding `zz-customer-smoke`, and the deck;
  - with the cookie, `/acme/favicon.png` returns 200 `image/png`;
  - the same deck URL with the cookie and then without returns the deck, then the gate page;
  - `/zz-customer-smoke/` returns 404;
  - `/catalog.json` and `/sitemap.xml` do not contain `acme` or `zz-customer-smoke`;
  - `GET /api/v1/customers` and `/api/v1/customers/acme/catalog` with an ID token list it;
  - after `customer set acme` with a second random password, the old cookie returns the gate page.
- [ ] **Step 6: Open `/acme/` in a browser** (headless Chromium through Playwright is fine), enter a wrong password (see the message), then the right one (see the list), and follow the card to the deck.
- [ ] **Step 7: Run the parity check** `python3 -I platform/scripts/verify-parity.py --old https://presentation.atomai.click --new <base> --repo .` — Expected: no FAIL line that is not already in `/home/atomoh/.tmp/cd-parity-before.log`.
- [ ] **Step 8: Clean up:** `DELETE /api/v1/decks/zz-customer-smoke` (the CLI has no delete command: call it with a short `python3 -c` through `remarp_cli.api.Api` and the saved session), then `remarp customer remove acme`. Check that `/acme/` now returns the hub 404.
- [ ] **Step 9: Report** the results to the owner. Do not commit logs.
