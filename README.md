# Reactive Presentation

> 인터랙티브 HTML 슬라이드쇼 허브 | Canvas 애니메이션, 라이브 시뮬레이터, 퀴즈

브라우저에서 바로 실행되는 동적 프레젠테이션 플랫폼입니다.
PPT 대신 HTML/CSS/JS로 16:9 슬라이드를 구성하며, Canvas 애니메이션, 버튼 인터랙션, 실시간 시뮬레이터, 자동 채점 퀴즈를 지원합니다.

---

## 사용 가이드

로그인, Mac 앱 설치, 게시, 고객 공유, 발표, 휴대폰 리모컨, PDF 저장은 **[사용 가이드](platform/USER_GUIDE.md)** 를 보세요.

## Presentations

발표자료 목록은 [presentation.atomai.click](https://presentation.atomai.click/)에서 봅니다.

EKS Auto Mode·Karpenter [버전 검토 및 공식 출처](eks-observability-ops/version-update.md) (2026-10-15): EKS **1.37**, 직접 설치한 Karpenter **v1.15.0** (Kubernetes 1.37은 공식 호환성 표 기준 **1.15.x** 필요, Auto Mode는 AWS가 관리해 버전을 지정하지 않음). Auto Mode의 관리형 업데이트와 직접 설치한 Karpenter의 호환성·업그레이드 절차를 구분합니다.

---

> 발표 호스팅 플랫폼(배포, `remarp` CLI, 이전 검증)은 [platform/README.md](platform/README.md)를 참고합니다.

## Project Structure

```
reactive_presentation/
├── index.html                  # Hub 페이지
├── common/                     # Hub 페이지가 쓰는 프레임워크
├── platform/                   # 호스팅 플랫폼 (CDK, API, remarp CLI, 사용 가이드)
└── {slug}/                     # 발표자료 하나가 폴더 하나
    ├── common/                 #   발표자료별 프레임워크 사본
    ├── index.html              #   목차 페이지
    └── 01-block-name.html      #   블록 파일
```

발표자료마다 `common/` 사본을 두므로, 한 발표의 프레임워크를 바꿔도 다른 발표는 그대로입니다.

### 새 프레젠테이션 추가 방법

```
1. 폴더 생성:  {slug}/ 와 {slug}/common/
2. 목차 작성:  {slug}/index.html
3. 블록 작성:  {slug}/01-block-name.html, 02-...
4. 게시:       platform/cli/remarp publish ./{slug} --slug {slug}
```

별도 빌드 없이 HTML만 작성하면 됩니다. 게시한 공개 덱은 허브 목록에 자동으로 나타납니다.

---

## How It Works

각 슬라이드는 `<div class="slide">` 단위로 구성되며, `SlideFramework`가 키보드/터치 내비게이션, 진행률 표시, URL 해시 동기화를 처리합니다.

```html
<!-- 슬라이드 구조 -->
<div class="slide-deck">
  <div class="slide title-slide">
    <h1>제목</h1>
    <p class="subtitle">부제목</p>
  </div>

  <div class="slide">
    <div class="slide-header"><h2>슬라이드 제목</h2></div>
    <div class="slide-body">
      <!-- Canvas 애니메이션, 버튼, 시뮬레이터 등 -->
    </div>
  </div>
</div>

<script src="common/slide-framework.js"></script>
<script>
  const deck = new SlideFramework({
    footer: 'Company Name',
    logoSrc: 'common/pptx-theme/images/logo_1.png',
    presenterNotes: { 1: '첫 슬라이드 노트', 2: '...' }
  });
</script>
```

### 동적 슬라이드 예시

일반 PPT와 달리, 각 슬라이드 안에서 **JavaScript로 동작하는 인터랙션**을 구현합니다:

- **Canvas 애니메이션:** `requestAnimationFrame` 기반 실시간 렌더링 (아키텍처 흐름, 노드 시뮬레이터)
- **버튼 인터랙션:** Scale-Out/Scale-In 버튼으로 상태 변화 체험
- **시뮬레이터:** 슬라이더로 파라미터 조정 → 실시간 결과 시각화
- **비교 토글:** A vs B 옵션을 버튼으로 전환
- **자동 채점 퀴즈:** 정답/오답 즉시 피드백

---

## Keyboard Shortcuts

발표 키와 화면 구성별 발표 방법은 [사용 가이드의 발표](platform/USER_GUIDE.md#발표)를 보세요.

---

## PPTX Theme Support

기업 PPTX 템플릿에서 색상, 폰트, 로고를 추출하여 슬라이드에 적용할 수 있습니다:

```bash
# PPTX 테마 추출
python3 ~/.claude/skills/reactive-presentation/scripts/extract_pptx_theme.py template.pptx -o common/pptx-theme/

# 결과물
# common/pptx-theme/
# ├── theme-manifest.json     # 색상, 폰트, 로고 메타데이터
# ├── theme-override.css      # CSS 변수 오버라이드
# └── images/logo_1.png       # 추출된 로고
```

---

## Getting Started

```bash
# 로컬 서버 실행
python3 -m http.server 8080

# 브라우저에서 열기
open http://localhost:8080
```

## Deploy

presentation.atomai.click은 플랫폼(CloudFront, S3)이 서비스합니다. 덱 폴더를 `git push`해도 사이트는 바뀌지 않습니다. 덱은 `remarp publish`로 게시합니다. 플랫폼 배포와 운영은 [platform/README.md](platform/README.md)를 보세요.
