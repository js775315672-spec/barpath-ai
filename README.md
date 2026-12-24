# BARPATH AI

오프라인 우선 개인용 **바패스 · VBT · MediaPipe 33점 관절 AI · 운동역학 · 개인화 추천** 로컬 웹앱(PWA)입니다. 유료 API나 별도 백엔드 서버 없이 브라우저 내부에서 동작합니다.

## 1. 빠른 실행 (로컬 HTTP 서버 권장)

Service Worker 오프라인 캐시와 ES Module 로드를 위해 `index.html`을 더블클릭하지 말고 **로컬 HTTP 서버**로 실행하세요.

### 방법 A: 배포본(`dist/` 또는 ZIP 압축 해제 폴더)만 실행
```bash
# Python 3 (Windows / macOS / Linux)
cd dist
python -m http.server 4173 --bind 0.0.0.0
```
- **Windows PC 브라우저**: `http://localhost:4173` 접속
- **갤럭시 스마트폰(동일 Wi-Fi)**: PC의 내부 IP 확인(`ipconfig`) 후 `http://<PC_IP>:4173` 접속  
  > 참고: 스마트폰 PWA 설치 및 오프라인 Service Worker 등록에는 브라우저 보안 정책상 `localhost` 또는 HTTPS 환경이 필요합니다.

### 방법 B: 소스 프로젝트에서 빌드·실행
```bash
npm install
npm run prepare:mediapipe   # 원본 WASM/모델 SHA-256 검증 및 2MB 분할 파일 생성
npm run build               # dist/ 및 SHA-256 검증 포함 dist/sw.js 생성
npm run preview             # http://0.0.0.0:4173 (allowedHosts: true)
```

## 2. 테스트 및 무결성 검증

```bash
# 전체 단위·회귀·감사 시험(T01–T32 포함) 실행
npm test
# 또는
npx vitest run
```

### 분할 MediaPipe AI 자산 확인
`dist/mediapipe-chunks/` 내 모든 파일은 프록시 4MB 응답 제한으로 잘리지 않도록 **2 MiB 이하**로 분할되어 있으며, `manifest.json`에 버전(`0.10.35`), 원본 크기, 조각별·전체 SHA-256이 기록되어 있습니다.

```bash
# dist/ 내 3MB 초과 파일 유무 확인 (정상: 출력 없음)
find dist -type f -size +3M

# 원본 node_modules/@mediapipe/tasks-vision/wasm 과 SHA-256 일치 확인
sha256sum node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm \
          public/mediapipe/wasm/vision_wasm_internal.wasm
```

- **앱 실행 런타임**: `poseAI.js`가 SIMD(`vision_wasm_internal`) 지원 여부를 검사해 실패 시 non-SIMD(`vision_wasm_nosimd_internal`)로 자동 폴백하며, 모든 조각과 재조립 바이너리의 크기·SHA-256을 `crypto.subtle.digest`로 검증한 뒤 로드합니다.
- **오프라인 캐시 보호**: `dist/sw.js`가 `PART_SIZES`와 `PART_HASHES`를 모두 검사해 잘리거나 같은 크기로 변조된 파일은 캐시에 저장하지 않고 HTTP `502`로 차단합니다.

## 3. 프로젝트 구조

| 경로 | 역할 |
| --- | --- |
| `scripts/prepare-mediapipe-chunks.mjs` | MediaPipe WASM/모델 SHA-256 대조 및 2MB 분할 매니페스트 생성 |
| `vite.config.js` | Vite 빌드 + `dist/sw.js` 자동 생성(크기·SHA-256 검증 내장) |
| `src/engines/tracker.js` | ZNCC 템플릿·회전 대응 추적, 자동 원판 후보 검출, 반자동 외곽 탐색 |
| `src/engines/calibration.js` | 원판 지름/두 지점/머신 레일 보정, 해상도 독립 스케일링, 배경 흔들림 보정 |
| `src/engines/videoEngine.js` | 프레임 추출, 단일 스케일 좌표 변환, 트림·중지 처리, 관절 AI 독립 실행 |
| `src/engines/poseAI.js` | 2MB 분할 WASM/모델 SHA-256 재조립, SIMD/non-SIMD 폴백, 33점 관절각·비대칭 |
| `src/engines/vbt.js` | 레일축(A→B) 투영, 반복 자동 분리, 순변위 평균속도, 속도손실률 |
| `src/engines/barpath.js` | 수직/레일 기준선 대비 수평 편차, 오차율(RMS÷ROM×100), 일관성 |
| `src/engines/stickingPoint.js` | 15~85% ROM 스티킹 포인트 및 연속 그라인딩 시간 |
| `src/engines/biomechanics.js` | 외부 모멘트암·토크(참고 추정), 무릎-고관절 타이밍 시차 |
| `src/engines/personalLearning.js` | IndexedDB(`memberCode::id` 복합키), Active/Archive, 백업 검증·충돌 미리보기 |
| `src/engines/recommender.js` | 데이터 품질·RPE/RIR/컨디션·신뢰도 등급 기반 추천 게이팅 |
| `src/engines/exporter.js` | 무음 분석/바벨고정 영상(WebM/MP4), PNG, 프레임/반복 CSV, 세션/프로젝트 JSON |
| `src/ui/` | `canvasRenderer.js`, `charts.js`, `analysisTab.js`, `historyTab.js`, `aiTab.js` |
| `tests/` | `core.test.js`, `analysis.test.js`, `audit_t01_t32.test.js`(T01–T32), `v3_integrity_ui.test.js` |

## 4. 지원 한계 및 주의 사항

- **거리 보정**: 미보정 시 실제 `m/s`, `cm`, 파워, e1RM 값은 표시하지 않고 `—`로 제한합니다.
- **데모 영상 분리**: 내장 데모 영상은 테스트 전용이며 기록·개인 프로파일·중량 추천에서 자동 제외됩니다.
- **추정값 구분**: 단일 카메라 2D 영상의 관절각·외부 모멘트(`M = m·g·d`)는 참고 추정값이며 임상/코칭 정밀 측정을 대체하지 않습니다.
- **실기기 검증**: 갤럭시 스마트폰(Chrome/삼성 인터넷) 카메라·터치·MP4 코덱·발열·메모리·오프라인 PWA 설치 동작은 실기기에서 별도 확인이 필요합니다.
