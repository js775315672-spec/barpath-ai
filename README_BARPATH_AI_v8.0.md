# BARPATH AI v8.0.0 (`v8.0 · MAX CORE`)

`BARPATH_Tracking_Engine_MAX`(`BARPATH_Tracking_Core.zip` + `BARPATH_Studio.html`)를 실측·라이선스 검수한 뒤, **실증 우위가 입증되고 라이선스가 깨끗한 순수 JS 엔진만 선별 통합**한 릴리스입니다.

## 주요 변경 사항
1. **신규 기본 바벨 추적 엔진 `FocusBarbellTracker` (`src/engines/focusTracker.js`)**
   - `core/bar.js`(`BPBar.Tracker`) 기반 ES 모듈 이식 + 기존 v7.2.1 방어 로직 통합.
   - 원형 가시영역(circular visible-support) 패치 + 적응형 반경 `r = clamp(round(R * 0.14), 6, 15)`.
   - 대비·밝기 패널티 ZNCC 점수 + 7px 외곽 차순위 피크 마진(`margin`) 모호성 차단.
   - 8개 위성 패치 + `2r` 광역 문맥 + `multi` 모드 회전·크기 변형 템플릿.
   - 양방향 2프레임 재획득 확정(`|frameIdx - pending.frameIdx| <= 2`) + 7상태 FSM (`DETECTED`, `TRACKED`, `REACQUIRED`, `OCCLUDED`, `LOST`, `MANUALLY_CORRECTED`).
   - v7.2.1 `horizontalCorridorRatio` 랙 원판 순간이동 차단 + ROI 스트라이드 안전 + **경계 부분 중첩(partial-overlap) ZNCC 보완**(내부 앵커→우측 끝 `3.32px` 이동 시 `rmse_px: 8.73px → 0.88px`, `45.0°` 정확 복구).
   - 도구 패널에서 `Focus MAX (권장)` / `Multi 회전·크기` / `Legacy ZNCC v7` 선택 가능 (`cacheKey` 분리).
2. **VBT 신호 필터 고도화 (`src/engines/signal.js`, `src/engines/vbt.js`)**
   - 실제 PTS 기반 신뢰도 가중 국소 2차 회귀(`localQuadraticKinematics`, ±85ms 윈도우, 손실 구간 절대 미연결).
   - `motion_bench.js` 직접 대조 결과:
     - 30fps 노이즈 VFR: 속도 MAE `0.04472 → 0.01138 m/s` (-74.6%), 가속도 MAE `1.225 → 0.585 m/s²` (-52.2%), 피크속도 MAE `0.08753 → 0.00305 m/s` (-96.5%).
     - 60fps 노이즈 VFR: 속도 MAE `0.04500 → 0.00730 m/s` (-83.8%), 가속도 MAE `2.334 → 0.338 m/s²` (-85.5%), 피크속도 MAE `0.15904 → 0.01095 m/s` (-93.1%).
3. **중량 추천 신뢰도 게이트 강화 (`src/engines/recommender.js`)**
   - 반복별 신뢰도 컷오프 `0.62 → 0.72` + 프레임 스팬 교차 검증.
   - 추적 프레임 평균 신뢰도 `< 0.78` 또는 저신뢰(`< 0.65`) 비율 `> 20%` 시 중량 추천 강제 차단 (`insufficient / null`).
   - `motion_bench.js` 반례(`confidence = 0.65, missing = 0`): 기존 `increase / 105kg` → **`insufficient / null`** 수정 완료.
4. **카메라·평면 보정 보조 함수 (`src/engines/calibration.js`)**
   - Brown-Conrady `undistortPoint`, 4점 평면 호모그래피 `computePlanarHomography` / `rectifyPlanarPoint`, 직교 현 기반 타원 검증 `validateEllipseChords` 추가.
5. **WebCodecs Tier 1 탐색 범위 확대 (`src/engines/videoEngine.js`)**
   - `refIdx` 임계값 `240 → 420` (14~17초 구간 탭 시에도 WebCodecs 고속 디코딩 유지).

## 제외된 항목 및 이유
- **RTMPose-M Body7 / YOLOX-tiny HumanArt / MoveNet TFJS 가중치**: 재배포 라이선스 미확인 및 약 90MB 용량 → 기본 내장 모델은 Apache-2.0 MediaPipe Pose Landmarker Lite(≤2MB 분할) 유지.
- **`vendor/mediabunny.js` (767KB, MPL-2.0)**: 기존 MIT `mp4Demuxer.js` + `mp4-muxer` + `webm-muxer` 유지.
- **`core/detect.js` (`BPHub`) 자동 원판 검출기**: 단일 해크스쿼트 영상 과적합(보관 랙 원판 오검출 가능) → 수동 지정 중심 원칙 유지.

## 검증 결과 요약
- **빌드**: `dist/assets/index-BJ_3DSFO.js` (`695.63 kB`, gzip `212.38 kB`), `dist/` 내 `3MB` 초과 파일 `0`개.
- **Vitest**: **14/14 파일 (134/134 테스트) 통과**.
- **`motion_bench.js`**: `quad85`와 소수점 일치 및 `confidence=0.65` 추천 차단 확인.
- **Playwright E2E**: **9/9 스위트 통과** (`0` 콘솔/페이지/외부 네트워크 오류).
  - `verify_e2e_v6_lift.py`: `HACK_INTERIOR_EDGE_WC` `rmse_px: 0.88`, `auto_rail_deg: 45.0°`, `100.0%`, `5회`.
  - `verify_e2e_p0_speed.py`: `FAST_30S_WEBCODECS_ROI: 9.22s (100%, 0.88px, 45.0°, 5회, roiHits 359/360)`, `STANDARD_30S_COLD: 81.23s (100%, 5회, roiHits 599/600)`, `PRECISION_6S_WARM: 55.52s (100%, 1회)`, `CACHE_HIT: 75.9ms`.
  - `verify_e2e_v7_2_coord_integrity.py`, `verify_e2e_v7_1_pose_ab.py`, `verify_e2e_v7_redesign.py`, `verify_e2e_v4.py`, `verify_e2e_export.py`, `verify_e2e_p0_video.py`, `verify_e2e_v5_extras.py`: 전원 통과.

## 미검증 항목 (정직한 범위 고지)
- 갤럭시 실기기 / Windows Chrome 실기기 속도·발열·메모리 벤치마크는 본 원격 리눅스 환경에서 미측정.
- Vicon / LPT(선형 위치 변환기) 등 임상·물리 기준 센서 대비 절대 속도·ROM·관절각 오차는 미측정.
- 배포본에 포함된 기본 관절 AI는 여전히 MediaPipe Lite이며, 실제 헬스장 가림/사선/다인물 환경에서 100% 정확도를 보장하지 않음.
