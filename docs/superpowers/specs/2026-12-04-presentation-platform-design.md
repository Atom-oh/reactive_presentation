# presentation.atomai.click 플랫폼화 설계

작성일: 2026-12-04. 상태: 대화에서 승인됨. 빌더 점검을 마쳤고 그 질문에도 답함.
범위: 이 저장소(`platform/`, `hub/`), `oh-my-cloud-skills`(`tools/remarp-mac`, `reactive-presentation` 스킬).

## 의도

지금 허브는 정적 GitHub Pages 사이트입니다(`main:/`, 커스텀 도메인 `presentation.atomai.click`).
덱은 이 저장소에서 Claude Code와 `reactive-presentation` 스킬로 작성하고, push하면 게시됩니다.
소유자는 이것이 플랫폼처럼 동작하기를 원합니다.

1. 지금처럼 누구나 로그인 없이 모든 덱을 봅니다.
2. ttobak Cognito 사용자 풀의 사용자가 Remarp Mac 앱에 로그인하고, 앱에서 덱(로컬 파일 또는
   플랫폼에 등록된 덱)을 작성하고 수정하고 게시하며, 앱에서 발표합니다.
3. 공개 허브를 Astryx 디자인 시스템으로 새로 만들고, Mac 앱 다운로드를 제공합니다.

성공 기준: 기존 URL이 계속 동작하고, Mac 앱에서 게시한 덱이 git push 없이 몇 초 안에 공개되며,
허브 목록에 나타납니다.

## 결정 사항 (소유자)

| 항목 | 결정 |
|---|---|
| 호스팅과 저장소 | 전부 S3 + CloudFront로 이전 (git도, git/S3 혼합도 아님) |
| 공개 범위 | 기존 덱과 새 덱 모두 공개. 비공개 덱 없음 |
| 게시 권한 | 로그인한 ttobak 풀의 모든 사용자 |
| 덱 수정 권한 | 덱 소유자와 소유자가 초대한 편집자 |
| Mac 앱 다운로드 | `oh-my-cloud-skills`의 `remarp-v*` GitHub Release 링크 (ad hoc 서명, 공증은 나중에) |
| 웹 에디터 | 없음. 작성은 Mac 앱에서 (Claude Code는 CLI로) |
| 허브 디자인 시스템 | Astryx |
| 덱의 원본 | 덱 폴더 전체 (Markdown, 빌드된 HTML, `common/`, 추가 페이지와 에셋). 빌드가 만들지 않는 수작업 수정도 보존 |
| 도메인 이전 시점 | Astryx 허브 완성 후 (2a단계). 그때까지 GitHub Pages가 서비스 |
| Remarp 원본 | 지금 Pages처럼 비공개 (Jekyll은 front matter가 있는 `.md`를 서비스하지 않음): 덱 안의 `.md`는 404, 폴더 전체는 로그인한 상태에서 API로만 다운로드 |

## 설계자가 정한 사항 (수정 가능)

- **플랫폼이 유일한 원본입니다.** 기존 덱은 한 번 가져오고, 이후에는 API가 기준이며 git에서 덱을
  수정하지 않습니다. 이유: 원본이 하나면 앱 수정과 git 수정이 충돌하지 않습니다.
- **Claude Code 작성은 `remarp` CLI로 계속합니다.** CLI는 같은 API를 사용합니다(`remarp login`,
  `remarp publish <dir>`, `remarp pull <slug>`). 최초 가져오기도 이 CLI를 쓰므로 CLI는 전환 전에
  존재하고, Claude Code 작업 흐름이 끊기지 않습니다.
- **빌드는 클라이언트에서 합니다.** Mac 앱(Rust core와 Python 컴파일 helper)이 HTML을 만듭니다.
  1단계에서 CLI는 빌드하지 않습니다(Claude Code가 스킬의 빌드를 실행한 뒤 `remarp publish`가
  폴더를 그대로 올립니다). 서비스는 빌드나 headless 브라우저를 실행하지 않습니다.
- **모든 Lambda 경로에 로그인 토큰이 필요합니다** (계정 규칙은 Lambda URL에 앱 수준 인증을
  요구합니다). 로그인하지 않은 방문자에게 필요한 것은 S3에 쓰는 정적 객체입니다:
  `/catalog.json`(덱 목록, 커밋, 삭제, 게시 중단마다 다시 씀)과 `/config.json`(배포 때 씀).
- **표시 이름은 저장하지 않습니다.** 공개 데이터에는 소유자 이름이 없습니다.
- **서버리스, VPC 없음.** VPC가 필요한 것이 없으므로 보안 그룹이나 로드 밸런서를 만들지 않습니다.
- 게시된 HTML의 발표자 노트는 지금 빌드가 만드는 그대로이며, 이 설계는 이를 바꾸지 않습니다.
- **덱의 기준:** 현재 허브가 카드로 링크하는 모든 최상위 폴더. 메타데이터는 `_presentation.md`
  front matter가 있으면 거기서, 없으면 가져올 때 그 카드(제목, 설명, 아이콘, 시간)에서 가져오며
  나중에 수정할 수 있습니다. 나머지 폴더는 정적 콘텐츠입니다.
- **가져오기는 다시 실행할 수 있습니다.** `remarp import`는 콘텐츠 해시를 비교해 바뀐 덱만 새 버전을
  만들므로, 전환 전에 git에서 수정한 내용은 다시 실행하면 반영됩니다. git 동결은 필요 없습니다.
- **GA4:** 덱 파일 안에 이미 있는 태그는 콘텐츠로 남습니다. 허브는 현재 루트 `index.html`과 같은
  GA4 속성을 씁니다. 아래 비목표가 제외하는 것은 새 분석 기능뿐입니다.

## 목표, 비목표, 반목표

목표: 안정적인 공개 URL. Mac 앱과 CLI에서 게시와 업데이트. 소유자/편집자 권한. 덱 목록, 덱 상세,
앱 다운로드가 있는 Astryx 허브. 다시 게시해도 어떤 덱도 파일이나 수작업 수정을 잃지 않음.

비목표: 웹 에디터, 비공개 또는 조직 전용 덱, 외부 PDF 공유 링크(이전 oh-my-cloud-skills 초안에
있던 기능), 댓글이나 새 분석 기능, 공증된 앱 배포.

반목표 (동작하더라도 실패인 것):
- 전환 후 기존 덱 URL, 덱 사이의 상대 링크(예: `../eks-hybrid-nodes-1h/media/*.mp4`),
  `sitemap.xml`, `robots.txt` 중 하나라도 깨짐.
- 덱 JavaScript에서 로그인 토큰이나 세션에 접근할 수 있게 됨.
- 가져온 덱을 다시 게시할 때 수작업 수정(`common/*.js`의 한글 IME 수정, GA4 태그, 범위를 한정한
  `theme-override.css`)이나 추가 페이지(`blog/`, `demo/`, `docs/`, `assets/`)가 빠짐.
- 게시에 다시 git push가 필요해지거나, 이전 중에 Claude Code 작업 흐름이 멈춤.
- ttobak의 스택이나 코드를 바꿔야 하거나, ttobak의 self sign-up 설정을 건드림.

## 제약

- 계정 규칙: 유일한 공개 진입점은 CloudFront입니다. API 컴퓨팅은 CloudFront OAC 뒤의 `AWS_IAM`
  인증 Lambda Function URL이며, 이 배포의 ARN으로 한정한 리소스 정책(`aws:SourceArn`)과 앱 수준
  인증(Cognito JWT 확인)을 둡니다. API Gateway 공개 엔드포인트, `NONE` 인증 URL, `0.0.0.0/0`,
  새 VPC는 없습니다.
- S3 Block Public Access를 켭니다. `SourceArn` 조건이 있는 OAC를 통해 CloudFront만 읽습니다.
- 비밀 값과 식별자는 SSM 파라미터에서 가져옵니다. 사용자 풀 id는 SSM에서 읽으며, 하드코딩하지 않고
  이 저장소에도 쓰지 않습니다(전환 전까지 이 저장소의 `docs/` 폴더가 공개되어 있습니다).
- ttobak 풀은 `AllowAdminCreateUserOnly: true`를 유지합니다. Remarp 스택은 가져온 풀에 자기 앱
  클라이언트만 추가합니다.
- 스택 리전은 ap-northeast-2, CloudFront 인증서는 us-east-1.
- 클라이언트 버전이 섞여 있는 것이 정상입니다. API는 선택 필드만 추가하며, 호환되지 않는 변경은
  새 경로 버전(`/api/v2`)으로 합니다.

## 검토한 방식

| 방식 | 장단점 | 결과 |
|---|---|---|
| A. git이 계속 원본. API가 GitHub App으로 커밋하고 Pages가 배포 | git 이력과 호스팅 유지. 몇 분의 지연, 병합 충돌, 서버에 GitHub 토큰 | 기각 |
| B. 전부 S3 + CloudFront, API와 DynamoDB | 즉시 게시, 버전과 권한이 자연스러움. DNS 전환과 AWS 운영 필요 | **소유자 선택** |
| C. 기존 덱은 Pages, 새 덱은 S3 | 지금 작업이 가장 적음. 원본 두 개와 호스트 두 개가 영구히 남음 | 기각 |

이전 후 원본: 플랫폼 단독(선택, 위의 설계자 결정 참고) 대 git과 앱을 함께 쓰고 CI로 동기화(기각:
같은 덱의 충돌과 읽기 전용 규칙 필요).

API 진입점: Lambda Function URL + OAC(선택, 계정 규칙이 허용) 대 Cognito authorizer가 있는
API Gateway(이전 초안의 방식, 여기서는 허용된 공개 진입점이 아님).

## 아키텍처

```
Viewer ──► CloudFront (presentation.atomai.click)
            ├─ /api/*      ─► Lambda Function URL (AWS_IAM, OAC) ─► DynamoDB, S3, KVS
            └─ default     ─► CloudFront Function (viewer request, KVS lookup) ─► S3 (OAC)
Mac app / CLI ── Cognito managed login (ttobak pool, client remarp-app) ── JWT in X-Remarp-Token
Mac app / CLI ── presigned PUT ──► S3 blobs/
```

### 변하지 않는 버전 위의 안정적인 URL

- S3 구조:
  - `hub/…`: 빌드된 Astryx 허브.
  - `decks/<slug>/<vid>/…`: 한 버전의 덱 폴더 전체(Markdown, 빌드된 HTML, 자체 `common/`, 추가
    페이지와 에셋). `<vid>`는 `v<rev>-<requestId 앞 8자리>`로 커밋 시도마다 고유하므로, 동시 커밋에서
    진 쪽이 이긴 쪽의 prefix에 쓰지 않습니다. `*.md`를 제외한 모든 파일을 서비스합니다.
  - `blobs/<sha256>`: 해시로 주소를 정하는 업로드 콘텐츠. 커밋이 blob을 버전 prefix로 복사하고,
    파일 확장자로 `Content-Type`을 지정합니다.
  - `manifests/<slug>/<vid>.json`: 한 버전의 `[{path, sha256, size}]`. 라우팅하지 않습니다.
  - `static/<path>/…`: 덱이 아닌 콘텐츠로, 현재 경로 그대로 서비스합니다. 허브 카드가 없는 폴더
    (`CallOps`, `architecture-diagrams`, `eks-capabilities`)와 덱이 링크하는 루트 파일
    (`/favicon.png`, `/common/…`, `common/pptx-theme/` 아래의 대표 이미지).
  - `meta/sitemap.xml`, `meta/robots.txt`, `meta/catalog.json`, `meta/config.json`.
- 기본 behavior의 CloudFront Function:
  - `/`, `/index.html`, 허브 경로 → `hub/…`.
  - KeyValueStore에 있는 `<slug>`의 `/<slug>/…` → `decks/<slug>/<vid>/…`. `.md`로 끝나는 경로 → 404.
  - 마지막 세그먼트에 `.`이 없고 끝에 슬래시가 없는 경로(`/<slug>`, `/<slug>/docs`) → Pages처럼 같은
    경로에 `/`를 붙여 301. 끝이 슬래시면 `index.html`을 붙입니다. 그래서 확장자 없는 파일
    (`LICENSE`, `CNAME` 등)은 업로드는 되지만 URL로 받을 수 없습니다(Pages와 다른 점).
  - 기존 정적 prefix → `static/…`. `/sitemap.xml`, `/robots.txt`, `/catalog.json`,
    `/config.json` → `meta/…`.
- 버전을 게시하면 KeyValueStore에 `slug → vid`를 씁니다. 게시 중단과 삭제는 키를 지우고(방문자는
  허브의 404를 봄), 숨김 해제는 다시 씁니다. 다시 쓴 URI에 버전이 들어가므로 캐시 키가 바뀌고
  무효화가 필요 없습니다. 버전 객체는 캐시 수명이 길고, 허브 HTML과 `meta/`는 짧습니다.
- 예약된 slug(생성 시 거부): `api`, `assets`, `hub`, `download`, `static`, `meta`, `decks`,
  `blobs`, `login`, `admin`, 그리고 기존 정적 prefix. slug는 `^[a-z0-9][a-z0-9-]{1,62}$`에
  맞아야 합니다.

### 데이터

DynamoDB (KMS):
- `Decks`: `slug`(PK), `ownerSub`, `editors`(sub 집합), `title`, `description`, `tags`, `icon`,
  `entry`(진입 페이지, 기본값 `index.html`), `duration`, `level`, `event`, `date`, `headRev`,
  `headVid`, `createdAt`, `updatedAt`, `takenDown`, `deleted`. `event`와 `audience`는
  `catalog.json`에 복사하지 않습니다.
  메타데이터는 게시할 때 `_presentation.md` front matter에서 가져옵니다.
- `Versions`: `slug`(PK), `rev`(SK, 증가하는 정수), `vid`, `requestId`, `createdBy`, `createdAt`,
  `contentHash`, `fileCount`, `bytes`.
- 사용자는 Cognito `sub`로 식별합니다. 표시 이름과 이메일은 필요할 때 ID 토큰에서 읽고 저장하지
  않습니다.

### 인증

- Remarp CDK 스택은 자체 SSM 파라미터 `/remarp/auth/user-pool-id`에서 id를 읽어 ttobak 풀을
  가져오고(ttobak은 이 값을 게시하지 않으므로 배포가 context 값으로 만듭니다), 그 풀에 공개 앱
  클라이언트 `remarp-app`(secret 없음) 하나를 만듭니다. 풀의 기존 managed login 도메인을 재사용하므로
  풀 수준 설정은 바뀌지 않습니다. 2026-12-04 확인: MFA 꺼짐. 풀의 PreSignUp 트리거는 로그인에
  적용되지 않고, PostAuthentication 트리거는 ttobak 테이블에 로그인을 기록만 하며 실패해도 통과하므로
  Remarp 로그인도 ttobak 활동 화면에 나타납니다.
  클라이언트 설정:
  - PKCE를 쓰는 authorization code와 콜백 `remarp://auth/callback`. Mac 앱이
    `ASWebAuthenticationSession`과 managed login 페이지로 사용합니다(관리할 loopback 포트 없음).
  - `ALLOW_USER_SRP_AUTH`와 `ALLOW_REFRESH_TOKEN_AUTH`. CLI가 브라우저 없는 로그인에 사용합니다.
  - 읽기와 쓰기 속성은 ttobak 자체 클라이언트처럼 `name`과 `email`로 한정합니다.
- 토큰은 `Authorization`이 아니라 `X-Remarp-Token` 헤더로 보냅니다. OAC 서명이 Lambda URL로 가는
  길에 `Authorization`을 덮어쓰기 때문입니다.
- 클라이언트는 모든 POST, PUT, DELETE 본문의 SHA-256 hex를 `x-amz-content-sha256`으로 보냅니다.
  OAC 뒤의 Lambda Function URL이 요구합니다. 큰 콘텐츠는 API를 거치지 않고 presigned URL로 S3에
  올립니다.
- Lambda는 풀의 JWKS로 JWT를 검증합니다(issuer, `token_use=access` 또는 `id`,
  `client_id`/`aud` = `remarp-app`, 만료).
- Mac 앱은 refresh token을 Keychain에 보관하고, CLI는 `~/.config/remarp/credentials.json`에
  권한 0600으로 보관합니다.
- `presentation.atomai.click`에서는 쿠키, 토큰, 로그인 페이지를 절대 서비스하지 않으므로 덱
  JavaScript가 자격 증명에 접근할 수 없습니다.

### 권한

| 누가 | 할 수 있는 것 |
|---|---|
| 누구나 | 허브, `catalog.json`, 게시 중단되지 않은 모든 덱 보기 (`.md` 제외) |
| 로그인한 풀 사용자 | 덱 만들기 (소유자가 됨). 복사하려고 아무 덱의 원본 다운로드 |
| 덱의 소유자나 편집자 | 새 버전 게시 |
| 소유자 | 편집자 추가와 제거. 덱 삭제 |
| 기존 `admins` 그룹 구성원 | 모든 덱의 게시 중단(숨김)이나 삭제 |

소유자가 수용한 위험: 풀에는 여러 앱의 사용자 약 45명이 있고, 이들 모두가 이 도메인에 임의의
JavaScript가 들어간 공개 페이지를 게시할 수 있습니다. 완화책: 관리자 게시 중단, 모든 버전에
`createdBy` 기록, CloudTrail과 Lambda 로그 보관, 코드 변경 없이 게시를 한 Cognito 그룹으로
제한하는 설정 플래그(`PUBLISHER_GROUP`, 기본값은 미설정).

### API (`/api/v1`, JSON)

정적 객체로 공개 (API가 아님):
- `/config.json` → `{region, userPoolId, clientId, authDomain, apiVersion: 1}`. Mac 앱과 CLI가
  기본 URL만으로 초기 설정을 가져옵니다.
- `/catalog.json` → 서비스 중인 덱의 `[{slug, title, description, tags, icon, entry, duration,
  level, date, updatedAt}]`.

모든 API 경로는 로그인 토큰이 필요하며, `/api/*`는 캐시하지 않습니다:
- `GET /api/v1/me` → sub, 이름, 호출자가 소유하거나 편집하는 덱, 관리자 여부.
- `GET /api/v1/decks/{slug}` → 메타데이터, `headRev`, 버전 목록(rev, createdAt).
- `GET /api/v1/decks/{slug}/files?rev=` → 그 버전 폴더 전체(`.md` 포함)의 presigned GET URL이 담긴
  `[{path, sha256, size, url}]` (Mac 앱과 `remarp pull`이 원본을 받는 방법).
- `POST /api/v1/decks` `{slug, title}` → 201, 호출자가 소유자. slug가 있으면 409, 예약됐거나 형식이
  틀리면 400.
- `POST /api/v1/decks/{slug}/uploads` `{files: [{path, sha256, size}]}` → 서비스에 없는 blob의
  presigned PUT URL. 소유자나 편집자만. 한도: 파일 2,000개, 파일당 100 MB, 버전당 1 GB(설정 가능).
- `POST /api/v1/decks/{slug}/versions` `{baseRev, requestId, files: [{path, sha256}]}` → 201과 새
  rev. `files`는 새 버전의 폴더 전체이며, 바뀌지 않은 파일은 해시만 다시 보내고 업로드하지 않습니다.
  조건부 쓰기: `baseRev`가 head가 아니면 현재 head와 함께 409. 같은 `requestId`가 다시 오면 이미 만든
  버전을 돌려줍니다. 커밋은 모든 blob이 있는지 확인하고, blob을 새 고유 버전 prefix로 복사한 뒤,
  `Versions`와 `Decks.headRev`를 한 조건부 트랜잭션으로 커밋합니다. 이것이 성공한 뒤에만 폴더에
  `_presentation.md`가 있으면 메타데이터를 갱신하고, KeyValueStore를 쓰고, `meta/sitemap.xml`과
  `meta/catalog.json`을 다시 만듭니다.
- `PATCH /api/v1/decks/{slug}` `{title?, description?, tags?, icon?, duration?}` → 소유자나 편집자.
  `_presentation.md`가 없는 덱용.
- `PUT /api/v1/decks/{slug}/editors` `{add: [email], remove: [sub]}` → 소유자만. 이메일은 Cognito
  `ListUsers`로 sub로 바꾸며 풀에 있어야 합니다.
- `DELETE /api/v1/decks/{slug}` → 소유자나 관리자. KVS 항목을 지우고 덱을 삭제로 표시합니다. S3
  객체는 지우지 않고 남깁니다(자동 만료 없음). 살아 있는 덱과 prefix를 공유하므로 lifecycle로
  가려낼 수 없고, 삭제된 덱, 경쟁에서 진 커밋의 prefix, 참조되지 않는 `blobs/` 정리는 후속
  작업입니다.
- `POST /api/v1/decks/{slug}/takedown` `{hidden: true|false}` → 관리자만.
- `POST /api/v1/admin/static` `{target: static|meta|hub, files: [{path, sha256}]}` → 관리자만.
  `remarp import`와 허브 배포에 사용합니다.

오류는 `{error, code}`이며 400, 401, 403, 404, 409, 413을 씁니다. 404 custom error response가
배포 전체에 적용되므로 `/api/*`의 404 body는 JSON 대신 허브의 404 HTML로 바뀝니다. 클라이언트는
404를 status로만 판단합니다(`no_versions`와 `not_found`를 구분하지 않음).

### 허브 (`hub/`, Astryx)

- Astryx와 자체 빌드 단계로 만듭니다. 결과물은 정적이며 `hub/`에 올립니다. 덱은 일반 HTML로
  남고, "빌드 도구 없음" 규칙은 이제 덱에만 적용됩니다.
- 페이지: 덱 목록(검색, 태그 필터, 날짜 정렬), 덱 상세(그 버전의 `_presentation.md`에서 가져온
  블록과 시간, 열기, 발표자 화면으로 열기), Mac 앱 다운로드(최신 `remarp-v*` 릴리스 파일과 ad hoc
  서명 앱의 첫 실행 안내).
- `/catalog.json`과 덱 파일만 읽습니다. 웹에는 로그인 UI가 없습니다. 현재 허브의 브라우저 내 PDF,
  ZIP, PPTX 내보내기 버튼을 유지합니다.
- 시각 디자인은 2a단계에서 소유자와 함께 정합니다(목업 먼저).

### Mac 앱 (`oh-my-cloud-skills/tools/remarp-mac`)

- 계정: 로그인, 로그아웃, 로그인한 이름 표시. 로그아웃 상태에서는 지금처럼 동작합니다(로컬 파일과
  URL 발표).
- 플랫폼 덱 목록: 덱을 수정 가능한 작업 사본으로 열기(`GET …/files`로 폴더 전체 다운로드), 공개
  URL로 발표하기(기존 URL 발표 기능), 새 slug로 복사하기.
- 게시: Markdown이 바뀐 블록의 HTML만 다시 빌드하고 나머지 파일은 바이트 그대로 유지합니다(빌드가
  기존 `common/` 파일을 기본 프레임워크 사본으로 덮어쓰면 안 됩니다). 그다음 없는 blob을 올리고
  `baseRev`와 함께 폴더 전체를 커밋합니다. 409가 오면 플랫폼 head를 다시 불러오도록 제안하고 로컬
  사본은 유지합니다.
- `_presentation.md`가 없는 덱(예: `checkpointless-training`)은 발표하고 파일을 교체할 수 있지만
  Markdown에서 다시 빌드할 수는 없습니다.
- 소유자용 편집자 대화상자.
- oh-my-cloud-skills의 이전 클라우드 공유 초안
  (`docs/superpowers/specs/2026-12-01-remarp-cloud-sharing-design.md`)은 이 설계를 가리키도록
  고치고, 이 설계가 대체하는 내용은 뺍니다. 그 저장소에서는 다른 세션이 Mac 앱 빌드를 작업하고
  있으므로, 그쪽 변경은 그 세션과 조율합니다.

### CLI (`remarp`)

- `platform/cli/`에 Python으로 둡니다. SRP 구현 방식은 빌더가 정합니다.
- `remarp login`, `remarp whoami`, `remarp publish <deck-dir> [--slug]`(폴더를 그대로 올리고
  커밋. `--allow-common-changes`가 없으면 바뀐 `common/` 파일을 나열하고 멈춤. 기본 빌드로 다시
  만들면 그곳의 수작업 수정이 조용히 되돌아가기 때문), `remarp pull <slug>`,
  `remarp editors <slug> --add <email>`.
- `remarp import <repo-root>`(관리자): 허브가 링크하는 모든 폴더를 호출자를 소유자로 하여 덱으로
  가져오고, 덱이 참조하는 나머지는 `static/`으로 복사하며, 다시 실행하면 콘텐츠 해시가 바뀐 덱만
  새 버전을 게시합니다.

## 이전과 전환

1. 임시 CloudFront 도메인으로 스택을 배포합니다. 방문자에게는 아무것도 바뀌지 않습니다.
2. 이 저장소를 대상으로 `remarp import`를 실행합니다(위의 덱 기준 참고). 현재 루트 `index.html`은
   검증용 임시 허브로만 올립니다.
3. 임시 도메인에서 현재 Pages와 비교해 검증합니다: 이전한 모든 경로의 상태, `Content-Type`,
   리다이렉트, 바이트가 일치합니다(덱 안의 `.md`는 양쪽 모두 404). 덱 사이의 상대 링크가 동작하고,
   `sitemap.xml`이 같은 페이지를 나열합니다. 지금 Pages가 서비스하는 저장소 내부 파일(`CLAUDE.md`,
   `README.md`, `ISSUES.md`, `화해.md`, `docs/`)은 의도적으로 이전하지 않으며, 예상된 차이로
   나열합니다.
   git과 플랫폼이 일치할 때까지 가져오기를 다시 실행합니다.
3a. Astryx 허브(2a단계)를 기다려 배포하고, 가져오기를 마지막으로 한 번 더 실행합니다.
4. us-east-1에서 `presentation.atomai.click`의 ACM 인증서를 발급하고(`atomai.click` 호스팅 영역에서
   DNS 검증) 대체 도메인으로 추가합니다.
5. Route 53 레코드를 GitHub Pages CNAME에서 CloudFront alias로 바꿉니다. 그다음 Pages 커스텀
   도메인과 `CNAME` 파일을 지우고 Pages를 끕니다.
6. 덱 콘텐츠는 소유자가 지우기로 정할 때까지 이 저장소에 보관용으로 남습니다.

## 단계

1. Orca orchestration으로 조율하며 함께 진행:
   - `platform/`: CDK 스택(`remarp-app` 클라이언트 포함), API, CLI, 가져오기, 임시 도메인에서 검증.
     전환은 하지 않습니다.
   - `oh-my-cloud-skills/tools/remarp-mac`: 로그인과 로그아웃(PKCE와 `ASWebAuthenticationSession`을
     쓰는 managed login, Keychain, 토큰 갱신)과 `GET /api/v1/me`. 2026-12-04 소유자 결정입니다.
     앱은 Rust core 위의 AppKit이라 macOS에서만 빌드됩니다. 이 Linux 작업 환경에서는 `cargo test`와
     Python 테스트를 실행하고, Swift 빌드와 검사는 기존 `remarp-release.yml`(브랜치에서
     `workflow_dispatch`)로 `macos-15` 러너에서 실행하며, 대화형 로그인은 소유자의 Mac에서 한 번
     확인합니다.
2. 병렬로:
   - a. `hub/`: 임시 허브를 대체하는 Astryx 허브.
   - b. `oh-my-cloud-skills`: Mac 앱의 플랫폼 목록, 작업 사본, 게시, 편집자.
3. 2a가 끝나면 전환(위의 3a에서 5단계). 2b는 나중에 끝나도 됩니다.
4. `reactive-presentation` 스킬: 배포 단계를 GitHub Pages에서 `remarp publish`로 바꿉니다.

## 빌더에게 맡기는 것

위 제약 안에서 CDK 언어와 구조, Lambda 런타임, KVS 키 형식, 업로드 한도, 캐시 수명, CLI의 SRP
구현, 가져오기의 메타데이터 매핑, 테스트 전략.
