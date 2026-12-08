# Remarp platform

Hosts the presentation decks that GitHub Pages serves today, and lets signed-in users publish new versions with the `remarp` CLI. Phase 1 covers the AWS stack, the API, the edge router, the CLI and the one-time import of this repository. The hub rebuild, the Mac app and the DNS cutover are later phases.

How it fits together:

- CloudFront is the only public entry point. A CloudFront Function routes each request by its first path segment (read from a CloudFront KeyValueStore) to a deck version in S3, a static prefix, a meta file or the hub.
- `/api/v1/*` goes to a Lambda behind a Function URL with `AWS_IAM` auth, reached only through CloudFront origin access control. Every API route needs a Cognito ID token in `X-Remarp-Token`.
- Decks and versions live in two DynamoDB tables; files live in a private S3 bucket.
- Sign-in uses the existing `ttobak-user-pool` Cognito user pool. The stack imports the pool and adds one client, `remarp-app`, its managed login branding and SSM parameters under `/remarp/`. Accounts are admin-created only.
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
# Stop if either lookup came back empty.
[ -n "$POOL" ] && [ "$POOL" != None ] && [ -n "$DOMAIN" ] && [ "$DOMAIN" != None ] || echo "lookup failed"
```

Before the first deploy confirm the pool still has the two settings the design relies on:

```bash
aws cognito-idp describe-user-pool --user-pool-id "$POOL" --region ap-northeast-2 \
  --query 'UserPool.[AdminCreateUserConfig.AllowAdminCreateUserOnly,UserAttributeUpdateSettings.AttributesRequireVerificationBeforeUpdate]'
# expect: [true, ["email"]]
```

## Deploy

Context values (`-c key=value`):

| key | required | meaning |
| --- | --- | --- |
| `userPoolId` | yes | id of the existing user pool |
| `authDomain` | yes | the pool's managed login domain prefix (the part before `.auth.<region>.amazoncognito.com`) |
| `baseUrl` | no | public base URL used in the generated sitemap and robots; defaults to `https://presentation.atomai.click` |
| `publisherGroup` | no | when set, only members of this Cognito group may create or publish decks |

Check the template first (no AWS changes), then deploy with the output in a log and the exit code checked:

```bash
LOGDIR=$HOME/.tmp   # any directory outside the repository
cd platform
npx cdk synth -c userPoolId="$POOL" -c authDomain="$DOMAIN" > "$LOGDIR/synth.log" 2>&1; echo $?
npx cdk deploy -c userPoolId="$POOL" -c authDomain="$DOMAIN" --require-approval never > "$LOGDIR/deploy.log" 2>&1; echo $?
```

Keep the logs outside the repository (they hold the pool id). Do not create `cdk.context.json` in git; it is ignored.

The stack outputs `DistributionDomainName`; that `https://<id>.cloudfront.net` host is the temporary domain used below as `<base>`.

## Post-deploy checks

```bash
curl -s <base>/config.json                                   # region, userPoolId, clientId, authDomain
curl -s -o /dev/null -w '%{http_code}\n' <base>/api/v1/me    # 401 without a token
aws lambda get-function-url-config --function-name <api function name> --region ap-northeast-2   # AuthType AWS_IAM
curl -s -o /dev/null -w '%{http_code}\n' <function url>      # 403 when called directly without signing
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

Every `pull` and every successful `publish` leaves `.remarp-manifest.json` in the folder with the rev it holds (git ignores it, and `publish` never uploads it). `publish` only builds on that rev:

- A folder pulled or published at rev N publishes as rev N+1 only while the head is still N. If someone published in between, it exits with code 4: pull the head into a new folder, reapply your changes there and publish that folder.
- A folder with no `.remarp-manifest.json` for this slug (built locally, copied, or pulled for another slug) may create a new deck, but on a deck that already has versions it exits with code 4. Pull the deck instead, or pass `--overwrite` to replace the head with this folder.

To roll back to an older version, pull it into a new folder, delete that folder's `.remarp-manifest.json` and publish it with `--overwrite` (add `--allow-common-changes` if its `common/` differs). The result is a new rev with the old files; nothing is deleted:

```bash
platform/cli/remarp --base-url <base> pull my-deck ./my-deck-rev3 --rev 3
rm ./my-deck-rev3/.remarp-manifest.json
platform/cli/remarp --base-url <base> publish ./my-deck-rev3 --slug my-deck --overwrite
```

Admin-only import of this repository (the 13 decks linked from the hub, the static prefixes, `robots.txt` and the temporary hub page):

```bash
platform/cli/remarp --base-url <base> import . --dry-run
platform/cli/remarp --base-url <base> import .
```

Import sends only committed files. Before any upload, and in `--dry-run`, it checks every file it would send (deck folders, static prefixes, `robots.txt`, `index.html`) against `git ls-files` and `git diff HEAD`, and exits with code 1 listing any that are untracked, ignored or changed. Run it from a clean checkout, because the parity check only covers tracked files.

Import records the rev it left each deck at in `import-state.json`, next to the CLI credentials (`$XDG_CONFIG_HOME/remarp/`, default `~/.config/remarp/`), keyed by base URL. On a re-run it builds each deck on that rev, so a deck someone published on the platform since then fails with code 4 instead of being replaced; the other decks still import and the run exits non-zero. A deck that has versions but no record (an import from another machine, or before this record existed) is adopted when its head holds exactly the repository's files and fails otherwise.

### Temporary domain versus production

`<base>` is the CloudFront host while testing. The generated `sitemap.xml` and `robots.txt` still carry the production URLs (the `baseUrl` context), which is intended. Point the CLI at production only after the cutover, when `presentation.atomai.click` serves the platform.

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

`sitemap.xml` passes when it lists every page the Pages sitemap lists; extra pages are printed. A `Content-Type` mismatch is reported with both values.

Run it once the edge has settled. A route takes about 30 seconds to answer consistently after an import, publish or delete; until then, 404s cached on some edge hosts show up as failures. The sitemap is cached for up to 5 minutes.

Unit tests (no network): `python3 -B -m unittest discover -s platform/scripts -p 'test_verify_parity.py'`.

## Rollback

`cd platform && npx cdk destroy -c userPoolId="$POOL" -c authDomain="$DOMAIN"` removes the distribution, Lambda, key-value store, the `remarp-app` client, its branding and the SSM parameters. GitHub Pages is untouched and keeps serving until the DNS cutover, so nothing public changes.

The S3 bucket and both DynamoDB tables (`RETAIN`) stay behind with the imported content. To remove them by hand: empty and delete the bucket, then delete the two tables. A later deploy creates new, empty ones, so remove the old ones first if you do not want to keep them.

## Not in phase 1

DNS cutover of `presentation.atomai.click` (Route 53 and the ACM certificate), the hub rebuild from the catalog, and the Mac app sign-in are separate plans.
