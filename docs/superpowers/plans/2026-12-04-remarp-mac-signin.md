# Remarp for Mac: sign in to the presentation platform Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Remarp Mac app can sign in to presentation.atomai.click with the ttobak pool, show who is signed in, keep the session across launches and sign out; signed out it behaves exactly as today.

**Architecture:** Work happens in `oh-my-cloud-skills` (`tools/remarp-mac`, AppKit on a Rust core). Swift owns all networking (the core keeps its no-HTTP-client rule). The app fetches `<base>/config.json` (a static object, no sign-in), runs authorization code + PKCE through `ASWebAuthenticationSession` with callback `remarp://auth/callback`, exchanges the code at the pool's `/oauth2/token`, stores the refresh token in the Keychain, and calls `GET /api/v1/me` with the ID token in `X-Remarp-Token`.

**Tech Stack:** Swift 5.8+, AppKit, AuthenticationServices, Security (Keychain), CryptoKit, URLSession; checks as standalone `swiftc` executables like the existing `tests/swift/*Check`.

**Spec:** `docs/superpowers/specs/2026-12-04-presentation-platform-design.md` in the `reactive_presentation` repository (sections Authentication, Mac app, Phases 1). Platform API contract: `docs/superpowers/plans/2026-12-04-platform-phase1.md` in the same repository (Global Constraints, `/config.json`, `GET /api/v1/me`).

## Global Constraints

- Repository `oh-my-cloud-skills`, new worktree from `origin/main` (which contains #334 and #335). Before starting, check `orca worktree ps` and the `candlefish` worktree's diff: if it touches `tools/remarp-mac/app/Sources/App/MainMenu.swift` or `scripts/build.sh`, coordinate first.
- macOS 13 floor (`LSMinimumSystemVersion` 13.0), `-swift-version 5`, target `<arch>-apple-macosx13.0`.
- Default base URL `https://presentation.atomai.click`; overridable in UserDefaults key `platformBaseURL` (used for the temporary CloudFront domain until cutover). Only `https` is accepted, plus `http://localhost` for tests.
- Callback `remarp://auth/callback`, sign-out redirect `remarp://auth/signout`, scopes `openid email profile`.
- Keychain item: `kSecClassGenericPassword`, service `studio.reactive.presenter.platform`, account = base URL host, data = JSON `{refreshToken}`; accessible `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`. Never write tokens to UserDefaults, logs or files.
- ID and access tokens live in memory only; refresh with `grant_type=refresh_token` when under 5 minutes remain.
- Deck web views never see tokens: nothing is injected into `DeckView`/`NotesView`.
- All UI text Korean, matching the menu's style (`로그인…`, `로그아웃`).
- Swift checks run on macOS only. On the Linux workstation run `python3 -B -m unittest discover -s tests` and `cargo test --manifest-path core/Cargo.toml` (unchanged) and push; the Swift build and `AuthCheck` run on the `macos-15` runner through `remarp-release.yml` `workflow_dispatch` on the branch; the interactive sign-in is checked on the owner's Mac.

## Review Focus

1. The user closes the sign-in sheet or the browser page: `ASWebAuthenticationSessionError.canceledLogin` must leave the app signed out silently, without an error alert (test in Task 2 via the injectable session).
2. A refresh token that Cognito rejects (`invalid_grant`, revoked or expired after 30 days): the app deletes the Keychain item and shows signed out, not an error loop on every launch (test in Task 2).
3. The callback URL carries `error=access_denied` or a `state` that does not match: reject without exchanging (test in Task 1).
4. Launch with no network: restoring the session must not block the window or show an alert; it retries on the next account action (test in Task 2 with a failing transport).
5. `platformBaseURL` set to a non-https value: refused with a message, default kept (test in Task 1).

---

### Task 1: Auth core (config, PKCE, URLs, token parsing)

**Files:**
- Create: `tools/remarp-mac/app/Sources/Core/PlatformAuth.swift`
- Modify: `tools/remarp-mac/app/Sources/Core/Settings.swift` (add `platformBaseURL`)
- Test: `tools/remarp-mac/tests/swift/AuthCheck/main.swift`
- Create: `tools/remarp-mac/scripts/auth-check.sh` (builds the Rust core like `check.sh` does, then compiles `AuthCheck` from the same `app_sources` list `check.sh` uses, every `app/Sources/**/*.swift` except `App/main.swift`, plus `tests/swift/AuthCheck/main.swift`, linking `core/target/release/libremarp_core.a` with `-import-objc-header core/include/remarp_core.h` and `-framework AppKit -framework WebKit -framework AuthenticationServices -framework Security`; runs it; exits non-zero on failure)
- Modify: `tools/remarp-mac/scripts/check.sh` (call `scripts/auth-check.sh` and report `AuthCheck PASS/FAIL`; add `-framework AuthenticationServices -framework Security` to `swift_check`'s swiftc line), `tools/remarp-mac/scripts/build.sh` (same two frameworks on its swiftc lines)
- Modify: `.github/workflows/remarp-release.yml` (in `build`, **after** `package-release.sh`: `run: tools/remarp-mac/scripts/auth-check.sh`), so every task can be checked on the `macos-15` runner with `gh workflow run remarp-release.yml --ref <branch>`

**Interfaces:**
- Produces: `struct PlatformConfig: Decodable { region, userPoolId, clientId, authDomain: String; apiVersion: Int }`.
- Produces: `enum PKCE { static func verifier() -> String; static func challenge(for verifier: String) -> String }` (43-128 chars, base64url without padding, S256).
- Produces: `struct AuthRequest { let state: String; let verifier: String; func authorizeURL(_ c: PlatformConfig) -> URL }` → `https://<authDomain>/oauth2/authorize?response_type=code&client_id=…&redirect_uri=remarp%3A%2F%2Fauth%2Fcallback&scope=openid%20email%20profile&state=…&code_challenge=…&code_challenge_method=S256`.
- Produces: `func parseCallback(_ url: URL, expectedState: String) throws -> String` (returns the code; throws `AuthError.denied(String)`, `.stateMismatch`, `.malformed`).
- Produces: `struct TokenSet: Decodable { idToken, accessToken: String; refreshToken: String?; expiresIn: Int }` (snake_case keys), `struct IdClaims { sub, name, email: String; groups: [String]; exp: Date }`, `func decodeIdClaims(_ jwt: String) throws -> IdClaims` (payload only; signature is verified by the API).
- Produces: `Settings.platformBaseURL: URL` (get/set; setter throws `AuthError.insecureBaseURL` for non-https except `http://localhost`).

- [ ] **Step 1: Write `AuthCheck` failing assertions:** `PKCE.challenge(for: "dBjftJeZ4CVP-mJ92K9n9bL8rk5bDfY2gGVYbCVEBC8") == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"` (RFC 7636 appendix B); `verifier()` length in 43...128 and only unreserved characters; `authorizeURL` query contains exactly the parameters above; `parseCallback` with `code=abc&state=s1` → `"abc"`, with `state=s2` → `.stateMismatch`, with `error=access_denied` → `.denied`; `decodeIdClaims` on a fixture JWT with `cognito:groups: ["admins"]` → groups `["admins"]`; setting `platformBaseURL` to `http://example.com` throws and keeps the old value.
- [ ] **Step 2: Run on macOS (the runner via `gh workflow run`, or a Mac) `tools/remarp-mac/scripts/auth-check.sh`** — Expected: FAIL (does not compile).
- [ ] **Step 3: Implement `PlatformAuth.swift` and the settings change** (CryptoKit `SHA256`, `SecRandomCopyBytes`).
- [ ] **Step 4: Run** — Expected: PASS; on a Mac `scripts/check.sh` shows the other checks unchanged.
- [ ] **Step 5: Commit** `feat(remarp-mac): PKCE, callback and token parsing for platform sign-in`

### Task 2: Account session (sign in, restore, refresh, sign out)

**Files:**
- Create: `tools/remarp-mac/app/Sources/Core/Keychain.swift`, `tools/remarp-mac/app/Sources/Main/AccountSession.swift`
- Test: extend `tools/remarp-mac/tests/swift/AuthCheck/main.swift`

**Interfaces:**
- Consumes: Task 1 types.
- Produces: `protocol HTTPTransport { func send(_ r: URLRequest) async throws -> (Data, HTTPURLResponse) }` with `URLSession` conformance; `protocol WebAuthenticator { func authenticate(url: URL, callbackScheme: String) async throws -> URL }` with an `ASWebAuthenticationSession` implementation (`prefersEphemeralWebBrowserSession = false`, presentation anchor = key window).
- Produces: `enum KeychainStore { static func load(host: String) -> String?; static func save(_ refreshToken: String, host: String) throws; static func delete(host: String) }`.
- Produces: `@MainActor final class AccountSession { enum State { case signedOut, signingIn, signedIn(IdClaims) }; private(set) var state: State; var onChange: ((State) -> Void)?; init(baseURL: URL, transport: HTTPTransport, web: WebAuthenticator, keychain: KeychainStoring); func restore() async; func signIn() async throws; func signOut() async; func idToken() async throws -> String; func me() async throws -> [String: Any] }`. `KeychainStoring` is a protocol over `KeychainStore` so checks use an in-memory store.
- Token exchange: POST `https://<authDomain>/oauth2/token`, `application/x-www-form-urlencoded`, `grant_type=authorization_code&client_id&code&redirect_uri&code_verifier`. Refresh: `grant_type=refresh_token&client_id&refresh_token`. Sign-out: POST `/oauth2/revoke` (`token`, `client_id`), delete Keychain, state `.signedOut`; revoke failure is ignored.
- `me()`: GET `<base>/api/v1/me` with `X-Remarp-Token: <id token>`; 401 once → refresh and retry once.

- [ ] **Step 1: Write failing assertions** with a fake transport and fake web authenticator: sign-in happy path ends `.signedIn` with the fixture name and saves the refresh token; `canceledLogin` → `.signedOut`, no throw surfaced to UI (`signIn` returns normally); `invalid_grant` on restore → Keychain deleted, `.signedOut`; transport error on restore → `.signedOut`, Keychain kept; `idToken()` refreshes when `exp` is 4 minutes away and not when 10; `me()` sends `X-Remarp-Token`; `signOut()` deletes the Keychain item even when revoke fails.
- [ ] **Step 2: Run `scripts/auth-check.sh` on macOS** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(remarp-mac): platform account session with Keychain refresh token`

### Task 3: Menu, status and launch restore

**Files:**
- Modify: `tools/remarp-mac/app/Sources/App/MainMenu.swift` (add to `DeckActions`: `signIn(_:)`, `signOut(_:)`; in the `remarp` menu after `AI 설정…`: `플랫폼에 로그인…`, `로그아웃`, and a disabled item showing `<name>로 로그인됨` when signed in)
- Modify: `tools/remarp-mac/app/Sources/App/AppDelegate.swift` (create one `AccountSession` from `Settings.platformBaseURL`, `Task { await restore() }` after the window shows)
- Modify: `tools/remarp-mac/app/Sources/Main/MainWindowController.swift` (implement the two actions, `validateMenuItem` enabling exactly one of them by state)
- Modify: `tools/remarp-mac/app/Sources/Main/StatusBar.swift` (trailing label: signed-in name, empty when signed out)
- Modify: `tools/remarp-mac/README.md` (a short "Platform sign-in" section: what it does, base URL override `defaults write studio.reactive.presenter platformBaseURL https://…`, that signed out nothing changes)
- Test: the assertions go in `AuthCheck` against `MainMenu.build()` titles (AuthCheck compiles every app source, so `App/` and `Main/` types are available).

**Interfaces:**
- Consumes: `AccountSession`.

- [ ] **Step 1: Write failing assertions:** `MainMenu.build()` `remarp` submenu contains `플랫폼에 로그인…` and `로그아웃` in that order after `AI 설정…`; with a signed-out session, validation enables only sign-in.
- [ ] **Step 2: Run `scripts/auth-check.sh` on macOS** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `scripts/auth-check.sh` and `scripts/build.sh`** — Expected: PASS, app builds.
- [ ] **Step 5: Commit** `feat(remarp-mac): sign in and out from the remarp menu`

### Task 4: Runner run, draft spec revision, owner check

**Files:**
- Modify: `docs/superpowers/specs/2026-12-01-remarp-cloud-sharing-design.md` (status line: superseded by the presentation platform design in `Atom-oh/reactive_presentation`; keep the body for history, add a short "What changed" list: all decks public, no PDF links, any pool user publishes, owner + editors, Lambda URL + OAC instead of API Gateway, the platform is the source)

- [ ] **Step 1: Push the branch and run `gh workflow run remarp-release.yml --ref <branch>`; poll `gh run list --workflow remarp-release.yml --branch <branch> -L 1`** (treat an empty response as retry) — Expected: `build` job succeeds, including `auth-check.sh`.
- [ ] **Step 2: Owner check on a Mac** (needs Plan A Task 9 deployed): set `platformBaseURL` to the temporary domain, sign in with the owner's account, confirm the name shows in the status bar and menu, quit and relaunch (still signed in), sign out (Keychain item gone: `security find-generic-password -s studio.reactive.presenter.platform` fails).
- [ ] **Step 3: Commit** `docs(remarp): point the cloud sharing draft at the platform design`
