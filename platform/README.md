# Remarp platform

Hosts the presentation decks at presentation.atomai.click and lets signed-in users publish new versions with the web dashboard, the Mac app or the `remarp` CLI. The end-user guide (Korean) is [USER_GUIDE.md](USER_GUIDE.md). Phase 1 covers the AWS stack, the API, the edge router, the CLI and the one-time import of this repository. Web login returns to the initiating hub URL. The signed-in header links to customer materials and the publishing dashboard.

How it fits together:

- CloudFront is the only public entry point. A CloudFront Function routes each request by its first path segment (read from a CloudFront KeyValueStore) to a deck version in S3, a static prefix, a meta file or the hub.
- `/api/v1/*` goes to a Lambda behind a Function URL with `AWS_IAM` auth, reached only through CloudFront origin access control. Every API route needs a Cognito ID token in `X-Remarp-Token`.
- Decks and versions live in two DynamoDB tables; files live in a private S3 bucket.
- Sign-in uses the existing `ttobak-user-pool` Cognito user pool. The stack imports the pool and adds separate `remarp-app` and `remarp-web` clients, their managed login branding and SSM parameters under `/remarp/`. Accounts are admin-created only.
- No VPC, security group, load balancer or API Gateway is created.

## Prerequisites

- Node.js 22 or later and `npm install` run once in `platform/`.
- Python 3.9 or later for the CLI and the parity script (standard library only).
- AWS credentials for the demo account in `ap-northeast-2` (the default profile).
- The pool id and the pool's domain prefix. Look them up at deploy time and keep them out of git (`docs/` is public on Pages):

```bash
POOL=$(aws cognito-idp list-user-pools --max-results 60 --region ap-northeast-2 \
  --query "UserPools[?Name=='ttobak-user-pool'].Id | [0]" --output text)
DOMAIN=$(aws cognito-idp describe-user-pool --user-pool-id "$POOL" --region ap-northeast-2 \
  --query UserPool.Domain --output text)
# An empty or None lookup clears both, so the ${POOL:?} / ${DOMAIN:?} commands below refuse to run.
[ -n "$POOL" ] && [ "$POOL" != None ] && [ -n "$DOMAIN" ] && [ "$DOMAIN" != None ] \
  || { echo "lookup failed" >&2; unset POOL DOMAIN; }
```

Before the first deploy confirm the pool still has the two settings the design relies on:

```bash
aws cognito-idp describe-user-pool --user-pool-id "${POOL:?}" --region ap-northeast-2 \
  --query 'UserPool.[AdminCreateUserConfig.AllowAdminCreateUserOnly,UserAttributeUpdateSettings.AttributesRequireVerificationBeforeUpdate]'
# expect: [true, ["email"]]
```

## Deploy

Context values (`-c key=value`):

| key | required | meaning |
| --- | --- | --- |
| `userPoolId` | yes | id of the existing user pool |
| `authDomain` | yes | the pool's managed login domain prefix (the part before `.auth.<region>.amazoncognito.com`) |
| `baseUrl` | no | public base URL used in the generated `sitemap.xml` (`robots.txt` is copied from the repository as is); defaults to `https://presentation.atomai.click` |
| `publisherGroup` | no | when set, only members of this Cognito group may create or publish decks |
| `passwordViewDeny` | no | comma-separated emails and Cognito subs that may never view customer passwords, or `none`; defaults to the shared demo account, by email `demo@atomai.click` and by its production-pool sub. Emails are compared case-insensitively with the `email` claim of the signature-verified ID token and subs with its `sub` claim; nothing the client sends takes part. A blank Lambda `PASSWORD_VIEW_DENY` counts as unset and keeps the default. List a sub for every account: the app clients in the shared pool let users write their own email, which would leave an email-only entry, and synth warns about a list with emails but no sub |
| `translationDeny` | no | same format and default as `passwordViewDeny`: accounts that may not use live translation, which costs money per minute. The shared demo account is refused by default because its password is published. `none` allows everyone |
| `liveWhisper` | no | `true` offers Korean captions from Whisper on TTOBAK's GPU hosts. `prepare` creates only the header secret that TTOBAK's side needs first. The default `false` creates nothing. See *Korean captions from Whisper*; commit the value in `cdk.json` whenever it changes, so that no later deploy goes back |
| `liveWhisperSecretVersion` | no | Secrets Manager VersionId of the header CloudFront sends to TTOBAK's load balancer. Set it for a rotation. Without it the header keeps the version that was current when CloudFront last changed |
| `pptxImport` | in `cdk.json` | `"true"` adds [PPTX upload and conversion](#pptx-upload-and-conversion); `"false"` adds nothing |
| `productionCertificateArn` | production only | existing us-east-1 ACM certificate covering presentation.atomai.click. Include on every production synth, diff and deploy to retain the CloudFront alias. DNS is managed separately. |

Check the template first (no AWS changes), then deploy with the output in a log and the exit code checked:

```bash
LOGDIR=$HOME/.tmp   # any directory outside the repository
cd platform
npx cdk synth -c userPoolId="${POOL:?}" -c authDomain="${DOMAIN:?}" > "$LOGDIR/synth.log" 2>&1; echo $?
npx cdk diff -c userPoolId="${POOL:?}" -c authDomain="${DOMAIN:?}" > "$LOGDIR/diff.log" 2>&1; echo $?
npx cdk deploy -c userPoolId="${POOL:?}" -c authDomain="${DOMAIN:?}" --require-approval never > "$LOGDIR/deploy.log" 2>&1; echo $?
```

`--require-approval never` is there because the output goes to a log, where CDK's interactive prompt for IAM and permission changes cannot be answered. It also skips that review, so read the IAM section of `diff.log` before you deploy.

Keep the logs outside the repository (they hold the pool id). Do not create `cdk.context.json` in git; it is ignored.

The stack outputs `DistributionDomainName`; that `https://<id>.cloudfront.net` host is the temporary domain used below as `<base>`.

## Remarp Mac installer

Only the platform deployment administrator can enable `https://presentation.atomai.click/mac/install.sh`. Before rollout, check that no existing deck, customer or CloudFront key uses the newly reserved slug `mac`. Resolve any collision before deploying. The default router returns 404 for this namespace, including stale deck mappings.

Review `tools/remarp-mac/scripts/install-personal.sh` in Atom-oh/oh-my-cloud-skills at a specific commit. Obtain the SHA-256 of the reviewed bytes independently from the release owner. Record both values for rollback. Insert these arguments immediately after the authDomain argument and before output redirection in **every** production synth, diff and deploy command above. Retain the pool, domain, publisher group and other existing context.

```bash
-c productionCertificateArn="${CERT_ARN:?}" -c remoteRelay=true \
-c macInstallerCommit="${REVIEWED_COMMIT:?}" -c macInstallerSha256="${REVIEWED_SHA256:?}"
```

The relay rollout step is not a command-line flag. It lives in `platform/cdk.json` as `remoteRelayStage` (`paths`, `urls` or `enforce`), so every synth, diff and deploy from a checkout uses the committed step. Change it only in a reviewed commit. The relay backend (`remoteRelayBackend`: `gateway`, `parallel`, `alb` or `alb-only`) is committed the same way; see *Moving the relay to an internal ALB*. Synthesis fails on a missing or unknown step, on the retired `remoteRelayEdgeUrls`/`remoteRelayEnforceEdge` flags, and on the production alias without an explicit `remoteRelay=true` (or `false` to remove the relay on purpose). A command-line `-c remoteRelayStage=…` overrides the file and is meant only for a rollback deploy, which the next commit must then record.

Synthesis uses curl to fetch the fixed raw GitHub path at the full 40-character commit. Both pins use lowercase hex. A partial pair, failed download, empty file or SHA-256 mismatch stops synthesis before deployment. The verified bytes go to a private S3 bucket under a digest prefix before CloudFront switches origins. The exact HTTPS path serves plain text directly with caching disabled and `Cache-Control: no-store`. A missing object returns 404.

After an authorized deployment, verify the response without executing it. Repeat after each update or rollback. Check for HTTP 200, the headers above and the approved digest.

```bash
(
  set -eu
  file=$(mktemp)
  trap 'rm -f "$file"' EXIT
  curl -fsS -D - -o "$file" https://presentation.atomai.click/mac/install.sh
  printf '%s  %s\n' "${REVIEWED_SHA256:?}" "$file" | shasum -a 256 -c -
)
```

Redeploy with the previous reviewed pair to roll back. Omit **both** installer arguments to disable the endpoint and verify HTTP 404 with `curl -sSI https://presentation.atomai.click/mac/install.sh`. Keep the production alias and `remoteRelay=true` in either case. Once verified and enabled, the end-user command is `curl -fsSL https://presentation.atomai.click/mac/install.sh | sh`.

## Web dashboard rollout

Run the content-review-agent gate (minimum 85) before deployment. Use the existing RemarpPlatform
stack and production context above including productionCertificateArn and the current publisherGroup.
The web client signs in at `/hub/signin/`, returns through `/hub/auth/`, and signs out
to `/`. The original same-origin path, query and fragment are kept in the tab's PKCE flow.
The previous CloudFront web callback and sign-out URLs remain registered. Direct visits
to the old Web origin and `/login/` open the existing dashboard at `/hub/mine/`.
Use the actual staging origin as baseUrl when testing.
The customer library at `/hub/customers/` uses the same reader policy as the catalog API.
It lists live decks by customer display name or path. The customer viewer checks the
existing customer password cookie when opening a deck.

The public hub stores only a display deadline for the account link. The existing isolated
Web distribution retains the session and calls the API. The four static portal routes
require COOP and COEP and deny framing. The edge blocks service worker registration on
published paths. The public hub and portal unregister old workers on entry. Previously registered workers can remain active until users visit one of these pages. Browsers blocking embedded storage
may require a storage grant or an exception in site settings. Users may need to sign in
once when moving from the previous top-level origin. After rollout, invalidate `/`,
`/index.html`, `/login/*`, `/hub/*`, `/config.json` and `/meta/config.json`. The viewer
request function rewrites `/config.json` to the CloudFront cache key `/meta/config.json`.

Web and native clients receive one-hour ID and access tokens. Automatic renewal on demand lets users keep working through a 12-hour day without signing in again. Opening another dashboard window restores the shared session. The refresh window ends 30 days after the original sign-in, and renewals do not extend it.

The API checks roles and ownership on each request. Group membership comes from the ID token. After logout or a group change, an already issued ID token can remain valid until it expires, for up to one hour.
A saved private draft belongs to one Cognito sub and slug. The browser imports plain slide text
from TXT, slides.json or a single HTML file. Review the extracted text before publishing. Files,
animations and scripts stay local. The optional notes field stays in Drafts. Publishing replaces
the entire deck with one escaped, scrollable index.html. Restore republishes a version manifest
as a new head. Desktop and CLI decks can still use the existing multi-file publication workflow.

## Post-deploy checks

CDK generates the resource names. Look them up from the stack (`RemarpPlatform`) instead of copying them from the console:

```bash
API_FN=$(aws cloudformation describe-stack-resources --stack-name RemarpPlatform --region ap-northeast-2 \
  --query "StackResources[?ResourceType=='AWS::Lambda::Function' && starts_with(LogicalResourceId, 'Api')].PhysicalResourceId | [0]" \
  --output text)
API_URL=$(aws lambda get-function-url-config --function-name "$API_FN" --region ap-northeast-2 --query FunctionUrl --output text)
ROUTER=$(aws cloudfront list-functions --query "FunctionList.Items[?contains(Name, 'RemarpPlatformRouter')].Name | [0]" --output text)
```

```bash
curl -s <base>/config.json                                   # region, userPoolId, clientId, authDomain
curl -s -o /dev/null -w '%{http_code}\n' <base>/api/v1/me    # 401 without a token
aws lambda get-function-url-config --function-name "$API_FN" --region ap-northeast-2 --query AuthType   # "AWS_IAM"
curl -s -o /dev/null -w '%{http_code}\n' "$API_URL"          # 403 when called directly without signing
```

Run the edge router against the live function for a deck, a static and a meta URI. `<slug>` is any imported deck; the expected rewrite is in each comment, `<vid>` being the deck's current version:

```bash
ETAG=$(aws cloudfront describe-function --name "$ROUTER" --stage LIVE --query ETag --output text)
for URI in /<slug>/index.html /common/theme.css /sitemap.xml; do
  printf '{"version":"1.0","context":{"eventType":"viewer-request"},"viewer":{"ip":"198.51.100.1"},"request":{"method":"GET","uri":"%s","querystring":{},"headers":{},"cookies":{}}}' "$URI" > "$LOGDIR/event.json"
  aws cloudfront test-function --name "$ROUTER" --if-match "$ETAG" --stage LIVE \
    --event-object "fileb://$LOGDIR/event.json" --query 'TestResult.[FunctionErrorMessage,FunctionOutput]'
done
# /decks/<slug>/<vid>/index.html, /static/common/theme.css, /meta/sitemap.xml
```

## CLI

`platform/cli/remarp` is a single-file launcher (standard library only); put it on `PATH` or call it by path.

```bash
platform/cli/remarp --base-url <base> login            # e-mail and password; a first login asks for a new password
platform/cli/remarp --base-url <base> whoami
platform/cli/remarp --base-url <base> publish ./my-deck --slug my-deck
platform/cli/remarp --base-url <base> pull my-deck ./my-deck-copy [--rev N]
platform/cli/remarp --base-url <base> editors my-deck --add colleague@example.com
platform/cli/remarp --base-url <base> editors my-deck --remove <sub>
platform/cli/remarp --base-url <base> logout
```

`--base-url` may also come from `REMARP_BASE_URL`; the built-in default is the production URL. `publish` uploads the folder as it is (it does not build HTML) and refuses to overwrite hand fixes it cannot account for: changed `common/` files exit with code 3 unless you pass `--allow-common-changes`.

For HTML v1 (`data-rp-format="1" data-rp-fw="4.0"`), include the runtime under `_fw/4.0/` in the deck or pass the shared framework parent directory. The CLI bundles the runtime in the version without modifying the local HTML or copying files into the source folder. Keep logos and other relative assets inside the deck. The edge allows only `remarp.js`, `theme.css`, `contract.json`, `parts.html`, `slide-renderer.js` and `export-utils.js` at that framework path, after any customer gate. A missing or empty core script or stylesheet stops CLI publication before upload.

```sh
platform/cli/remarp --base-url <base> publish ./deck-a --framework-root /path/to/framework --customer acme
```

Every `pull` and every successful `publish` leaves `.remarp-manifest.json` in the folder with the rev it holds (git ignores it, and `publish` never uploads it). `publish` only builds on that rev:

- A folder pulled or published at rev N publishes as rev N+1 only while the head is still N. If someone published in between, it exits with code 4: pull the head into a new folder, reapply your changes there and publish that folder.
- A folder with no `.remarp-manifest.json` for this slug (built locally, copied, or pulled for another slug) may create a new deck, but on a deck that already has versions it exits with code 4. Pull the deck instead, or pass `--overwrite` to replace the head with this folder.

To roll back to an older version, pull it into a new folder, delete that folder's `.remarp-manifest.json` and publish it with `--overwrite` (add `--allow-common-changes` if its `common/` differs). The result is a new rev with the old files; nothing is deleted:

```bash
platform/cli/remarp --base-url <base> pull my-deck ./my-deck-rev3 --rev 3
rm ./my-deck-rev3/.remarp-manifest.json
platform/cli/remarp --base-url <base> publish ./my-deck-rev3 --slug my-deck --overwrite
```

Deleting a deck (`DELETE /api/v1/decks/<slug>`, by its owner or an admin) is permanent in phase 1: the deck stops being served, and its slug cannot be used for a new deck.
Send `DELETE /api/v1/decks/<slug>?baseRev=N` with no body and the confirmed `headRev` as a nonnegative safe integer. A malformed revision returns 400. A newer or different live head returns 409 `stale_base` with the current `headRev`. Refetch and reconfirm before deleting. Success returns 204. Retrying a completed deletion reconciles routing and listings. Legacy requests that omit `baseRev` delete without a revision check.

After a 5xx or lost deletion response, recheck the account and GET the same deck. Only after a 404, send a bodyless `DELETE /api/v1/decks/<slug>/cleanup?baseRev=N` with the original revision. This endpoint only reconciles routing and listings for an already deleted deck. It returns 204 on success, 400 for missing or invalid revisions, 409 `not_deleted` for live decks and 409 `stale_base` for a mismatched deleted revision. Never fall back to the original DELETE for cleanup.

Admin-only import of this repository (the 12 decks linked from the hub, the static prefixes, `robots.txt` and the temporary hub page):

```bash
platform/cli/remarp --base-url <base> import . --dry-run
platform/cli/remarp --base-url <base> import .
```

Import sends only committed files. Before any upload, and in `--dry-run`, it checks every file it would send (deck folders, static prefixes, `robots.txt`, `index.html`) against `git ls-files` and `git diff HEAD`, and exits with code 1 listing any that are untracked, ignored or changed. Run it from a clean checkout, because the parity check only covers tracked files.

Import guards `common/` like `publish` once a deck has a version: a deck whose `common/` files differ from its head fails with code 3, for example after a theme or IME fix made in git. Check the change, then re-run with `--allow-common-changes`, which applies to every deck in that run:

```bash
platform/cli/remarp --base-url <base> import . --allow-common-changes
```

Import records the rev it left each deck at in `import-state.json`, next to the CLI credentials (`$XDG_CONFIG_HOME/remarp/`, default `~/.config/remarp/`), keyed by base URL. On a re-run it builds each deck on that rev, so a deck someone published on the platform since then fails with code 4 instead of being replaced; the other decks still import and the run exits non-zero. A deck that has versions but no record (an import from another machine, or before this record existed) is adopted when its head holds exactly the repository's files and fails otherwise.

### Temporary domain versus production

`<base>` is the CloudFront host while testing. `sitemap.xml` (generated from the `baseUrl` context) and `robots.txt` (copied from the repository as is) still carry the production URLs, which is intended. `presentation.atomai.click` now serves the platform, so the CLI default is production.

## Customer decks

A customer deck is served only under its customer's path and only to a browser that has entered the customer's password. Customer names follow the deck slug rules and share their namespace: a customer cannot take a deck's slug (deleted decks included), and a new deck cannot take a customer's name.

An admin creates a customer, or changes its password, with `customer set`. It asks for the password twice without showing it; the password must be 8 to 128 characters. The edge gate checks only a hash of it in the KVS. The API also keeps the password itself, encrypted with the stack's `CustomerPasswordKey` KMS key under the encryption context `purpose=remarp-customer-password, customer=<name>`, in the `CustomerSecrets` table. Once the new hash propagates, the next request must pass the new gate. Customer catalogs and deck files use `private, no-store`. `customer remove` refuses while the customer still has decks, taken-down ones included. The API lets signed-in publishers and admins list customers, read customer catalogs and download customer files without a viewer password. Set `publisherGroup` to restrict this access. By default every signed-in account is a publisher.

In the web dashboard (고객 관리), an admin types the customer password by default. A customer page holds only the customer's logo and decks, and the customer retypes the password, so a password a person chose and can pass on easily is the default. The field has a 보기 toggle and the 8-character hint, checks the API's length rule before asking for confirmation, and shows `weak_password` and `password_too_long` next to the field with the typed value kept. The secondary button 비밀번호 자동 생성해 저장 sends `generate` instead and shows the generated password once. The server minimum stays 8 characters.

API clients (the Mac app, the dashboard) use these customer password calls:

- `PUT /api/v1/admin/customers/{customer}` (admins) takes `{ "password": "..." }` (the default in the dashboard and `customer set`) or `{ "generate": true }`, and optional `"create": true`. `generate` makes a password of four groups of four characters joined by hyphens (19 characters, about 93 bits) from an unambiguous 56-symbol alphabet and returns it once as `password` with `generated: true`. `create` refuses an existing customer with 409 `customer_exists` instead of replacing its password. A typed password needs at least 8 characters, counted in code points after ignoring edge whitespace (it is stored and hashed exactly as typed), and at most 128 UTF-16 code units; `customer set` checks both before asking for the password again. Other errors: 400 `invalid_slug`, `reserved`, `weak_password`, `password_too_long`, `bad_request`; 409 `deck_route`, `route_taken`; 503 `password_not_stored` when the gate already uses the new password but the encrypted copy could not be written (the customer and its catalog exist, and a generated password is still returned in the body; reset again without `create`). Every create or reset that reaches the KVS write stores the encrypted copy and writes a `customer_password_set` audit line without the password before anything else. The later steps cannot lose the response: if clearing a new customer's logo or publishing the catalogs fails, the 200 (or 503) still carries the password and adds `warnings: ["logo_not_cleared" | "catalog_not_published"]`. Remove the logo again (the dashboard's 로고 삭제, or `PUT /api/v1/admin/customers/{customer}/logo` with `{ "logo": null }`); the catalogs are republished by the next customer change or deck publish.
- `GET /api/v1/customers` adds a top-level `canViewPasswords` (false for accounts in `passwordViewDeny`) and `password: "stored" | "reset_required"` to each customer. A customer created before passwords were kept, or whose KVS hash no longer matches the stored copy, is `reset_required`.
- `GET /api/v1/customers/{customer}/password` (anyone who may list customers) returns `{ status: "available", password, updatedAt }` or `{ status: "reset_required", reason: "not_stored" | "out_of_sync" }`, and 403 `password_view_denied` to accounts in `passwordViewDeny` (audited with outcome `denied`). Every authenticated call writes one `customer_password_view` audit line (customer, caller `sub` and email, outcome, time) to the API log, never the password. The outcome is `shown`, `not_stored`, `out_of_sync`, `denied`, `forbidden` (outside `publisherGroup`), `not_found` (not a customer; the name is capped at 128 characters) or `error` (DynamoDB, KMS or KVS failure). A call without a valid token is 401 before any caller is known, and a path segment that is not valid percent-encoding is a plain 404 before routing; neither is audited.

Who may view customer passwords is the owner's decision: every signed-in account of the user pool, however it signs in, may view them in the app and the dashboard, except the accounts in `passwordViewDeny` (by default only the shared demo account). The pool is shared with other apps, so this covers their users too. The deny list only blocks `GET /api/v1/customers/{customer}/password`: a denied account can still list customers, read customer catalogs and download customer files, as every customer reader can. Narrow the readers themselves with `publisherGroup`.

```bash
platform/cli/remarp --base-url <base> customer set acme
platform/cli/remarp --base-url <base> customer list       # acme  2 decks
platform/cli/remarp --base-url <base> customer remove acme
```

Any publisher may publish a deck for an existing customer. `--customer` only decides what a new deck becomes; a later `publish` without it keeps the deck's customer. `publish` refuses, before uploading anything, a `--customer` that differs from the deck's customer or that names a customer for a public deck: a deck never moves between customers or between public and customer, so publish it under another slug instead.

```bash
platform/cli/remarp --base-url <base> publish ./deck-a --customer acme
# URL: <base>/acme/deck-a/
```

URLs:

- `<base>/acme/` lists the customer's decks; `<base>/acme/<slug>/` is a deck. The same deck is not served at `<base>/<slug>/` or under another customer's path.
- The password is entered in the browser, on the page shown in place of any `<base>/acme/...` URL until it is entered, even by users signed in to the CLI or the platform: a Cognito sign-in does not open customer pages. The page sets the cookie `rp_c_acme` for `/acme/` for 30 days (Safari may expire cookies written by a page after 7 days). It needs HTTPS, which the CloudFront host and the production URL both provide.
- The public catalog, `sitemap.xml`, the hub and `robots.txt` never name a customer or a customer deck. The customer's list comes from `meta/customers/acme/catalog.json`, rewritten whenever the decks listed change.

### Customer display name and logo

After deployment, an administrator can set or change the display name for an existing customer with
`PUT /api/v1/admin/customers/{customer}/logo`. Replace the placeholder with the full PNG data URL
and send the following JSON body.

```json
{
  "logo": {
    "poster": "data:image/png;base64,<base64 PNG>",
    "displayName": "예시기업"
  }
}
```

The API trims the name and normalizes it to NFC. It accepts 1–60 UTF-16 code units and rejects
control characters. For a motion logo, include a silent MP4 data URL in `logo.video` alongside
the PNG poster. A successful update returns HTTP 204. Reload the customer page and verify the
heading `예시기업 전용 발표자료`. The name in the customer's `logo.json` also enables filename
formatting for deck titles and moves a trailing YYYYMMDD into the date when the catalog lacks one.
Deck URLs stay the same.

Replacing a PNG or video in the dashboard preserves the stored display name. The API also
preserves it when receiving a PNG data URL string or a poster and video without a display name.
If a concurrent update returns HTTP 409, check the latest branding before retrying.
The dashboard's 로고 삭제 action sends `{"logo":null}` and clears both artwork and display name.
The page returns to `장표 목록` and the original catalog titles. To restore the name, submit the
poster and display name together through the admin API again.

## Unreleased decks

A deck can be uploaded before anyone may open it. `POST /api/v1/decks` with `"unreleased": true` creates it that way, before its first version, so no version is ever live in between. Remarp for Mac calls this 비공개 게시.

- While a deck is unreleased it has no key in the key-value store. Its public or customer address, every file under it and its PDF answer 404. `listDecks` leaves it out, so it is in no catalog, sitemap, customer page, customer library or count. The API answers 404 for it to everyone except its owner, the editors its owner added and admins. They read it through the API, for example with `remarp pull` or by opening it in the Mac app.
- New versions, restores and web publishes of an unreleased deck keep it unreleased. A commit that sends `"unreleased": true` is refused with 409 `released` when the deck was released in the meantime. The Mac app, the dashboard and the CLI send it for a deck they read as unreleased.
- `POST /api/v1/decks/{slug}/release` with `{ "baseRev": N }` makes it live at the address and for the audience it was created with. Only the owner may call it, with publish permission. A version newer than N is refused with 409 `stale_base`, and a deck an admin took down with 403 `taken_down`. It can be repeated after a failure.
- The release stores N as `releasedRev`. Versions before it were never public: the API leaves them out of the version list and answers 404 for their files to everyone without privileges.
- A released deck never becomes unreleased again. The route, the listings, `/files` and the PDF all follow the one head version, so a public deck cannot keep its old version live while a newer one waits. Use a new address for the private copy.
- The slug is taken from the start: another publisher who asks for it gets 409 `slug_taken`, without a title or owner.
- `GET /api/v1/workspace` answers `unreleasedDecks: true`. An API without it ignores the field and would create a public deck, so clients check it and the `unreleased` of the created deck before they upload.

This is not the Markdown draft of the web dashboard (`/api/v1/drafts`), which is text that was never published.

## Shared PDF rollout

The **PDF로 저장** buttons (hub, customer list, decks with the direct-link viewer) all call `common/share-pdf.js`. It downloads the deck's stored PDF when there is one and opens the browser's print dialog otherwise. A deck's PDF is the object `decks/<slug>/<headVid>/<slug>.pdf`, so it is served at `/<slug>/<slug>.pdf` or `/<customer>/<slug>/<slug>.pdf` behind the deck's own route and password. Every publish and restore queues a new one, which is ready within a few minutes; until then the button prints. The stored PDF is always the full deck, also from a block's own button.

To update only the button behaviour, publish the script; no stack deployment is needed. Browsers and CloudFront pick it up within 10 minutes:

```bash
aws s3 cp common/share-pdf.js "s3://${BUCKET:?}/static/common/share-pdf.js" --region ap-northeast-2 \
  --content-type 'application/javascript; charset=utf-8' --cache-control 'public, max-age=300'   # BUCKET: stack output BucketName
```

### Generated PDFs

The Decks table's stream reports each new live version to `DeckPdfStart`, which starts `DeckPdf` (`platform/pdf`, a container image with Chromium and Korean fonts). `DeckPdf` opens the version's own files, shows each slide with its fragments and canvas steps played, and writes one page per slide. Tabs, quizzes, steppers and canvases started with a Play button are printed in their opening state. Content that scrolls inside a slide is cut at the slide's edge. A page without slides, such as a document, is printed in full.

- The PDF belongs to the version: a new version gets its own, a takedown or delete removes its route, an unreleased deck's PDF has no route until the release, and a password deck's PDF stays behind the password. A deck that ships its own `<slug>.pdf` keeps that file. The file name carries the title the deck had when the version went live.
- A failed render never fails a publish. It is retried once; then the button keeps printing. The log of `DeckPdf` has the error, and the backfill script lists every deck without a PDF.
- Deck scripts run in this browser. They reach the deck's own files, the public site and a few font and library CDNs (`CDN_HOSTS` in `render.mjs`). In case a deck breaks out of the browser, `DeckPdf` has no access of its own: `DeckPdfStart` hands it credentials for that one version's folder, and tenant isolation gives every deck its own execution environment.

After the first deployment, and whenever a PDF is missing, run the backfill. The values are stack outputs:

```bash
cd platform
export AWS_REGION=ap-northeast-2 BUCKET=<BucketName> TABLE_DECKS=<DecksTableName> PDF_FUNCTION=<PdfFunctionName>
npx tsx scripts/backfill-pdfs.ts --dry-run   # lists each live deck's PDF link: ready or missing
npx tsx scripts/backfill-pdfs.ts             # queues the missing ones, five at a time
```

Queued decks wait with credentials that last an hour, so with more than about a hundred missing PDFs, run the backfill again for the rest. To render a PDF again, delete the object and run the backfill. To try the renderer on a local folder, run `npm ci` in `platform/pdf`, then `node local.mjs <output folder> <deck folder>`; `node --test` runs the tests. Both use `CHROMIUM` as the browser's path when it is set. The deployment builds the image, so it needs Docker.

First-time rollout of the button:

1. Request the upload for `common/share-pdf.js` with `POST /api/v1/admin/uploads`, upload the blob if requested, then publish that file with `POST /api/v1/admin/static` (target `static`). Check that CloudFront returns HTTP 200 and JavaScript at `/common/share-pdf.js`. The repository import above uploads static assets first, processes all 12 decks with the common-file and revision guards, then writes the hub. Use that command only when the full import is intended.
2. Deploy the platform stack. CDK's `CustomerPages` writes the hub and customer HTML, and the versions API supplies the direct-link viewer. If the script is unavailable, the pages keep their deck links and omit the PDF buttons. Reload after the script is available.
3. Once the API is live, follow the viewer refresh procedure below for direct links. Existing decks can already be exported from the public and customer lists. Without a stored PDF, a block's own button prints only that block; use the list to print the full presentation.

For the local browser regression tests, install Python packages `playwright` and `PyMuPDF`, run `python3 -m playwright install chromium`, then run `python3 platform/scripts/test_share_pdf.py` from the repository root. The tests serve local fixtures, download a stored PDF, and inspect the printed one, including link annotations.

## Mobile slide viewer

The versions API appends the mobile viewer to the serving copy of SlideFramework at `common/slide-framework.js` or `_fw/4.0/remarp.js`. A Mac upload, CLI publish, import or restore that creates a new version goes through the same step. The manifest and its hashes describe the uploaded sources. Authenticated downloads of those two paths use the original blobs. Standalone HTML, including the web dashboard's own responsive slides, passes through intact.

Deploy the updated API first. Existing version URLs keep their current content until a new revision becomes head. For each CLI-managed slide deck, use an empty destination and the latest CLI to republish the exact head.

```bash
platform/cli/remarp --base-url <base> pull <slug> <folder>
platform/cli/remarp --base-url <base> publish <folder> --refresh-viewer
```

The flag requests a new revision even for identical sources. The pulled base revision, customer assignment and common-file checks still apply. A normal publish of identical sources skips the commit. For a Mac-managed deck, publish the next actual change from the owning Mac project. The app skips unchanged uploads and rejects an unexpected server revision after another client publishes.

## Parity check

Compares the live GitHub Pages site with the platform host on the migrated set (status, `Content-Type`, `Location`, SHA-256 of the body; `sitemap.xml` by its `<loc>` set; every `../` link in migrated HTML). Where Pages answers 200 it also checks `Cache-Control`: the platform fails if it sends `immutable` or a browser `max-age` longer than Pages' (or none when Pages sends one):

```bash
python3 -I platform/scripts/verify-parity.py --old https://presentation.atomai.click --new <base> --repo .
```

It prints `PASS n / FAIL n` and one line per failure, and exits non-zero on any failure. Paths with a `.` or `_` segment must answer 404 on both hosts. These answer 200 on Pages, must answer 404 (or 301 to a 404) on the platform, and are listed as expected differences with a tag:
- `internal`: repository-internal files (`CLAUDE.md`, `README.md`, `ISSUES.md`, `CNAME`, `docs/`, `platform/` and so on).
- `deck-md`: deck `.md` sources, which stay private.
- `readme-index`: folders Pages renders from a `README.md` because they have no `index.html`.
- `extensionless`: `X` for `X.html` and extensionless files, because the platform redirects `X` to `X/`.

For a deck runtime served with status 200 on both hosts, the `mobile-viewer` tag requires the exact Pages source plus the local API viewer and its checksum. Content type and cache checks still apply. `sitemap.xml` passes when it lists every page the Pages sitemap lists. Extra pages are printed. A `Content-Type` mismatch is reported with both values.

Run it once the edge has settled. After an import, publish or delete a route usually answers consistently within a minute (23 to 39 seconds in testing, occasionally longer); until then, some edge hosts still answer from the old route and show up as failures. The sitemap is cached for up to 5 minutes.

Unit tests (no network): `python3 -B -m unittest discover -s platform/scripts -p 'test_verify_parity.py'`.

## Re-stamping stored objects

A normal CLI publish with identical content skips the commit, so a change to `contentTypeFor` (`api/src/content-type.ts`) or to a `Cache-Control` value reaches only files published afterwards. Existing objects keep their old headers until they are re-stamped in place (done by hand after the content-type change, and needed again after the deck cache change; no script is checked in):

- For each object whose header changed, copy it onto itself with the new value: `aws s3api copy-object --bucket <bucket> --key <key> --copy-source '<bucket>/<url-encoded key>' --metadata-directive REPLACE --content-type '<type>' --cache-control '<value>'`. `REPLACE` drops the old metadata, so always pass both headers.
- Which objects: everything under `decks/` gets `public, max-age=0, must-revalidate, s-maxage=31536000`, except the decks of a customer, which get `private, no-store`; `static/`, `hub/` and `meta/robots.txt` get `public, max-age=300`. The type is `contentTypeFor` of the key's file name. Leave these alone:
  - `meta/sitemap.xml`, `meta/catalog.json` and `meta/customers/*/catalog.json`, rewritten by every publish;
  - `meta/config.json`, written by the deploy;
  - `hub/customer-gate.html` and `hub/customer.html`, written by the deploy with `no-store`, because they are served at customer URLs and a cached copy would outlive a password change.
- Then invalidate the edge copies: `aws cloudfront create-invalidation --distribution-id <DistributionId output> --paths '/*'`.

`<bucket>` and `<DistributionId output>` are the stack outputs `BucketName` and `DistributionId`. List the keys first (`aws s3api list-objects-v2 --bucket <bucket> --prefix decks/`) and run the copies on a dry list before the real one.

## Rollback

`cd platform && npx cdk destroy -c userPoolId="$POOL" -c authDomain="$DOMAIN"` removes the distribution, Lambda, key-value store, the `remarp-app` client, its branding and the SSM parameters. `presentation.atomai.click` now points at this distribution, so destroying the stack takes the public site offline.

Deploying an older commit is different. Before deploying any commit from before customer decks while customer decks exist, take down every customer deck (or delete it). Code from before customer decks does not know about them: its `reconcileRoute` writes `d:<vid>` for a customer deck on its next commit or restore, which serves it at the public `/<slug>/` with no password, and its listings put every live deck, customer decks included, in the public `catalog.json` and `sitemap.xml`. A takedown removes the deck's key-value store entry, and the older listings skip taken-down decks. Restore the decks only after deploying this code again, because a restore under the older code is itself one of those writes.

The same applies to unreleased decks: code from before them ignores `unreleased`, lists the deck on the next publish of any deck and routes it on its own next commit. Take down every deck with `unreleased = true` before deploying such a commit.

The S3 bucket and both DynamoDB tables (`RETAIN`) stay behind with the imported content. To remove them by hand: empty and delete the bucket, then delete the two tables. A later deploy does not reuse them: it creates a new, empty bucket and tables under new generated names, so delete the old ones by hand when you no longer need them.

## Production cutover

Check the current Route 53 CNAME and save its target and TTL. Deploy with `-c productionCertificateArn="${CERT_ARN:?}"` in addition to the existing context. Wait for CloudFront to reach Deployed. Verify TLS and the production host with curl --connect-to against the distribution, then check parity and authentication before changing the CNAME. Keep GitHub Pages available for rollback. If verification fails after switching, restore the previous CNAME and TTL and keep the alias during DNS propagation. The destroy command above is only for retiring an unused stack.

### Internet phone remote (opt in)

The CDK context `-c remoteRelay=true` adds a WebSocket API, one CSP-pinned phone
page, a TTL table and a Secrets Manager secret. CloudFront serves both on the
platform domain: `/relay/` (the page, from an `AWS_IAM` Function URL behind OAC)
and `/relay/ws` (the WebSocket API). The default stack omits those resources.
The slug `relay` is reserved and the router answers 404 for the rest of `/relay`.
The relay reserves 12 Lambda concurrency units. The regional quota must leave
at least 100 unreserved units after this reservation.
Keep gateway payload tracing and request logging disabled. The relay needs no
deck storage permissions. Enable only after independent content review ≥85.

A signed-in Mac (in the publisher group when configured) creates a room with `POST /api/v1/remote/sessions` and
`X-Remarp-Token`. Its 201 response contains `sid,hostToken,wsUrl,phoneUrl,expiresAt`
(Unix seconds). The owner can also delete the room with
`DELETE /api/v1/remote/sessions/{sid}`. Each peer opens an outbound WSS socket.
All messages are JSON text. All binary values use unpadded base64url.

1. Mac sends `{op:"host",sid,token:hostToken}` and receives `{op:"ready",devices}`.
   Generate a fresh 16-byte device ID, 32-byte invite and 32-byte key per QR.
   Send `{op:"invite",device,hash}` with SHA-256 over UTF-8 invite text. After
   `invited`, display `phoneUrl#sid=…&device=…&invite=…&key=…`.
2. The page clears the fragment immediately. It creates its own 32-byte
   reconnect token and sends `{op:"phone",sid,device,invite,token}`. Only the
   first token can redeem an invite. Reconnect with the same token, omitting
   invite. Keys and counters live in memory. A page reload needs a fresh QR.
   A phone may open the next QR in the same tab. Only the fragment differs, so
   the browser does not load the page again. The page handles `hashchange`: it
   reloads for a new pairing and ignores the live pairing's own code.
3. On phone `ready` or host `online`, send encrypted `{type:"hello",agent}`.
   Mac receives `joined` and best-effort `left` with device IDs. Re-send state on hello.
   Ping every 45 seconds. Reconnect after network loss or the gateway's
   two-hour socket rotation. Preserve counters and keys across reconnects.
4. Send `{op:"data",device,seq,box}`. Use increasing positive safe integers per
   direction and device. AES-256-GCM box = fresh 12-byte random nonce, ciphertext
   and 16-byte tag. AAD is UTF-8 `remarp1|sid|device|p2m|seq` with actual IDs
   and decimal sequence, or `m2p` in reverse. See test/remote.test.ts for the
   CryptoKit vector. The phone waits for relay `{op:"ack",seq}` after gateway delivery before sending the next command. Never retransmit commands. Reject repeated IDs and stale
   commands. The relay accepts reordered state/thumbnail frames within 64
   sequence numbers. The browser displays only the newest authenticated state.
5. Encrypted UTF-8 payloads follow remarp-mac #359. Commands add a fresh
   16-byte `id` and matching `seq`. Limit state to 22,000 bytes. Send a changed
   480px JPEG separately as `{type:"thumb",index:nextThumb,id,part,total,data}`.
   Use one fresh 16-byte ID per image and up to eight zero-based 16,000-character
   chunks of its base64url text (96,000 JPEG bytes). Each chunk gets its own
   envelope. The gateway frame limit is 32 KiB, application limit 30,000 bytes.
6. Host `revoke` with device removes that pairing. Host `end` deletes the room.
   Terminal events `ended`, `revoked`, `replaced` correspond to LAN 4000–4002.
   Each request checks expiry and membership. DynamoDB TTL later clears expired
   records and socket IDs.

#### CloudFront paths and origin protection

| | `/relay/` | `/relay/ws` |
| --- | --- | --- |
| Origin | RemotePage Function URL, `AWS_IAM`, OAC, `aws:SourceArn` = this distribution | WebSocket API execute-api host, HTTPS only, TLS 1.2 |
| Viewer function | exact `/relay/` → `/`, otherwise 404 | exact `/relay/ws` → `/live` (the stage), otherwise 404 |
| Cache | `CachingDisabled`; the page also sends `private, no-store` | `CachingDisabled`, compression off |
| Forwarded | nothing | `Origin`, `Sec-WebSocket-Key/Version/Protocol/Extensions/Accept`; no Host, cookies or query strings |
| Methods | GET, HEAD | GET, HEAD (the upgrade) |

CloudFront talks WebSocket to viewers over HTTP/1.1 and closes a socket after 10
minutes without bytes from the origin. API Gateway closes idle sockets after 10
minutes and every socket after two hours. Both peers ping every 45 seconds and
reconnect after a close, so neither limit ends a talk. The origin read timeout
(30 seconds) does not apply to an open socket; a 150-second idle socket still
answered a ping through CloudFront in the scratch check.

API Gateway has no OAC. CloudFront adds `x-remarp-edge` to every socket request
from the generated secret (a CloudFormation dynamic reference, never a literal
in the template). `$connect` reads the `AWSCURRENT` value at runtime, caches it
for five minutes and compares in constant time. Only on a mismatch does it also
read and cache `AWSPREVIOUS`, so a rotation never refuses the value CloudFront is
still sending. A wrong header is refused, and an unreadable secret answers 503. A missing
header means the client reached execute-api directly. The relay logs only an
embedded metric `Remarp/Relay Connect` with `Path=Edge|Direct`, never headers.
Browser sockets must also come from `REMOTE_ORIGINS`: the platform origin, and
during phase 1 the legacy execute-api page.

Moving the page onto the platform domain gives up the separate page origin. Any
published deck now passes the `Origin` check, so the relay depends on its
pairing secrets alone, as native clients always did. The page keeps keys only in
memory, clears the fragment at once (`history.replaceState` to `/relay/`), sends
`frame-ancestors 'none'` and pins its script by hash. A QR scan opens a
top-level page, in a new tab or an existing relay tab, so no deck holds a
reference to it.

#### Moving the relay behind CloudFront

The Mac (0.3.16 and the 0.3.17 PR) uses whatever `wsUrl` and `phoneUrl` the
session response contains. It checks only `wss`/`https`, a host and no
fragment. It sends no `Origin` and no custom header, and its Info.plist has no
host exception. The server therefore moves every new room. A room keeps the
URLs it was created with for up to four hours, including reconnects.

1. **1a: add the paths** (`remoteRelayStage: "paths"`, committed). Deploy with the existing production context. URLs
   handed out stay on execute-api. Verify `curl -sSI https://presentation.atomai.click/relay/`
   (200, the CSP `connect-src` is still the execute-api URL),
   `/relay/index.html` (404), and a socket upgrade on `/relay/ws`. Check the
   `Connect` metric shows `Path=Edge` for that socket.
2. **1b: hand out the CloudFront URLs.** A separate reviewed commit sets
   `remoteRelayStage` to `"urls"` in `cdk.json`. Only the Lambda environments change. New rooms get
   `wss://presentation.atomai.click/relay/ws` and
   `https://presentation.atomai.click/relay/`. Existing rooms and old QR pages
   keep working on execute-api. Right after the flip, pair a real Mac 0.3.16
   through a new QR and send a command. Roll back with a deploy using
   `-c remoteRelayStage=paths`, then revert the commit.
   Doing 1a and 1b in one deploy could hand out URLs before CloudFront has the
   new behaviors, because the Lambda environment cannot depend on the
   distribution without a cycle.
3. **2a: enforce, then switch the origin.** Wait until `Path=Direct` has stayed 0
   for at least a day (rooms last four hours), and `Path=Edge` keeps arriving (a
   silent metric is not proof). Then commit `remoteRelayStage: "enforce"`: sockets
   without the header and the legacy page origin are refused. Phase 2 also removes the RemotePhone HTTP API. Before
   2b, add an API Gateway custom domain for the WebSocket API: a regional ACM
   certificate in ap-northeast-2, an API mapping for the `live` stage, and an
   alias record in the `atomai.click` zone. Then point the CloudFront origin and
   `REMOTE_CALLBACK` (`https://<domain>` with no stage path) at it.
4. **2b: `disableExecuteApiEndpoint: true`.** Only after 2a is live, in a window
   with no live rooms. Synthesis must refuse the disable unless the stage is `enforce`. The scratch check
   showed that disabling the default endpoint immediately refuses new
   sockets through a CloudFront origin on the execute-api host. Frames on
   sockets already open stopped reaching the relay. The custom-domain origin is
   therefore not optional. The custom domain is still a regional endpoint that
   anyone can reach. The header enforcement from 2a is what limits it to
   CloudFront. 2b removes the second, unprotected name.

#### Moving the relay to an internal ALB (container)

Phase 2 above is superseded. A custom domain or the default execute-api name is
always internet-reachable, which the platform's exposure policy forbids. The
relay instead runs as one container behind an internal ALB, and CloudFront is
its only entry point:

```
viewer ─▶ CloudFront /relay/, /relay/ws ─▶ VPC origin ─▶ internal ALB :80 ─▶ Fargate task :8080
                                                  (fsi-demo-vpc, PrivateSubnet1/2, no public IP)
```

- **Network.** No new VPC: `fsi-demo-vpc` is looked up by Name tag at synth time
  and its subnets are grouped by Name, so exactly `PrivateSubnet1` and
  `PrivateSubnet2` are used. Synthesis fails if the VPC, either subnet or the
  `CloudFront-VPCOrigins-Service-SG` group is missing, or the subnets are not in two
  AZs. The ALB group admits only that service group on 80. The task group admits
  only the ALB group on 8080 and sends HTTPS out (DynamoDB gateway endpoint,
  ECR/Logs/Secrets Manager/STS interface endpoints). `assignPublicIp` is off, the
  ALB scheme is `internal`, and the listener answers 404 except for the two paths.
  The CloudFront→ALB hop is HTTP: the ALB's DNS name cannot carry an ACM
  certificate, the hop stays inside AWS, and relay payloads are end-to-end
  AES-GCM. `test/relay-stack.test.ts` fails on any public ingress, a non-internal
  scheme, a public IP, or a VPC/subnet/EIP/NAT/IGW resource.
- **Process.** `api/src/relay-server.ts` runs the same `relay()` and
  `admitConnect()` as the Lambdas and serves the same page. The edge header is
  always enforced (AWSCURRENT or AWSPREVIOUS, five-minute cache), the health check
  is `/healthz` (ALB only; CloudFront answers 404). It recreates the limits API
  Gateway applied: text frames only, 32 KiB frames, 30,000-byte messages, 40
  frames/s per socket (burst 80), 256 relay operations in flight (the Lambda relay had 12), 1,000 sockets,
  a 10-second login deadline and 30-second WebSocket pings. Frames waiting on a
  slow table are capped at 80 per socket and 64 MiB per task. One viewer address
  (`CloudFront-Viewer-Address`, IPv6 by /64) may hold 50 sockets without a login,
  and a peer with 4 MiB unread is dropped (sooner when all peers together pass
  128 MiB). One account may hold 100 logged-in sockets, phones included; a login
  above that gets `limit/capacity`. The task closes a socket five seconds after it
  was replaced, revoked or its room ended, and when its room expires. Before the
  port opens the task reads the edge secret and writes, reads and deletes a probe
  row in the room table, so a task without that access never becomes healthy. Socket IDs start with
  `ct-`; each backend reports the other's sockets as gone (`offline`). The API
  Lambda cannot reach the task, so the task checks every 10 seconds whether a room
  with local sockets was deleted and then sends `ended` itself.
- **One task.** A socket lives in one process, and relaying between tasks would
  need task-to-task ingress or a pub/sub hop. The service runs one ARM64 task
  (0.25 vCPU, 0.5 GB). A replacement starts and becomes healthy before the old task
  stops (`minHealthyPercent 100`, `maxHealthyPercent 200`, circuit breaker with
  rollback), so a bad image never displaces a working task. Room, pairing and
  replay state stays in `RemoteSessions`; a replacement only closes sockets, and
  both clients reopen them. For the seconds in which both tasks run, a peer that
  reconnects early sees `offline` until the old task closes the other one.
  Measured on the test stack with one new socket per second and a paired Mac and
  phone using the clients' real backoff: a forced rolling deploy refused no
  connection and the Mac was back after 0.7 s. With the only task stopped by hand
  (two runs), new connections got 503 for 28 and 29 s and the Mac was back 52 and
  45 s after its socket closed. A crash was not simulated; a replacement task took
  about 30 s from creation to serving, so expect the same order.
  **The limit that matters:** the Mac app gives up after 10 failed reconnects in a
  row, 96 to 172 seconds after the drop, and then *deletes the room*: the phones
  see the talk end and need a new QR code. A deploy
  replaces the task when the relay's bundle (`relay-main.ts` and everything it
  imports, npm code included), `relay/Dockerfile` or the task's settings change.
  Other API edits leave it running. `cdk diff` shows a replacement as a change to
  the relay's `Task`: deploy those outside talks.
- **Alarms.** `NoHealthyTarget`, `UnhealthyTarget`, `NoRunningTask`, `Target5xx`,
  `Alb5xx`, `ConnectFailures`, `Faults` and `Memory`, from `parallel` on. They
  send ALARM and OK to the SNS topic `remarp-relay-alarms` (`RELAY_ALARM_TOPIC` in
  `lib/remote.ts`) in the stack's account and region. The topic and its email
  subscription are not in the stack, because this repository is public: never commit
  the address. The topic policy lets only this account and its own CloudWatch alarms
  publish. It is not encrypted, as alarm texts hold no secrets; to encrypt it, use a
  customer managed key that `cloudwatch.amazonaws.com` may use, because alarms cannot
  publish through `alias/aws/sns`. If the topic is missing or the subscription is
  still `PendingConfirmation`, nobody is notified and no deploy fails. Check it with
  `aws sns list-subscriptions-by-topic --query 'Subscriptions[].[Protocol,SubscriptionArn]'`,
  which leaves the address out. A
  `Fault` log line has the failed step (`Where`) and the error name.
- **Accepted risks.** The edge header crosses the CloudFront→ALB hop over HTTP,
  inside AWS. The task's security group allows HTTPS *out* to any address (AWS
  APIs and image layers); nothing is allowed in but the ALB. Until step 3 the
  API Gateway endpoint stays reachable from the internet; step 2 sets
  `remoteRelayStage` to `enforce`, so it refuses every socket without the header.
- **Timeouts.** ALB idle timeout 300 s, CloudFront origin read and keep-alive 60 s
  (within the default quotas), deregistration delay 5 s, health check every 5 s (2 healthy, 3 unhealthy), SIGTERM grace 10 s of the
  30-second stop timeout.
- **Deploying.** Docker must be running (the image is a CDK asset built from
  `relay/Dockerfile` and the bundle that `lib/relay-image.ts` makes during
  synthesis). Run `npm ci` first: synthesis stops when a bundled package differs
  from `package-lock.json`. It also needs credentials for the VPC and group
  lookups. Keep `cdk.context.json` out of git (it is ignored).

The step lives in `cdk.json` as `remoteRelayBackend` and needs
`remoteRelayStage` `urls` or `enforce`. Each step is its own reviewed commit and
deploy with the existing production context. A command-line override is only for
a rollback deploy, which the next commit records.

**Merge each step only right before its own deploy window, one at a time**, and
the next one only after the previous step is verified in production. The stack is
deployed from `main` for unrelated changes too, and such a deploy would run a
merged step without the checks below.

Before step 2 and before its rollback, check that no talk is live. New sockets keep
working during the switch: each backend has its own CloudFront functions and
request policy, so nothing changes under the old origin (tested, and no failure in 185 new sockets during the
switch and 190 during the rollback, one per second from one edge location; with
shared functions both directions answered 404 for about 45 s).
Sockets already open stay on the backend they connected to:

```bash
TABLE=$(aws cloudformation describe-stack-resources --stack-name RemarpPlatform \
  --query "StackResources[?starts_with(LogicalResourceId,'RemoteSessions')].PhysicalResourceId" --output text)
aws dynamodb scan --table-name "${TABLE:?}" --select COUNT \
  --filter-expression "attribute_exists(hostHash) AND attribute_exists(#h) AND expiresAt > :now" \
  --expression-attribute-names '{"#h":"host"}' \
  --expression-attribute-values "{\":now\":{\"N\":\"$(date +%s)\"}}" --query Count
# expect 0: no room has a connected Mac
```

A killed task can leave `host` behind for up to four hours, so this may count a
room that is gone; it misses a Mac that is reconnecting at that moment. Before step
3, add `AND NOT begins_with(#h, :ct)` to the filter and `\":ct\":{\"S\":\"ct-\"}` to
the values: only Macs still on API Gateway lose their socket there.

**A split room** has its Mac on one backend and a phone on the other. Commands are
refused with `offline`, never run twice, and the phone shows that it waits for the
Mac. It repairs itself: every login records its backend in the room (`via`), and
the relay closes a socket on the other backend at that socket's next `ping`, within
45 seconds, so the client reopens it through CloudFront.

- *Detect:* `SplitMoved` in the namespace `Remarp/Relay` counts repairs. To list
  rooms that are split now, scan as above without `--select COUNT` and with
  `--query 'Items[].[id.S, host.S, devices.M.*.M.connection.S]'`: one room with IDs
  both with and without the prefix `ct-` is split. The output holds room and
  connection IDs, no credentials; do not save it.
- *Repair by hand* when a room is still split after two minutes: turn the remote off
  and on in the Mac app and scan the new QR code. After a rollback, stopping the ECS
  task (`aws ecs stop-task`) also closes every socket left on the container.

| Step | `remoteRelayBackend` | Changes | Verify | Roll back |
| --- | --- | --- | --- | --- |
| 1 | `parallel` | Adds the security groups, internal ALB, ECS cluster/service, log group, alarms, the CloudFront VPC origin and a second, permanent grant for CloudFront on the RemotePage URL (for the rollback of step 2). Nothing existing changes (tested). | `aws ecs describe-services` shows 1 running task, the target is `healthy`, the VPC origin is `Deployed`, no relay alarm is in `ALARM`. | Commit `gateway` and deploy: removes the new resources except the log group (retained; delete it by hand). |
| 2 | `alb` | `/relay/` and `/relay/ws` move to the VPC origin with their own functions and request policy; the gateway's three are deleted after the switch. `remoteRelayStage` becomes `enforce`. API Gateway and both Lambdas stay. | The checks below this table. The page is byte-identical on both backends, so a 200 proves nothing: only `Path=Edge` lines in the *task's* log group do. | Deploy with `-c remoteRelayBackend=parallel` (behaviors return to API Gateway and the Function URL), then commit `parallel`. Rooms survive: same table. |
| 3 | `alb-only` | Removes the WebSocket API, the phone HTTP API, RemoteRelay, RemotePage and its Function URL. The API Lambda loses `REMOTE_CALLBACK` and the ManageConnections grant. The deleted Lambdas' log groups may stay. | No `AWS::ApiGatewayV2::Api` in the stack; pairing and commands still work. | Deploy `alb` (recreates the gateway with a new API ID, not used by CloudFront, and with it an internet-reachable endpoint), then `parallel` if CloudFront must go back. |

**Step 2 in production.** The test stack has no API Gateway (nothing public may
exist, not even for a test), so check its side here, with a throwaway room and
nobody presenting. Stop and roll back at the first check that fails.

1. Before the deploy, pair a Mac and a phone. Leave both connected.
2. Deploy. During it, reload the phone page every few seconds in a second browser:
   it must always load. The paired phone must keep working.
3. When the deploy is done, scan the Mac's current QR code with a second phone. It
   logs in through the container while the Mac is still on API Gateway: a split room.
   Within 45 seconds the Mac must reconnect, and the second phone must be able to
   send a command; the first phone follows at its own next ping. `SplitMoved` with
   `From: gateway` is then in the RemoteRelay log group.
4. Find `Path=Edge` for these logins in the task's log group.
5. Roll back at once if any of this fails: deploy with `-c remoteRelayBackend=parallel`,
   scan the current QR code with a third phone, and expect the same repair with
   `From: container` in the task's log group. Then commit `parallel`.

After step 3 the edge secret rotation below still applies unchanged: CloudFront
sends the pinned version, and the task accepts AWSCURRENT and AWSPREVIOUS with
the same five-minute cache. "Every warm relay" then means the running task.

#### Rotating the CloudFront header secret

The distribution sends the secret version that was current at its first deploy,
or the VersionId committed as `remoteRelayEdgeSecretVersion` in `cdk.json`.
Changing only the secret's value changes nothing at the edge: CloudFormation
resolves the reference again only when the reference itself changes. Rotate in
this order. No step prints the value, and the `cloudfront get-distribution-config`
output contains it, so do not save that output.

1. Write a new value. The old one moves to `AWSPREVIOUS` and stays accepted.
   ```bash
   SECRET_ARN=$(aws cloudformation describe-stack-resources --stack-name RemarpPlatform \
     --query "StackResources[?starts_with(LogicalResourceId,'RemoteEdgeSecret')].PhysicalResourceId" --output text)
   # tr: --output text ends with a newline, and file:// keeps it in the value.
   aws secretsmanager get-random-password --password-length 64 --exclude-punctuation --query RandomPassword --output text |
     tr -d '\n' | aws secretsmanager put-secret-value --secret-id "$SECRET_ARN" --secret-string file:///dev/stdin --query VersionId --output text
   ```
2. Wait at least 6 minutes so every warm relay has re-read `AWSCURRENT`. A pairing
   through `/relay/ws` must still succeed (CloudFront still sends the old value).
3. Commit the printed VersionId as `remoteRelayEdgeSecretVersion` and deploy. Only
   the distribution changes. Wait for `Deployed`, then pair through `/relay/ws` again.
   While edge locations update, both values are accepted.
4. Retire the old value: remove `AWSPREVIOUS` from the old version.
   ```bash
   OLD=$(aws secretsmanager list-secret-version-ids --secret-id "$SECRET_ARN" \
     --query "Versions[?contains(VersionStages, 'AWSPREVIOUS')].VersionId | [0]" --output text)
   [ -n "$OLD" ] && [ "$OLD" != None ] && aws secretsmanager update-secret-version-stage --secret-id "$SECRET_ARN" \
     --version-stage AWSPREVIOUS --remove-from-version-id "$OLD"
   ```
   After 6 minutes the old value is refused, which is the point. A missing
   `AWSPREVIOUS` is not an error.

Never write another value before step 3 is deployed. Otherwise the version
CloudFront sends is no longer `AWSCURRENT` or `AWSPREVIOUS`, and every socket
through CloudFront gets 403. To recover, commit the current VersionId and
deploy.

#### Disconnect and delivery races

If all 16 conditional writes for a disconnect conflict, the relay can miss
`left` and retain the old connection ID. A closed socket cannot send new frames,
but work queued under that ID may still pass membership checks. A later send
can report `offline` so the Mac can update the display. This response alone
does not clear the binding. A successful reconnect with the same token replaces
the old ID. Explicit revoke, session end or expiry also blocks new admissions.

The conditional room write authorizes a frame before gateway delivery.
If revoke, end or a successful disconnect wins the write race, the relay rejects
the stale sender. If the frame commits first, its data and ACK may arrive after
the terminal notification. ACK confirms gateway delivery only. Immediately
before executing a queued command the Mac must check the same session is still
active and the sending device is still authorized. The phone ignores late data
and ACKs after `revoked` or `ended`.

Limits are four devices including pending invitations, two-minute invitations,
four-hour rooms, 20 creations per user per UTC hour, and 40 state-changing operations per room
per second. The room counter counts committed writes per UTC second. Heartbeats
skip the write. End, disconnect and revoke can still commit above that limit.
Stage throttles and DynamoDB throughput limits bound bursts, not
total charges. An idle 60-minute talk with one phone uses ~120 connection-minutes
and ~320 ping/pong messages. Heartbeats use two consistent reads with no room write. Each routed frame adds two metered WebSocket
messages (plus one acknowledgement for phone data), one Lambda invocation, two consistent reads and a conditional room
write (larger items and races cost more). Six thumbnail chunks at 100 slide
changes add 1,200 messages per phone. Budget separately for data transfer,
page requests, retries, and unauthenticated connections before first-frame auth.

#### Relay error handling

Keep the v1 `op: "error"` and `code` fallback. New errors add `request` (original
operation), `reason`, and the caller's valid `device` for invite/revoke/data and
`seq` for data. Malformed input can still produce only `code: "invalid"`.
Match responses to the outstanding request before changing a QR, updating the
command UI or releasing a command. The phone ignores failed heartbeats and
stale request errors. A connection-wide `offline` event still disables controls.
Never infer pairing capacity from a bare `limit`.

- `denied/auth` covers failed login, expiry and stale senders, even at saturation.
  `denied/collision` means the authenticated host requested an occupied ID.
  Regenerate only the matching pending QR with a fresh ID, secret and key.
  Repeating the same live ID and hash is idempotent.
- `limit/capacity` includes unused invitations. With three paired phones wait
  for the old invitation's `revoked` before renewing to avoid a race.
- `limit/rate`, `limit/contention` and `limit/service` indicate a busy UTC second,
  exhausted conditional-write retries and a backend failure respectively.
  Back off with jitter and a retry cap. Reopen a fresh socket for login, reuse
  the matching invite on retry and send only the latest state with a fresh
  sequence. A command may already have reached the Mac. Never replay it.
- `offline/offline` targets a disconnected or revoked peer. Other pairings and
  pending invitations remain usable. The sender stays authenticated.

For example, 16 Mac data frames, four disconnects, four resumes and 16 phone
data frames (including hello) consume 40 writes. ACKs and heartbeats consume
none. Additional controls need the next window. The shared gateway and Lambda
can throttle earlier, including under unauthenticated connection floods.

### Live translation for Remarp for Mac

The Mac app shows live translated captions while presenting. The backend is `api/src/translation.ts` and `lib/live-translate.ts`; no other app or backend takes part.

1. `POST /api/v1/translation/sessions` with `{"source":"auto","target":"auto"}` (Korean and English, both ways) or two different languages of `ko`, `en`, `ja`, `zh` returns a signed `wss://` URL for Amazon Transcribe Streaming. The URL opens one stream within 30 seconds. The app sends 16 kHz PCM straight to Transcribe on port 8443, so audio never passes the API.
2. `POST /api/v1/translation/sessions/{id}/translate` translates each finished sentence with OpenAI GPT-6 Luna on Amazon Bedrock (`global.openai.gpt-6-luna`), which is also told to translate what the speaker evidently said where the recognizer misheard a word. Amazon Translate answers when the model fails, takes over 4.5 seconds or returns something that is no translation (a label, the request echoed, the wrong language, a cut answer).
3. `POST /api/v1/translation/sessions/{id}/correct` with `{"text","source","previous"}` fixes clearly misheard words of a sentence that is shown in the language it was said in, and answers `{"text"}`. The answer must be a light edit in the same language. There is no second engine: on `422 invalid_output`, `504 model_timeout` (6 seconds) or `503 temporarily_unavailable` the caller keeps the recognizer's text. Remarp for Mac does not call it yet.
4. `DELETE /api/v1/translation/sessions/{id}` ends the session and gives the unused time back. `GET /api/v1/translation` returns the languages, limits and today's use.

The prompts, the answer checks (`api/src/caption-checks.ts`) and the request to the model (`reasoning_effort` low) are those of TTOBAK's live captions. TTOBAK allows the translation 6 seconds; the Mac app gives a request 7, so it is 4.5 here.

Access: every call needs the usual sign-in, membership in `publisherGroup` when that is set, and an account outside `translationDeny`. The URL is signed with one-hour credentials of the `TranslationStream` role, which can only start a Transcribe stream and only the API can assume. The app receives no AWS keys.

| Limit | per user | all users |
| --- | --- | --- |
| open sessions | 2 | 10 |
| sessions per day (each up to 55 minutes) | 15 | 40 |
| audio per day | 6 hours | |
| characters per day | 200,000 | 1,000,000 |

Days start at 00:00 Korean time. The numbers are in `api/src/translation-usage.ts`. The server reserves the whole session at the start because it can neither see nor stop the audio stream: a changed client could keep streaming after its session or its DELETE, up to the 8 hours Transcribe allows. At $0.60 per hour that is at most $4.80 per URL, $72 per user and day and $192 per day in total, with up to 15 streams at once per user. Text, translated and corrected together, adds at most about $15 per user and $70 in total per day. Normal use costs about $0.63 per hour of speech. The account's quota of concurrent Transcribe streams is shared with everything else in the Region.

Privacy: the API stores and logs no audio, text or URL. The `TranslationUsage` table holds account IDs, counters and session times, and DynamoDB expires them after three days. Audio stays in the stack's Region; the global model profile can process caption text in any supported commercial Region. Amazon Bedrock may keep the text sent to the model and its answer for up to 30 days, in the Region that processed them, for [automated abuse detection](https://docs.aws.amazon.com/bedrock/latest/userguide/abuse-detection.html) (documented for classifier-flagged requests to OpenAI models); it does not share them with OpenAI. The account's [data retention mode](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html) sets the most that may be kept. Zero data retention for OpenAI models is a program the account has to be admitted to. Transcribe and Translate may use content to improve the service unless the organization has an [AI services opt-out policy](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_ai-opt-out.html), which does not cover the Bedrock retention.

Checks after the first deployment:

- Bedrock model invocation logging must not deliver text, because it would store captions: `aws bedrock get-model-invocation-logging-configuration --region ap-northeast-2` shows `textDataDeliveryEnabled` false, or no configuration.
- One session with the app: Korean and English captions appear, and the API log shows `translation` lines with `engine: 'model'`. `AccessDeniedException` as the `reason` means that the Bedrock grant is wrong; captions then come from Amazon Translate, so nothing else shows it.
- `aws bedrock get-account-data-retention --region ap-northeast-2` does not show `none`: a model that needs retention is refused under it, and every caption would come from Amazon Translate.
- One 55-minute session: the signing credentials last an hour. Whether Transcribe ends a stream when they expire is untested; the session limit stays below it.

### Korean captions from Whisper

Captions always start on Amazon Transcribe. When Korean is heard, the app asks for Whisper on the GPU hosts TTOBAK runs for its own live captions, and moves to it once a host is ready. English, and any failure, takes the captions back to Transcribe, which runs during the whole talk. The user chooses nothing. The code is `api/src/whisper-pool.ts` and `lib/live-whisper.ts`.

- `POST /api/v1/translation/sessions/{id}/whisper` takes the user's place and starts a host when none has room. `GET` on the same path only looks, and `DELETE` frees the place when the talk goes on without Whisper. The first two need an open translation session and answer `ready` with the socket URL, or `starting`, `asleep`, `busy` or `unavailable` with `retryAfter`. `GET /api/v1/translation` has a `whisper` field only while this is switched on.
- The app connects to `wss://presentation.atomai.click/live-stt/ws`: CloudFront, Remarp's own VPC origin, TTOBAK's internal load balancer, a host. Remarp creates no VPC, load balancer or security group. The load balancer is found during synthesis by its stack, `TtobakLiveSttStack`; none or several stop the synthesis.
- TTOBAK owns the hosts, their scaling and the server. Remarp may only read the group and its target health, and run the group's scaling policies.

Limits: one place per user, and one Remarp user per running host, so that TTOBAK keeps the rest. The API answers `ready` when more hosts have room than users asked before. It cannot see which hosts have a Remarp user, so it can start a host too many, within TTOBAK's maximum of three. A host is full when its health check answers 503. One that fails the check any other way is logged as `whisper pool unhealthy hosts`, and a `POST` starts another host beside it, also when the failure is only brief. At the maximum with no working host the answer is `unavailable`. But anybody with a token can open the socket without asking the API. **TTOBAK's server is what enforces both limits**, and it checks the Cognito ID token in the first message. It does not know `translationDeny` or the translation session, so TTOBAK has to refuse the same accounts for the Remarp client. Otherwise the shared demo account, whose password is published, could hold the only Remarp place on a running host. It cannot start a host through this API.

Whisper counts neither as a session nor as audio time. A host costs about $0.99 an hour while it runs, including about 15 idle minutes at the end.

Switching on, in this order:

1. Commit `"liveWhisper": "prepare"` in `cdk.json` and deploy. This creates the secret `/remarp/live-stt/origin-verify` and the output `LiveWhisperProofArn`.
2. TTOBAK deploys its side: the listener rule for that secret, the app client ID, the accounts to refuse, the Remarp limits, and fresh hosts.
3. Check that all of step 2 is live, and that no deck or customer has the slug `live-stt`. The slug is not reserved: the path takes only `/live-stt/ws`, and the list of reserved slugs is part of the relay image, so a new entry would replace the relay task. Then change it to `"true"` and deploy.
4. Check one Korean and one mixed talk with the app, and pull the network once while Whisper gives the captions. An answer of 403 on the socket means that the header value differs from TTOBAK's rule.

To switch off, set it back to `prepare` and deploy. The captions stay on Transcribe. Do not go back to `false` after step 1: the stack would drop the secret but keep it in the account, and the next `prepare` or `true` would fail because the name is taken.

Rotating the header secret: add a new version; TTOBAK's rule accepts both versions; deploy here with `liveWhisperSecretVersion` set to the new one and wait until CloudFront has deployed it; TTOBAK drops the old one. Replacing the app client works the same way: TTOBAK accepts the new client ID before Remarp deploys it. A missed step only means that captions stay on Transcribe.

### PPTX upload and conversion

A signed-in publisher uploads a PPTX on the dashboard, compares every converted slide with the original, may show single slides as the original's picture, and publishes. No AI takes part. The converter is `pptx/` (see `pptx/README.md`), the API `api/src/pptx/`, the page `lib/dashboard-pptx/`, the infrastructure `lib/pptx-import.ts`.

The switch is `pptxImport` in `cdk.json`, on since 2026-12-23. While it is `"false"` the synthesized template is the one without this feature, and the dashboard has neither the page nor the link to it.

1. The API takes the file in 4 MiB pieces (`/api/v1/pptx/jobs`, its own Lambda function behind CloudFront with IAM auth and OAC) and starts the converter: one Fargate task (arm64, 2 vCPU, 8 GB) for each conversion and each build, which ends after 15 minutes at the latest.
2. The converter runs in `fsi-demo-vpc`'s two isolated subnets, looked up by Name tag. They have no route to the internet, and it has no public address. Its security group lets nothing in, and out only to S3 through the gateway endpoint and to the endpoint group that ECR and CloudWatch Logs share (Secrets Manager has it too). The groups are looked up during synthesis; when another project changes them, deploy again. The S3 endpoint is shared and has no policy for this feature, so code that broke out of the sandbox could still send its own job's files to a bucket of another account.
   - `RunTask` says nothing about the job, because `DescribeTasks` and CloudTrail show it. Right after the start, the API writes the job to `tasks/<role session>/request.json` in the private bucket. ECS names a task's role session after the task, so the role's policy (`${aws:userid}`) lets each task read and delete its own request and nothing else. The request holds one-hour credentials for the folder of that job.
   - Three tasks at most run at once. A run waits in the jobs table for one of three places, taken with a conditional write and freed when ECS says that the task has stopped. The next one starts then (`PptxCleanup`, called by an EventBridge rule and every five minutes). A run whose turn comes only after 30 minutes, or a task that does not run after 6, is given up; a task that still runs after 21 is stopped.
3. Publishing checks the converted page and its SVG files again (`verify.ts` accepts only what the converter writes), compares the framework files with the pinned copy, and then uses the same code as every other deck. Password, quality score, PDF, phone remote, versions and deletion are therefore the existing ones.

Access: everyone who may publish, except accounts on `passwordViewDeny`, because several people share the demo account and would see each other's originals. A job exists for its owner only; for administrators it does not.

Retention: a job stops answering three days after its upload, and a function that runs every five minutes deletes it with its files. Deleting the job deletes them at once; deleting the published deck does within about a minute, through the `Decks` table's stream. An S3 lifecycle rule of three days catches what those missed.

Limits: 96 MB per file, 300 slides, 40 uploads, 20 conversions and 100 builds per user and day, two running conversions or builds per user and three in total.

Time: a task needs 33 to 50 seconds from the request to its first step (median 36 in 19 starts; about 20 of them go to the image of 634 MB). Users wait for that before every conversion and every build, and the page says that a server is being prepared. The work itself took 3 seconds for 4 synthetic slides and 201 for 180.

Cost: no task runs while idle. A task costs $0.107 an hour, for at least a minute: $0.002 for the 4 slides and $0.007 for the 180. With 1 vCPU the 180 slides took 216 seconds and with 4 vCPU 187, because LibreOffice uses one. The image costs about $0.06 a month in ECR. Prices are those of ap-northeast-2 in December 2026.

To turn it on again after it was off:

1. Docker with `linux/arm64` has to work on the deploying machine; the first build downloads about 1 GB. The deploying identity needs the CDK lookup role for the VPC, its endpoints and the S3 prefix list.
2. Set `"pptxImport": "true"` in `cdk.json`, then follow [Deploy](#deploy) with the usual context. Expect only additions in the diff, except the distribution and what names its origins: the new behavior comes before `/api/*`, so CDK numbers that origin anew.
3. Convert, publish and delete one small deck. If the log group `PptxLogs` says that the sandbox does not hold or that the socket filter was refused (`pptx/README.md`, Untrusted files), every job fails and nothing runs without it. Turn the switch off again.

Before you turn it off, wait until no task runs in the cluster `PptxCluster`: CloudFormation cannot delete a cluster with tasks. It removes the functions, the cluster, the log and the jobs table. The private bucket stays, and its lifecycle rules empty it. Published decks are not affected.

### Public topic folders

For a new public web draft, enter `demo-series/sample_deck` in 게시 경로. The confirmation shows the public URL `/sample-deck/`, the underscore correction and whether the folder will be created or reused. The folder segment matches one existing normalized name or server ID, ignoring case. `demo-series` and `Demo` are distinct. Saving, previewing and cancelling leave the draft private. A single slug still opens the usual public or customer destination browser.

The dashboard saves the original path with `PUT /api/v1/drafts/{slug}/path` and checks the destination with `POST /api/v1/drafts/{slug}/path-preview`. Only the final `POST /api/v1/drafts/{slug}/publish-path` commits a new deck, its first version and any new folder together. Reuse the same request on a lost response. If a folder or deck appears between preview and confirmation, reopen the preview and check the destination. A conflicting destination still permits private edits. Changing the deck slug saves a separate draft and preserves the original. After a successful publication the saved draft uses the normal version update flow.

Publishers can create a single level of public folders in the dashboard. Open a published deck to move it or choose 공개 / 미분류 to clear the classification. A folder becomes visible on the public hub when it has a live public deck. The share link is `/?folder=claude` for Claude and `/?folder=` for unclassified material. Folder changes preserve the viewer URL, head version, source, and customer routing.

The authenticated API uses `GET /api/v1/folders` and `POST /api/v1/folders` with `{"name":"Claude"}`. Use the returned immutable `id`. The registry holds up to 256 folders. The ID claude uses the reserved display name Claude. The prefix topic- followed by exactly 24 hex digits is reserved for generated IDs. The same normalized name returns the existing record even at capacity. A conflicting display name returns 409. The registry occupies the reserved `#public-folders` partition of the Drafts table. Only the folder ID and display name of live public decks enter the public catalog.

For an editable live public deck, send `PUT /api/v1/decks/{slug}/folder` with `{"folderId":"claude","folderRevision":0,"baseRev":1}`, using the deck's current head and folder revision (missing means zero). Send null to clear. Refetch and reconfirm after 409. After a lost response or 503 catalog_pending, retry the same PUT to refresh the catalog. For a version commit, reuse the same requestId and payload. Creation via `POST /api/v1/decks` accepts an optional folderId. Version, draft publish and restore requests accept the folderId and folderRevision pair. Omit both to preserve classification. Customer requests must omit both.

After the independent content review and approved platform rollout, a signed-in publisher who can edit both example decks can preview the classification from the repository root. Supply the intended platform URL explicitly.

```sh
PYTHONPATH=platform/cli python3 platform/scripts/classify-claude.py --base-url "$REMARP_BASE_URL"
```

Check both slugs and revisions before adding `--apply`. The script checks both decks before writing and refuses decks classified elsewhere. Each move is conditional and independent. Rerun after a partial failure. Allow the catalog cache up to 60 seconds, then verify the two original URLs under `/?folder=claude`.
