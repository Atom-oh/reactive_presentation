# Presentation platform phase 1 (platform/) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the Remarp platform (S3 + CloudFront + Lambda API + DynamoDB + a `remarp-app` client on the ttobak pool), a `remarp` CLI, and import every existing deck, verified on the temporary CloudFront domain. No DNS cutover.

**Architecture:** One CDK stack in ap-northeast-2. CloudFront is the only public entry: a CloudFront Function routes `/<first-segment>/…` through a KeyValueStore to versioned deck prefixes, static prefixes, meta files or the hub in one private S3 bucket (OAC); `/api/*` goes to a Lambda Function URL (`AWS_IAM`, OAC) where every route needs a Cognito ID token. Anonymous data (`/catalog.json`, `/config.json`) are S3 objects. Clients build decks themselves and upload by presigned PUT; the API copies into a per-attempt version prefix and then commits with a conditional transaction.

**Tech Stack:** TypeScript CDK (aws-cdk-lib 2.x, latest at execution), Node.js 22 ARM64 Lambda bundled with `NodejsFunction`, AWS SDK v3, `aws-jwt-verify`, `yaml`, vitest + `aws-sdk-client-mock`; CloudFront Functions runtime `cloudfront-js-2.0`; CLI in Python 3.9+ standard library only.

**Spec:** `docs/superpowers/specs/2026-12-04-presentation-platform-design.md`

## Global Constraints

- The demo account of the default AWS profile, region ap-northeast-2. Never write the account id or the user pool id into a committed file (`docs/` is public on Pages): pass the pool id as CDK context `userPoolId` from the shell, and keep `cdk.context.json` git-ignored.
- No VPC, no security group, no load balancer, no API Gateway, no `0.0.0.0/0`.
- Lambda Function URL `authType: AWS_IAM`, fronted by CloudFront OAC; the Lambda resource policy names the CloudFront service principal with `aws:SourceArn` = this distribution.
- S3: Block Public Access all on, `enforceSSL`, SSE-S3, no bucket policy statement with `Principal: "*"`; CloudFront reads through OAC with `aws:SourceArn`.
- DynamoDB tables encrypted (AWS-managed KMS), point-in-time recovery on, `RemovalPolicy.RETAIN`.
- Tokens travel in `X-Remarp-Token` (Cognito **ID token**). Clients send `x-amz-content-sha256` (hex SHA-256 of the body, empty-string hash for empty bodies) on POST, PUT, PATCH, DELETE.
- API base path `/api/v1`; **every route requires a valid ID token** (401 otherwise); responses `Cache-Control: private, no-store`; errors are `{error, code}` with 400, 401, 403, 404, 409, 413.
- Remarp sources stay private: the edge answers 404 for any deck path ending in `.md`; full folders download only through `GET /api/v1/decks/{slug}/files`.
- Every object the API writes into a served prefix gets `Content-Type` from its extension (`.html` `text/html; charset=utf-8`, `.css` `text/css; charset=utf-8`, `.js` `text/javascript; charset=utf-8`, `.json` `application/json`, `.svg` `image/svg+xml`, `.png`, `.jpg`, `.gif`, `.webp`, `.mp4` `video/mp4`, `.woff2` `font/woff2`, `.pdf`, `.xml` `application/xml`, `.txt` `text/plain; charset=utf-8`, `.drawio` `application/xml`, `.md` `text/markdown; charset=utf-8`, else `application/octet-stream`).
- Slug: `^[a-z0-9][a-z0-9-]{1,62}$`. Reserved: `api`, `assets`, `hub`, `download`, `static`, `meta`, `decks`, `blobs`, `login`, `admin`, plus every static prefix.
- Upload limits: 2,000 files per version, 100 MB per file, 1 GB per version (env-configurable).
- `PUBLISHER_GROUP` env, unset by default: when set, only that Cognito group may create or publish.
- The ttobak pool is only imported; the stack adds one client `remarp-app`, its managed login branding (the pool's domain uses managed login version 2, which needs a branding record per client) and SSM parameters under `/remarp/`.
- Do not run `cdk deploy`, write to the ttobak pool, or upload to S3 without the owner's go-ahead in the conversation (Task 9 asks).

## Decisions this plan makes (within the spec's "left to the builder")

- **Router contract (KVS):** key = first path segment, case-sensitive. Values: `d:<vid>` (deck; `vid` = `v<rev>-<first 8 hex of requestId>`), `s` (static prefix or root static file), `m` (meta file: `sitemap.xml`, `robots.txt`, `catalog.json`, `config.json`). Missing key → hub. Rewrites: deck → `/decks/<slug>/<vid>/<rest>`; `s` → `/static/<uri>`; `m` → `/meta/<uri>`; hub → `/hub/<uri>`. A URI ending in `/` gets `index.html`; a URI whose last segment has no `.` and no trailing slash → 301 to `<uri>/` (Pages behaves the same); a deck URI ending in `.md` → 404 (generated response).
- **No display names are stored.** `/me` reads `name` from the ID token; `catalog.json` carries no owner and no `event`/`audience`.
- **Decks table adds `entry`** (path of the entry page; default `index.html`; `vllm-on-eks` uses `toc.html`) and `icon`.
- **The CLI never builds HTML in phase 1.** Building stays with the skill's scripts; `remarp publish` uploads the folder as it is and guards against lost hand fixes (Task 8). The spec's "rebuild only changed blocks" applies to the Mac app (phase 2b).
- **Migration scope:** the 13 decks linked by hub cards (`ai-agent-cases`, `aws-landing-zone`, `checkpointless-training`, `claude-code-fsi`, `claude-code-plugin-marketplace`, `eks-automode-karpenter`, `eks-hybrid-nodes`, `eks-hybrid-nodes-1h`, `eks-migration-from-ecs`, `eks-observability-ops`, `eks-workload-identity`, `multi-region-architecture`, `vllm-on-eks`); static: `common/`, `favicon.png`, `CallOps/`, `architecture-diagrams/`, `eks-capabilities/`; meta: `robots.txt`, `sitemap.xml`; temporary hub: root `index.html`. Not migrated (repository-internal): `CLAUDE.md`, `README.md`, `ISSUES.md`, `화해.md`, `CNAME`, `docs/`, dotfiles. Parity is checked for the migrated set only.
- **Bootstrap file** `/config.json` = `{region, userPoolId, clientId, authDomain, apiVersion: 1}`, written to `meta/config.json` at deploy by a `BucketDeployment` (`Source.jsonData`), so the Mac app and CLI bootstrap from the base URL alone.

## Review Focus

1. Two commits on the same `baseRev` at once: exactly one wins; the loser gets 409, never writes into the winner's prefix (unique `vid`), and never touches KVS (test in Task 5).
2. KVS `PutKey` racing with a publish of a *different* deck (ETag mismatch): the API must retry with a fresh ETag, not fail the publish (test in Task 5).
3. A deck path with URL-encoded or Korean characters, a query string (`?theme=dark`), a subfolder without a trailing slash (`/checkpointless-training/docs`) or a `.md` file must behave as on Pages today (test in Task 2; parity in Task 9 compares status and `Content-Type` with live Pages).
4. `remarp publish` from a folder rebuilt with the stock framework, which silently reverts `common/*.js` hand fixes: the CLI must stop and list the changed `common/` files unless `--allow-common-changes` (test in Task 8).
5. An expired or wrong-client ID token, or an access token sent instead of an ID token: 401, never treated as anonymous on a write route (test in Task 3).

---

### Task 1: platform/ scaffold, slug rules and deck metadata

**Files:**
- Create: `platform/package.json`, `platform/tsconfig.json`, `platform/vitest.config.ts`, `platform/cdk.json`, `platform/.gitignore` (`node_modules`, `cdk.out`, `cdk.context.json`)
- Create: `platform/api/src/slug.ts`, `platform/api/src/metadata.ts`
- Test: `platform/test/slug.test.ts`, `platform/test/metadata.test.ts`

**Interfaces:**
- Produces: `STATIC_PREFIXES: readonly string[]` (`common`, `favicon.png`, `CallOps`, `architecture-diagrams`, `eks-capabilities`), `META_FILES = ['robots.txt','sitemap.xml']`, `RESERVED_SLUGS: ReadonlySet<string>`, `validateSlug(slug: string): { ok: true } | { ok: false; reason: 'format' | 'reserved' }`.
- Produces: `type DeckMeta = { title: string; description?: string; tags: string[]; duration?: number; level?: number; event?: string; date?: string; lang?: string }`, `parsePresentationMd(text: string): DeckMeta | null` (null when no `remarp: true` front matter). `tags` = the `blocks[].title` values.

- [ ] **Step 1: Write failing tests**

```ts
expect(validateSlug('eks-hybrid-nodes-1h')).toEqual({ ok: true });
expect(validateSlug('Eks')).toEqual({ ok: false, reason: 'format' });
expect(validateSlug('a')).toEqual({ ok: false, reason: 'format' });
expect(validateSlug('api')).toEqual({ ok: false, reason: 'reserved' });
expect(validateSlug('common')).toEqual({ ok: false, reason: 'reserved' });
// metadata: use claude-code-fsi/_presentation.md copied to platform/test/fixtures/
const m = parsePresentationMd(fixture('claude-code-fsi._presentation.md'));
expect(m?.title).toBe('Claude Code for FSI: 5호망 단말에서 AI 코딩 에이전트를 안전하게');
expect(m?.duration).toBe(90);
expect(m?.tags[0]).toBe('규제: 세 개의 문과 선행 사례');
expect(parsePresentationMd('# no front matter')).toBeNull();
```

- [ ] **Step 2: Run `cd platform && npm ci && npx vitest run test/slug.test.ts test/metadata.test.ts`** — Expected: FAIL (modules missing).
- [ ] **Step 3: Implement `slug.ts` and `metadata.ts`** (`yaml` package for front matter between the first two `---` lines).
- [ ] **Step 4: Run the same command** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): scaffold platform package with slug and deck metadata rules`

### Task 2: CloudFront Function router

**Files:**
- Create: `platform/lib/edge/router.js` (cloudfront-js-2.0; exports nothing, defines `async function handler(event)`; KVS id injected at synth by replacing the literal `__KVS_ID__`)
- Test: `platform/test/router.test.ts` (loads the file text, replaces `import cf from 'cloudfront'` with a stub whose `kvs().get(key)` reads a Map and throws for missing keys, evaluates it with `new Function`)

**Interfaces:**
- Consumes: the KVS contract in "Decisions" above.
- Produces: `platform/lib/edge/router.js` with placeholder `__KVS_ID__` for Task 7.

- [ ] **Step 1: Write failing tests** with KVS `{ common: 's', CallOps: 's', 'favicon.png': 's', 'sitemap.xml': 'm', 'catalog.json': 'm' }` plus the two decks below:

```ts
// KVS 'claude-code-fsi' = 'd:v3-0a1b2c3d', 'checkpointless-training' = 'd:v1-11111111'
expect(uri('/claude-code-fsi/01-regulation.html')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/01-regulation.html');
expect(uri('/claude-code-fsi/')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/index.html');
expect(redirect('/claude-code-fsi')).toEqual({ statusCode: 301, location: '/claude-code-fsi/' });
expect(uri('/checkpointless-training/docs/')).toBe('/decks/checkpointless-training/v1-11111111/docs/index.html');
expect(redirect('/checkpointless-training/docs')).toEqual({ statusCode: 301, location: '/checkpointless-training/docs/' });
expect(status('/claude-code-fsi/_presentation.md')).toBe(404);
expect(uri('/CallOps/PLAN.md')).toBe('/static/CallOps/PLAN.md'); // static .md stays served, as on Pages
expect(uri('/catalog.json')).toBe('/meta/catalog.json');
expect(uri('/common/theme.css')).toBe('/static/common/theme.css');
expect(uri('/favicon.png')).toBe('/static/favicon.png');
expect(uri('/sitemap.xml')).toBe('/meta/sitemap.xml');
expect(uri('/')).toBe('/hub/index.html');
expect(uri('/index.html')).toBe('/hub/index.html');
expect(uri('/assets/app.js')).toBe('/hub/assets/app.js');
expect(uri('/claude-code-fsi/media/%ED%95%9C.png')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/media/%ED%95%9C.png'); // encoding preserved
expect(querystringKept('/claude-code-fsi/01-regulation.html', { theme: { value: 'dark' } })).toBe(true);
```

- [ ] **Step 2: Run `npx vitest run test/router.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `router.js`.** Only `event.request.uri` changes; querystring untouched; a KVS miss (thrown error) means hub.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): route deck, static, meta and hub paths at the edge`

### Task 3: Token verification and caller identity

**Files:**
- Create: `platform/api/src/auth.ts`
- Test: `platform/test/auth.test.ts`

**Interfaces:**
- Produces: `type Caller = { sub: string; name: string; email: string; groups: string[]; isAdmin: boolean }`, `getCaller(headers: Record<string, string | undefined>, verifier?: IdTokenVerifier): Promise<Caller | null>` (null when no `x-remarp-token`), throws `HttpError(401,'invalid_token')` when present but invalid. `requireCaller(...)` same but throws 401 when missing. `canPublishAtAll(c: Caller, publisherGroup?: string): boolean`.
- Produces: `class HttpError extends Error { status: number; code: string }` in `platform/api/src/http-error.ts`.
- Verifier: `CognitoJwtVerifier.create({ userPoolId, tokenUse: 'id', clientId })` from env `USER_POOL_ID`, `CLIENT_ID`; tests inject a fake verifier.

- [ ] **Step 1: Write failing tests:** no header → `null` (and `requireCaller` → 401 `missing_token`); valid fake ID token → Caller with `isAdmin` true when `cognito:groups` includes `admins`; verifier throws (expired, wrong client, access token) → 401 `invalid_token`; `canPublishAtAll` true without group, false when `publisherGroup='remarp-publishers'` and caller lacks it.
- [ ] **Step 2: Run `npx vitest run test/auth.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): verify Cognito ID tokens from X-Remarp-Token`

### Task 4: API router and deck routes

**Files:**
- Create: `platform/api/src/handler.ts` (Lambda Function URL event → route table), `platform/api/src/decks.ts`, `platform/api/src/store.ts` (DynamoDB access)
- Test: `platform/test/decks.test.ts`

**Interfaces:**
- Consumes: `validateSlug`, `getCaller`/`requireCaller`, `HttpError`.
- Produces (store): `getDeck(slug): Promise<DeckItem | null>`, `putNewDeck(item): Promise<void>` (condition `attribute_not_exists(slug)` → 409 `slug_taken`), `updateDeck(slug, patch)`, `listDecks(): Promise<DeckItem[]>` (scan, filtered `takenDown <> true AND deleted <> true`), `listVersions(slug)`, `getVersion(slug, rev)`.
- `DeckItem = { slug, ownerSub, editors: string[], title, description?, tags: string[], icon?, entry: string, duration?, level?, event?, date?, headRev: number, headVid?: string, createdAt, updatedAt, takenDown?: boolean, deleted?: boolean }`. Tables: `Decks` PK `slug`; `Versions` PK `slug`, SK `rev` (number) with `vid`, `requestId`, `createdBy`, `createdAt`, `contentHash`, `fileCount`, `bytes`. A version's manifest is the S3 object `manifests/<slug>/<vid>.json`.
- Produces: `publishCatalog(): Promise<void>` in `platform/api/src/catalog.ts`: writes `meta/catalog.json` (`[{slug,title,description,tags,icon,entry,duration,level,date,updatedAt}]` of decks with a `headVid`, not taken down, not deleted; sorted by `date` desc then slug) with `Cache-Control: public, max-age=60`. Called after create-with-version, patch, delete, takedown and every commit.
- Routes in this task (all signed-in): `GET /api/v1/me`, `GET /api/v1/decks/{slug}`, `GET /api/v1/decks/{slug}/files?rev=` (presigned GETs valid 15 min from `manifests/…`; default head), `POST /api/v1/decks`, `PATCH /api/v1/decks/{slug}`, `PUT /api/v1/decks/{slug}/editors`, `DELETE /api/v1/decks/{slug}`, `POST /api/v1/decks/{slug}/takedown`.
- `takedown {hidden:true}` removes the KVS key; `{hidden:false}` writes `d:<headVid>` back.
- `PUT editors` resolves e-mails with Cognito `ListUsers` filter `email = "<e>"`; unknown e-mail → 400 `unknown_user`.
- `DELETE` sets `deleted: true` and removes the KVS key (via `edgeMap.remove(slug)` from Task 5's module; stub in this task's tests).

- [ ] **Step 1: Write failing tests** (aws-sdk-client-mock): every route without a token → 401; create as signed-in user → 201, owner = caller; reserved slug → 400 `reserved`; existing slug → 409 `slug_taken`; `PATCH` by non-owner non-editor → 403; `PUT editors` by editor (not owner) → 403; `DELETE` by admin of someone else's deck → 204, KVS remove called, catalog rewritten without it; `takedown` by non-admin → 403; takedown hidden → KVS key removed and catalog excludes it, unhide → KVS `d:<headVid>` restored; catalog JSON has no `ownerSub`, `event` or `audience`; `files` returns one presigned URL per manifest entry including `.md`; `GET /me` returns `{sub,name,isAdmin,owned:[…],editing:[…]}`; unknown route → 404.
- [ ] **Step 2: Run `npx vitest run test/decks.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): deck, editor, takedown and catalog routes`

### Task 5: Uploads, version commit, edge map and sitemap

**Files:**
- Create: `platform/api/src/versions.ts`, `platform/api/src/edge-map.ts`, `platform/api/src/sitemap.ts`
- Modify: `platform/api/src/handler.ts` (register two routes)
- Test: `platform/test/versions.test.ts`, `platform/test/sitemap.test.ts`

**Interfaces:**
- Consumes: store functions, `parsePresentationMd`, `requireCaller`.
- Produces: `edgeMap.put(key: string, value: string): Promise<void>`, `edgeMap.remove(key: string): Promise<void>` using `@aws-sdk/client-cloudfront-keyvaluestore` (`DescribeKeyValueStore` for the ETag, then `PutKey`/`DeleteKey` with `IfMatch`; on `ConflictException` re-describe and retry up to 5 times). The client needs SigV4A: add `@aws-sdk/signature-v4-crt` and import it once.
- Produces: `buildSitemap(decks: { slug: string; htmlPaths: string[] }[], baseUrl: string): string`.
- Produces: `contentTypeFor(path: string): string` in `platform/api/src/content-type.ts` (the table in Global Constraints).
- `POST /api/v1/decks/{slug}/uploads` `{files:[{path,sha256,size}]}` → `{uploads:[{sha256,url}]}` for blobs missing under `blobs/<sha256>` (HeadObject), presigned PUT valid 15 min with `x-amz-checksum-sha256` bound. Limits → 413 `too_large`.
- `POST /api/v1/decks/{slug}/versions` `{baseRev, requestId, files:[{path,sha256}]}`:
  1. owner/editor (and `canPublishAtAll`) else 403;
  2. if a version with this `requestId` exists → 200 with it;
  3. `baseRev !== headRev` → 409 `{code:'stale_base', headRev}` (early check; the transaction is the real guard);
  4. every blob exists (HeadObject) else 400 `missing_blob` with the list;
  5. `vid = 'v' + (baseRev + 1) + '-' + requestId.replace(/-/g,'').slice(0,8)`; copy blobs to `decks/<slug>/<vid>/<path>` (concurrency 32) with `MetadataDirective: REPLACE`, `ContentType: contentTypeFor(path)` and `Cache-Control: public, max-age=31536000, immutable`; write `manifests/<slug>/<vid>.json`;
  6. transactional write: `Versions` put `rev = baseRev+1` with `attribute_not_exists(rev)` + `Decks` update `headRev = :new, headVid = :vid` with condition `headRev = :base` (either fails → 409 `stale_base`; the orphan prefix is left for a later cleanup and is never routed);
  7. metadata from `_presentation.md` when present;
  8. `edgeMap.put(slug, 'd:' + vid)`;
  9. regenerate `meta/sitemap.xml` (every live deck's top-level `*.html` plus `docs/index.html` when present) and `publishCatalog()`.
- Paths are rejected with 400 `bad_path` if they contain `..`, start with `/`, or contain `\`.

- [ ] **Step 1: Write failing tests:** uploads returns URLs only for missing hashes; 2,001 files → 413; commit happy path → 201 `{rev: 1, vid}`, copies carry `ContentType` `text/css; charset=utf-8` for `common/theme.css` and `text/html; charset=utf-8` for `index.html`, KVS put `d:<vid>`, sitemap and catalog written; same `requestId` again → 200 same rev and no second copy; stale base → 409 with `headRev`; two commits on the same base with different `requestId`s → different `vid` prefixes, the one whose transaction fails gets 409 and **no** KVS put, and no copy targets the winner's prefix; KVS `ConflictException` twice then success → 201; missing blob → 400 listing it; `../x` path → 400; editor commits OK, stranger → 403. Sitemap test: entries sorted, absolute `https://presentation.atomai.click/<slug>/<file>` URLs.
- [ ] **Step 2: Run `npx vitest run test/versions.test.ts test/sitemap.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all tests `npx vitest run`** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): presigned uploads and conditional version commits`

### Task 6: CDK stack

**Files:**
- Create: `platform/bin/platform.ts`, `platform/lib/platform-stack.ts`
- Test: `platform/test/stack.test.ts` (`aws-cdk-lib/assertions`, context `userPoolId=ap-northeast-2_TEST`, `authDomain=example-auth`)

**Interfaces:**
- Consumes: `router.js` (`__KVS_ID__` replaced with the KVS ARN), API entry `platform/api/src/handler.ts`.
- Produces (stack outputs and SSM `String` parameters): `/remarp/api/base-url` (distribution domain, `https://…`), `/remarp/auth/user-pool-id`, `/remarp/auth/client-id`, `/remarp/auth/domain` (`<prefix>.auth.ap-northeast-2.amazoncognito.com`); output `BucketName`, `DistributionId`. A `BucketDeployment` writes `meta/config.json` (`Source.jsonData`) with `Cache-Control: public, max-age=300` and a KVS seed entry `config.json` → `m` (`KeyValueStore` `ImportSource` from a small JSON asset that also seeds `sitemap.xml`, `robots.txt`, `catalog.json` → `m`).
- Resources: bucket (BPA, SSE-S3, enforceSSL, versioning off, lifecycle: `blobs/` noncurrent none, deleted decks handled by API); `cloudfront.KeyValueStore`; `cloudfront.Function` (`FunctionRuntime.JS_2_0`, `keyValueStore` attached) on default behavior viewer-request; S3 origin `S3BucketOrigin.withOriginAccessControl`; `/api/*` behavior with `FunctionUrlOrigin.withOriginAccessControl`, all methods, `CachePolicy.CACHING_DISABLED`, and an origin request policy forwarding querystrings and headers `x-remarp-token`, `x-amz-content-sha256`, `content-type`; origin read timeout 60 s. Custom error response: S3 403/404 → `/hub/404.html` with status 404 (the hub ships one; the temporary hub gets a plain one from the import). Lambda: Node 22 ARM64, 1024 MB, timeout 55 s, env `USER_POOL_ID`, `CLIENT_ID`, `TABLE_DECKS`, `TABLE_VERSIONS`, `BUCKET`, `KVS_ARN`, `BASE_URL`, optional `PUBLISHER_GROUP` from context. IAM: S3 read/write on the bucket, DynamoDB on the two tables, `cloudfront-keyvaluestore:DescribeKeyValueStore|PutKey|DeleteKey` on the KVS ARN, `cognito-idp:ListUsers` on the pool ARN. IAM also allows the Lambda `s3:PutObject` on `meta/*`. Cognito: `UserPool.fromUserPoolId(...).addClient('RemarpApp', { userPoolClientName: 'remarp-app', generateSecret: false, authFlows: { userSrp: true }, oAuth: { flows: { authorizationCodeGrant: true }, scopes: [OPENID, EMAIL, PROFILE], callbackUrls: ['remarp://auth/callback'], logoutUrls: ['remarp://auth/signout'] }, supportedIdentityProviders: [COGNITO], preventUserExistenceErrors: true, enableTokenRevocation: true, idTokenValidity: 1h, accessTokenValidity: 1h, refreshTokenValidity: 30d, readAttributes and writeAttributes: name + email })` plus `CfnManagedLoginBranding` with `useCognitoProvidedValues: true` for that client.

- [ ] **Step 1: Write failing assertions:** bucket has all four BPA flags true and no policy statement with `Principal: '*'`; Lambda URL `AuthType: AWS_IAM`; a `AWS::Lambda::Permission` for `cloudfront.amazonaws.com` with `SourceArn` referencing the distribution; an OAC of type `lambda` and one of type `s3`; no `AWS::EC2::*`, no `AWS::ApiGateway*`, no `AWS::ElasticLoadBalancingV2::*` resources; the user pool client has `CallbackURLs: ['remarp://auth/callback']`, `AllowedOAuthFlows: ['code']`, `GenerateSecret: false`, `ExplicitAuthFlows` contains `ALLOW_USER_SRP_AUTH` and `ALLOW_REFRESH_TOKEN_AUTH`; a `AWS::Cognito::ManagedLoginBranding` exists; no `AWS::Cognito::UserPool` resource (pool is imported); DynamoDB tables have SSE and PITR; the four SSM parameters exist; synth fails with a clear error when `userPoolId` context is missing.
- [ ] **Step 2: Run `npx vitest run test/stack.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement the stack.**
- [ ] **Step 4: Run `npx vitest run && npx cdk synth -c userPoolId=ap-northeast-2_TEST -c authDomain=example-auth > /dev/null`** — Expected: tests PASS, synth exit 0.
- [ ] **Step 5: Commit** `feat(platform): CDK stack for CloudFront, S3, API and the remarp-app client`

### Task 7: CLI sign-in (`remarp login`, `whoami`, `logout`)

**Files:**
- Create: `platform/cli/remarp` (entry, `#!/usr/bin/env python3`), `platform/cli/remarp_cli/__init__.py`, `platform/cli/remarp_cli/srp.py`, `platform/cli/remarp_cli/session.py`, `platform/cli/remarp_cli/api.py`
- Test: `platform/cli/tests/test_srp.py`, `platform/cli/tests/test_session.py`

**Interfaces:**
- Produces: `srp.SrpClient(pool_id: str, client_id: str)` with `start() -> dict` (`USERNAME`, `SRP_A`) and `answer(challenge_params: dict, password: str, now: datetime) -> dict` (`PASSWORD_CLAIM_SIGNATURE`, `PASSWORD_CLAIM_SECRET_BLOCK`, `TIMESTAMP`, `USERNAME`), implementing Cognito's 3072-bit SRP-6a (N, g=2, HKDF info `Caldera Derived Key`, timestamp format `%a %b %-d %H:%M:%S UTC %Y` with an unpadded day).
- Produces: `session.Session(base_url: str)` with `login(username, password)`, `id_token() -> str` (refreshes with `REFRESH_TOKEN_AUTH` when under 5 minutes left), `logout()`; credentials file `~/.config/remarp/credentials.json` mode 0600, keyed by base URL; bootstrap from `GET <base>/config.json`. Cognito calls are unsigned JSON POSTs to `https://cognito-idp.<region>.amazonaws.com/` with `X-Amz-Target: AWSCognitoIdentityProviderService.InitiateAuth|RespondToAuthChallenge|RevokeToken`.
- Produces: `api.Api(session)` with `get(path)`, `post(path, body)`, `patch`, `put`, `delete`, each adding `X-Remarp-Token` and `x-amz-content-sha256`; non-2xx raises `ApiError(status, code, body)`.
- Base URL from `--base-url`, else env `REMARP_BASE_URL`, else `https://presentation.atomai.click`.

- [ ] **Step 1: Write failing tests:** SRP — with a fixed private `a`, a test-only server implementation inside the test (verifier from salt + password, server `B` from fixed `b`) computes the same session key and signature as the client; timestamp for 2026-12-04 07:05:09 UTC is `Fri Dec 4 07:05:09 UTC 2026`. Session — credentials file written with mode `0o600`; refresh happens when the stored ID token expires in 4 minutes and not when in 10 (fake HTTP transport); `x-amz-content-sha256` of `b''` equals `e3b0c442…b855`.
- [ ] **Step 2: Run `cd platform/cli && python3 -B -m unittest discover -s tests -v`** — Expected: FAIL.
- [ ] **Step 3: Implement.** Commands: `remarp login [--username]` (password via `getpass`), `remarp whoami` (prints `/me`), `remarp logout` (RevokeToken + delete entry).
- [ ] **Step 4: Run the same command** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): remarp CLI sign-in with Cognito SRP`

### Task 8: CLI publish, pull, editors and import

**Files:**
- Create: `platform/cli/remarp_cli/manifest.py`, `platform/cli/remarp_cli/publish.py`, `platform/cli/remarp_cli/importer.py`
- Modify: `platform/cli/remarp` (subcommands)
- Test: `platform/cli/tests/test_manifest.py`, `platform/cli/tests/test_publish.py`, `platform/cli/tests/test_importer.py` (fixtures built in a temp dir, fake `Api`)

**Interfaces:**
- Consumes: `api.Api`.
- Produces: `manifest.scan(folder: Path) -> list[dict]` (`path` POSIX relative, `sha256`, `size`; skips `.git`, `.DS_Store`, `__pycache__`, `*.pyc`, `.remarp-manifest.json`), `publish.publish(api, folder, slug, allow_common_changes=False, request_id=None) -> int` (rev), `publish.pull(api, slug, dest, rev=None)`, `importer.run(api, repo_root, dry_run=False) -> ImportReport`.
- `publish` flow: `GET /decks/{slug}` (404 → `POST /decks` with title from `_presentation.md` or folder name) → `GET files` of head (hashes only are used) → if any `common/` file differs from head and not `allow_common_changes`: exit 3 listing them → `POST uploads` → PUT each URL with `x-amz-checksum-sha256` → `POST versions` with a UUID `requestId` reused on retry → on 409 `stale_base` print the head rev and exit 4. Identical manifest to head → print "no changes", exit 0, no commit.
- `importer.run`: deck list = folders linked by `class="hub-card"` anchors in `index.html` (first path segment); for each, `publish` (allowing `common/` changes on first import only); for decks without `_presentation.md`, `PATCH` title, description, icon, tags (block tags) and duration text parsed from the card; `entry` from the card's href file name. Static prefixes, `robots.txt` and the root `index.html` plus a plain `404.html` (as `hub/`) go through an admin-only path: **add** `POST /api/v1/admin/static` `{files:[{path,sha256}], target:'static'|'meta'|'hub'}` to Task 5's module (same upload + copy logic and `Content-Type`, `Cache-Control: public, max-age=300`, admin only, KVS `s` for each top-level segment under `static`). `sitemap.xml` is not imported; the API generates it. Re-run publishes only changed decks.
- Commands: `remarp publish <dir> [--slug] [--allow-common-changes]`, `remarp pull <slug> [<dir>] [--rev]`, `remarp editors <slug> --add <email> | --remove <sub>`, `remarp import <repo-root> [--dry-run]`.

- [ ] **Step 1: Write failing tests:** scan skips `.DS_Store` and is stable-sorted; a changed `common/slide-framework.js` vs head → exit 3 naming it, `--allow-common-changes` → proceeds; identical manifest → no `POST versions`; 409 → exit 4; importer dry run on a fixture `index.html` with two cards and one non-card folder → 2 decks, `vllm`-style `toc.html` entry kept, non-card folder ignored unless in `STATIC_PREFIXES`; re-run with one changed file → only that deck re-published. Add the `admin/static` route test to `platform/test/versions.test.ts`: non-admin → 403; admin → objects copied and KVS `s` for `common`.
- [ ] **Step 2: Run** `cd platform/cli && python3 -B -m unittest discover -s tests -v` and `cd platform && npx vitest run` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run both** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): remarp publish, pull, editors and repository import`

### Task 9: Deploy, import and parity check on the temporary domain

**Files:**
- Create: `platform/scripts/verify-parity.py` (stdlib; `--old https://presentation.atomai.click --new <base> --repo .`; for every migrated local path plus each folder path with and without a trailing slash, request both hosts without following redirects and compare status, `Content-Type` (ignoring parameter order), `Location` (as a path) and SHA-256 of the body; then for every `href`/`src` starting with `../` in migrated HTML, resolve and GET on the new host; separately list repository-internal paths that answer 200 on the old host and 404 on the new one as expected differences; prints `PASS n / FAIL n` with failures; exit non-zero on any failure)
- Create: `platform/README.md` (deploy, context values, CLI install, rollback)
- Modify: `README.md` (one line pointing to `platform/README.md`), `CLAUDE.md` (publishing goes through `remarp publish` once cutover happens; until then Pages still serves)

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Pre-deploy security check.** `npx cdk synth` and grep the template: no `0.0.0.0/0`, no `AWS::EC2::`, Function URL `AWS_IAM`. Run `aws cognito-idp describe-user-pool --user-pool-id "$POOL" --query 'UserPool.AdminCreateUserConfig.AllowAdminCreateUserOnly'` → `true`.
- [ ] **Step 2: Ask the owner for the go-ahead to deploy** (creates CloudFront, S3, DynamoDB, Lambda, and a client on the ttobak pool). Stop until they say yes.
- [ ] **Step 3: Deploy** `POOL=$(aws cognito-idp list-user-pools --max-results 60 --region ap-northeast-2 --query "UserPools[?Name=='ttobak-user-pool'].Id | [0]" --output text)`; `DOMAIN=$(aws cognito-idp describe-user-pool --user-pool-id "$POOL" --query UserPool.Domain --output text)`; guard both against `None`; `npx cdk deploy -c userPoolId="$POOL" -c authDomain="$DOMAIN" > deploy.log 2>&1; echo $?` — Expected: `0`.
- [ ] **Step 4: Post-deploy checks:** `curl -s <base>/config.json` returns the client id; `curl -s -o /dev/null -w '%{http_code}' <base>/api/v1/me` → `401`; `aws lambda get-function-url-config` shows `AWS_IAM`; direct call to the Function URL without signing returns 403.
- [ ] **Step 5: Sign in and import.** `platform/cli/remarp --base-url <base> login` with the owner's account; `remarp import . --dry-run` lists 13 decks and the static set; then `remarp import .`.
- [ ] **Step 6: Parity.** `python3 -I platform/scripts/verify-parity.py --old https://presentation.atomai.click --new <base> --repo .` → Expected: `FAIL 0`; `<base>/claude-code-fsi/_presentation.md` → 404. Also open three decks in a browser (Playwright, headless) and confirm slides render and `?theme=dark` applies.
- [ ] **Step 7: Publish round trip.** Edit one line in a scratch copy of `eks-workload-identity`, `remarp publish` it under a test slug `zz-smoke`, check it is live at `<base>/zz-smoke/`, `remarp` stale-base retry returns exit 4, then `DELETE` it (admin) and confirm 404 from the hub route afterwards.
- [ ] **Step 8: Commit** `docs(platform): deploy guide and parity check`

---

## Self-review notes

- Spec coverage: architecture, URLs, data, auth, permissions, API, CLI, import and verification map to Tasks 1 to 9. Hub (2a), Mac platform features (2b), cutover and the skill change are later plans; Mac sign-in is `2026-12-04-remarp-mac-signin.md`.
- The spec already carries this plan's refinements (static `catalog.json`/`config.json`, auth on every route, `vid` prefixes, private `.md`, `files` route, `admin/static`, CLI does not build).
