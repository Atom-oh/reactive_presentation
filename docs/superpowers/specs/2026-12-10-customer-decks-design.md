# 고객사 장표: 비밀번호로 여는 고객사별 덱 목록

상태: 초안 (2026-12-10). 상위 설계: `2026-12-04-presentation-platform-design.md`.

## 의도

발표자는 고객사마다 맞춘 장표를 만듭니다. 고객 정보가 들어 있지는 않지만, 다른 고객사나 검색
엔진에 그대로 공개되는 것은 원하지 않습니다. 고객사 사람이면 누구나 링크 하나와 비밀번호 하나로
그 고객사용 장표를 모두 찾아보고 열 수 있어야 합니다. 계정은 만들지 않습니다.

예: `https://presentation.atomai.click/acme/` 에 들어가 비밀번호를 한 번 넣으면 acme용 장표 목록이
보이고, `/acme/<slug>/` 로 각 장표가 열립니다. (`acme`는 예시입니다. 이 저장소는 공개이므로 실제
고객사 이름이나 비밀번호를 문서, 코드, 테스트, PR 본문에 쓰지 않습니다.)

## 목표

- 고객사 경로 `/<customer>/` 아래에 그 고객사의 덱 목록과 덱을 둡니다.
- 비밀번호를 모르면 목록도, 덱 파일도 받을 수 없습니다. 검사는 CloudFront 엣지에서 합니다.
- 고객사 덱은 공개 허브, `/catalog.json`, `/sitemap.xml`에 나오지 않고, 공개 경로 `/<slug>/`로도
  열리지 않습니다.
- 게시자는 지금처럼 Cognito로 로그인한 `remarp publish`로 고객사 덱을 올립니다. Cognito로 로그인한
  사용자는 누구나 어느 고객사에든 덱을 올릴 수 있고, API와 앱으로 모든 고객사의 덱 목록과 덱을 볼 수
  있습니다. 브라우저로 고객사 페이지를 열 때는 Cognito 사용자도 비밀번호를 넣습니다.
- 관리자는 고객사를 만들고, 비밀번호를 바꾸고, 지울 수 있습니다. 비밀번호를 바꾸면 이전
  비밀번호로 받은 쿠키는 바로 막힙니다.

## 하지 않는 것

- 개인별 계정, 열람 기록, 한 사람만 막기. 고객사 단위 공유 비밀번호뿐입니다.
- 대입 시도 횟수 제한, WAF. 자료가 민감하지 않다는 소유자 판단에 따른 선택입니다 (아래 "접근 방식").
- 기존 공개 덱을 고객사 덱으로 옮기거나 그 반대. 필요하면 새 slug로 다시 게시합니다.
- Astryx 허브와 Mac 앱의 고객사 목록 화면. 각각 다음 단계입니다. 이번 목록 페이지는 단순한
  정적 페이지이고, Astryx 허브가 나오면 그 디자인으로 바꿉니다.
- 한 덱을 여러 고객사에 동시에 두기.

## 하지 말아야 할 것 (실패로 보는 경우)

- 비밀번호를 브라우저에서만 확인해서, 덱 URL을 아는 사람이 쿠키 없이 파일을 받을 수 있는 것.
- 공개 `catalog.json`, `sitemap.xml`, 허브, `robots.txt`에 고객사 이름이나 고객사 덱 slug가 나오는 것.
- 비밀번호나 비밀번호와 같은 값을 git, 로그, 응답 본문에 남기는 것.
- 기존 공개 덱의 URL이나 동작이 바뀌는 것.

## 제약

- 공개 진입은 CloudFront뿐. 새 VPC, API Gateway, 로드 밸런서를 만들지 않습니다. API는 지금의
  Lambda Function URL (`AWS_IAM`, OAC, `SourceArn`, 앱 수준 인증)을 그대로 씁니다.
- Cognito self sign-up은 계속 꺼 둡니다. 고객사 열람자는 Cognito를 쓰지 않습니다.
- 새 AWS 리소스 없이 지금의 CloudFront Function, KeyValueStore(KVS), Lambda, DynamoDB, S3로 합니다.

## 접근 방식

소유자와 세 가지를 비교했고 B를 골랐습니다.

- A. 브라우저에서만 확인: 페이지가 비밀번호를 묻고 맞으면 목록을 보여 줍니다. 가장 가볍지만 덱 URL을
  알면 비밀번호 없이 열립니다. 위의 "하지 말아야 할 것"에 걸려 제외했습니다.
- **B. 엣지에서 쿠키 값 비교 (선택)**: 비밀번호를 넣으면 페이지가 그 해시를 쿠키로 저장하고, router가
  요청마다 쿠키를 KVS에 둔 고객사 값과 비교합니다. Lambda 호출이 늘지 않고, 비밀번호 없이는 파일을
  받을 수 없습니다. 대입 시도 제한이 없다는 약점은 소유자가 받아들였습니다.
- C. API가 HMAC 서명 쿠키 발급, 시도 제한, 즉시 회수: 가장 단단하지만 이 자료에는 과합니다.

## 설계

### 이름과 경로

- 고객사 이름은 slug와 같은 규칙(`^[a-z0-9][a-z0-9-]{1,62}$`)이고, 덱 slug와 같은 이름 공간을
  씁니다. 고객사 이름은 덱 slug로 쓸 수 없고, 덱 slug는 고객사 이름으로 쓸 수 없습니다. 예약어
  (`RESERVED_SLUGS`)도 둘 다 쓸 수 없습니다.
- 고객사 덱의 slug도 전역에서 유일합니다. URL은 `/<customer>/<slug>/…` 입니다.

### KVS 값

| 키 | 값 | 뜻 |
| --- | --- | --- |
| `<customer>` | `c:<hash>` | 고객사. `<hash>`는 아래 쿠키 값과 같음 |
| `<slug>` (고객사 덱) | `p:<customer>:<vid>` | 고객사 덱의 현재 버전 |
| `<slug>` (공개 덱) | `d:<vid>` | 지금과 같음 |

`<hash>` = `sha256_hex("remarp-customer:" + <customer> + ":" + <password>)`. 고객사 이름을 섞어서
같은 비밀번호를 쓰는 두 고객사의 값이 달라지게 합니다. 문자열은 UTF-8 바이트로 해시하고, 비밀번호는
자르거나(trim) 정규화하지 않습니다. 브라우저(SubtleCrypto)와 API가 같은 값을 내야 하므로 둘 다 같은
테스트 값(한글 비밀번호 포함)으로 고정합니다.

### 쿠키와 비밀번호 입력

- 쿠키 이름 `rp_c_<customer>`, 값 `<hash>`, `Path=/<customer>/`, `Secure`, `SameSite=Lax`,
  `Max-Age=2592000`(30일). 고객사마다 쿠키가 따로라서, 다른 고객사 경로로는 보내지지 않습니다.
- 비밀번호 입력 페이지(`hub/customer-gate.html`)는 정적 페이지입니다. 비밀번호를 받아
  SubtleCrypto로 `<hash>`를 계산하고, 쿠키를 쓴 뒤 같은 URL을 다시 엽니다. 맞지 않으면 다시 이 페이지가
  나오므로, 페이지는 "비밀번호가 맞지 않습니다"를 보여 줄 수 있게 직전 시도 여부를 기억합니다
  (예: sessionStorage). 비밀번호를 서버로 보내지 않습니다. `<meta name="robots" content="noindex">`.
- gate 페이지는 덱 URL 그대로 응답되므로 `Cache-Control: no-store`로 올립니다. 그래야 쿠키를 쓴 뒤
  다시 열 때 브라우저가 gate 페이지를 재사용하지 않습니다. 목록 페이지도 `no-store`, 고객사
  `catalog.json`은 `private, max-age=60`입니다.
- 쿠키 값은 비밀번호와 같은 효력이 있습니다. 비밀번호를 바꾸면 KVS 값이 바뀌어 기존 쿠키가 모두
  맞지 않게 됩니다(KVS 전파 수십 초).

### router (CloudFront Function, viewer-request)

캐시 조회 전에 실행되므로 기본 behavior의 캐시 정책은 그대로 둡니다. 첫 조각 `first`의 KVS 값이
`c:`로 시작하면:

1. 쿠키 `rp_c_<first>`가 값의 `<hash>`와 같지 않으면, URI를 `/hub/customer-gate.html`로 바꿉니다.
   (`/hub/404.html`처럼 router 밖 behavior에 둘지, 기본 behavior에서 rewrite할지는 빌더가 정합니다.
   어느 쪽이든 쿠키 없는 요청에 고객사 파일이 나가면 안 됩니다.)
2. 쿠키가 맞으면:
   - `/<customer>/`, `/<customer>/index.html` → 고객사 목록 페이지 `hub/customer.html` (모든 고객사가
     같은 파일을 씁니다). 덱 안의 `../index.html` 링크가 고객사 목록으로 갑니다.
   - `/<customer>/catalog.json` → `meta/customers/<customer>/catalog.json`.
   - `/<customer>/<slug>/…` → `<slug>`의 KVS 값이 `p:<customer>:<vid>`일 때만
     `decks/<slug>/<vid>/…`. 다른 고객사의 덱이거나 공개 덱이면 404. `.md`, 숨김 조각, `..` 검사는
     공개 덱과 같습니다.
   - `/<customer>/<static>/…` (두 번째 조각의 KVS 값이 `s`) → `/static/<static>/…`. 지금 덱들이 쓰는
     `../favicon.png`, `../common/…` 링크가 고객사 덱에서도 열립니다. 숨김 조각 검사는 공개 static과
     같습니다.
   - 끝에 `/`가 없고 마지막 조각에 `.`이 없으면 지금처럼 301.

공개 경로 `/<slug>/`에서 KVS 값이 `p:`이면 `d:`가 아니므로 허브로 가서 404가 됩니다. 고객사 덱이
공개 경로로 새지 않습니다.

### API

- `DeckItem`에 `customer?: string`. 덱을 처음 만들 때 정하고 바꾸지 않습니다.
- `POST /api/v1/decks` 본문에 `customer` (선택). 그 고객사가 있어야 합니다(KVS `c:`). 고객사별 게시자
  제한은 없습니다. 로그인한 사용자는 누구나 어느 고객사에든 만들 수 있고, `publisherGroup`이 설정되어
  있으면 공개 덱과 똑같이 그 그룹만 만들 수 있습니다. 만든 뒤의 수정 권한(소유자, 편집자, 관리자)도
  공개 덱과 같습니다.
- slug 검사: 덱을 만들 때 그 이름이 고객사(KVS `c:`)면 `reserved`.
- API가 KVS를 읽어야 합니다(고객사 확인, 이름 충돌 검사, 고객사 목록). `EdgeMap`에 키 하나 읽기와 키
  목록을 더하고, Lambda 역할에 `cloudfront-keyvaluestore:GetKey`, `ListKeys`를 더합니다.
- `reconcileRoute`: 고객사 덱은 `d:<vid>` 대신 `p:<customer>:<vid>`를 씁니다. 삭제, 게시 중단은 지금처럼
  키를 지웁니다.
- 목록: 공개 `meta/catalog.json`과 `meta/sitemap.xml`에서 고객사 덱을 뺍니다. 커밋, 삭제, 게시 중단,
  메타데이터 변경 때 KVS에 있는 모든 고객사의 `meta/customers/<customer>/catalog.json`을 다시
  만듭니다(필드는 공개 catalog와 같음). 덱이 하나도 없는 고객사는 `[]`입니다. 지금 이 네 곳에서 따로
  부르는 sitemap, catalog 갱신을 함수 하나로 묶어 어느 곳도 고객사 목록을 빠뜨리지 않게 합니다.
- 고객사 덱의 읽기 API(`GET /api/v1/decks/{slug}`, 버전 목록, `files`)는 공개 덱과 같습니다. 로그인한
  사용자는 누구나 씁니다(소유자 결정).
- 로그인 사용자용 고객사 목록 API (다음 단계의 Mac 앱이 씁니다):
  - `GET /api/v1/customers`: 고객사 이름과 덱 수. 해시는 돌려주지 않습니다.
  - `GET /api/v1/customers/{customer}/catalog`: `meta/customers/<customer>/catalog.json`과 같은 내용.
    엣지의 쿠키 검사를 거치지 않고 Cognito 토큰으로 받습니다.
- 관리자 전용 고객사 API:
  - `PUT /api/v1/admin/customers/{customer}` `{password}`: 만들기 또는 비밀번호 바꾸기. 이름이 덱
    slug(Decks 테이블에 있음, 삭제된 덱 포함)이거나 `c:`가 아닌 KVS 키면 409, 형식이 틀리거나 예약어면
    400. 삭제된 덱도 `reconcileRoute`로 자기 KVS 키를 지우므로 그 이름은 쓸 수 없습니다. `<hash>`를 계산해 KVS에 `c:<hash>`를 씁니다.
    비밀번호는 저장하지도 로그에 남기지도 않습니다. 비밀번호 길이 하한(예: 8자)만 검사합니다.
  - `DELETE /api/v1/admin/customers/{customer}`: KVS 키를 지웁니다. 삭제되지 않은 그 고객사 덱(게시
    중단된 덱 포함)이 남아 있으면 409. 게시 중단을 풀었을 때 없는 고객사의 `p:` 경로가 생기지 않게
    하려는 것입니다.
  - 고객사를 만들고 비밀번호를 정하는 일은 관리자만 합니다. 비밀번호를 정하는 사람을 좁혀 두려는
    것입니다. (설계자 판단)

### CLI

- `remarp publish <folder> --customer <name>`: 새 덱을 고객사 덱으로 만듭니다. 이미 있는 덱에
  다른 `--customer`를 주면 오류이고, `--customer` 없이 publish하면 기존 고객사를 따릅니다(CLI는 `GET`
  응답의 `customer`로 압니다). 결과 URL은 `<base>/<customer>/<slug>/`. (설계자 판단)
- `remarp customer set <name>`: 비밀번호를 두 번 묻고(화면에 표시하지 않음) 만들거나 바꿉니다.
- `remarp customer remove <name>`. `set`과 `remove`는 관리자만 됩니다.
- `remarp customer list`: 로그인한 누구나. 고객사 이름과 덱 수를 보여 줍니다.

### 정적 페이지 배포

`customer-gate.html`과 `customer.html`의 소스는 `platform/` 안에 둡니다. CDK `BucketDeployment`
(`prune: false`, `destinationKeyPrefix: 'hub'`)로 두 파일만 올립니다. 기존 허브 파일(`remarp import`의
`hub` 대상)은 건드리지 않으므로 허브 바이트가 그대로입니다. (설계자 판단)

### 목록 페이지

`hub/customer.html`은 같은 경로의 `catalog.json`을 읽어 카드 목록(제목, 설명, 날짜, 소요 시간)을
보여 줍니다. 지금 허브와 비슷한 모양이면 충분합니다. 덱이 없으면 "아직 장표가 없습니다".

## 빌더에게 맡기는 것

- gate 페이지와 목록 페이지의 모양, 문구(한국어).
- 쿠키 비교를 상수 시간으로 할지(필요 없다고 봄), router 안의 코드 구조.
- 고객사 catalog를 다시 만드는 시점의 세부(어떤 변경이 어떤 고객사 catalog를 건드리는지).
- 테스트 구성. router, API, CLI 각각에 위의 경로 규칙과 권한 규칙을 고정하는 테스트가 있어야 합니다.

## 확인 방법

지금 배포된 `RemarpPlatform` 스택의 CloudFront 도메인(스택 출력 `DistributionDomainName`)이 임시
도메인입니다. `presentation.atomai.click`의 DNS는 아직 GitHub Pages를 가리키므로, router를 이 스택에
배포해도 실제 방문자에게는 영향이 없습니다. 별도 스테이징 스택은 만들지 않습니다.

- 임시 도메인에서 예시 고객사(`acme`)를 만들고, 덱 하나를 `--customer acme`로 게시합니다.
- 쿠키 없이 `/acme/`, `/acme/catalog.json`, `/acme/<slug>/index.html`은 gate 페이지만 받습니다.
- 맞는 쿠키로 셋 다 받고, 공개 `/<slug>/`, `/catalog.json`, `/sitemap.xml`에는 나오지 않습니다.
- 비밀번호를 바꾸면 이전 쿠키로는 gate 페이지가 나옵니다.
- 같은 덱 URL을 쿠키를 넣고 연 다음 쿠키 없이 다시 열면 gate 페이지가 나옵니다.
- 고객사 덱 안의 `../favicon.png`와 `../index.html`이 열립니다.
- 쿠키 없이 Cognito 토큰만으로 `GET /api/v1/customers`와 `GET /api/v1/customers/acme/catalog`가 목록을
  돌려줍니다.
- 기존 공개 덱과 허브는 바이트까지 그대로입니다(`verify-parity.py`).
