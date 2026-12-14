# 변경 내역

최신 버전이 위에 있습니다.

## 0.4.0 service / Center 0.1.8 (2026-12-14) — 실차 미검증

오버레이(속도·표지판·고속도로 안내) 추출 준비 1단계: **샘플 수집 모드** 추가. 기본은 꺼짐이라 켜지 않으면 동작은 0.3.3과 같음.
- Center 앱 왼쪽 아래 **샘플 수집** 버튼. 켜면 지도 미러링 중 이미 찍은 화면에서 표지판과 고속도로 안내 카드 부분만 잘라, 바뀔 때만 USB `ker-aa-overlay/<앱>/`에 저장. 지도·주소는 저장하지 않음. 최대 600장.
- Center 앱 **지도 앱** 버튼: 네이버 지도 / 카카오내비 / 티맵. 네이버는 표지판 열을 통째로, 카카오내비·티맵은 위치를 아직 몰라 지도 영역 전체에서 표지판 모양을 찾아 그 주변만 자름.
- 지도 앱별 프로필(`providers.js`).
- 설정 파일 `/var/opt/ker-aa-map/overlay.json` (없으면 모두 꺼짐).
- 미러링 끄기 버튼은 왼쪽 절반으로 줄어듦.
- 자세한 설계: [docs/OVERLAY-PLAN.md](docs/OVERLAY-PLAN.md)

## 0.3.3 service / Center 0.1.7 (2026-12-13)

미리보기는 이제 마지막 캡처 대신 함께 들어 있는 테스트 이미지(`preview-test.png`, 센터 화면 크기 1920×720)를 보여 줌. AA 지도를 먼저 띄우지 않아도 바로 미리보기 가능.
- 이미지 내용: AA 지도 영역(주황 테두리·노란 모서리), 200px마다 좌표가 적힌 격자, 가운데 십자, 내 차 화살표, 오른쪽 네이버 표지판 자리(빨간 칸, 60/80/100 표지판). 지도와 같은 크롭·확대·이동이 적용되므로 무엇이 잘리는지 그대로 보임.
- 테스트 이미지가 없을 때만 마지막 캡처를 사용. 이미지는 `tools/make_preview_test.py`로 다시 만들 수 있음.

## 0.3.2 service / Center 0.1.6 (2026-12-13)

미리보기가 계기판에 안 뜨던 문제 수정 (실차 미검증).
- 0.3.0~0.3.1은 미리보기 그림을 한 번만 보내고, 렌더러가 거절하거나 레이어를 다시 만들면 다시 보내지 않았음 → 계기판이 빈 채로 남을 수 있었음. 이제 받아들여질 때까지 다시 보내고, 미리보기 중에는 1초마다 다시 보냄 (비디오 레이어에 한 장만 보내면 유지되지 않을 수 있어서).
- 시동 후 AA 지도가 한 번도 안 떴으면 보여 줄 지도 사진이 없음: 예전에는 이때 센터 화면(센터 앱 자신)을 찍었음. 이제 찍지 않고 센터 앱에 "미리보기: 지도 사진 없음"으로 표시.
- 로그(mirror.log): `preview on … map picture yes/NO`, `preview shown …`, `preview not sent: <이유>`, `preview ignored: Android Auto counted as in front`.

## Center 0.1.5 (2026-12-12)

- 위치 적용 수정: 예전에는 순정 칸(`map`) 상태에서 X/Y/W/H를 바꾸면 좌표가 BMW 지도 칸 안쪽 기준으로 전송되어, 앱에 보이는 위치와 계기판 위치가 달랐음. 이제 위치·크기 조절은 항상 계기판 전체(`panel`) 좌표로 보냄.
- 프리셋에 **KER 계기판 지도 칸**(`panel` 551,214 504×304) 추가.
- 순정 칸일 때 미니 화면에 "BMW 순정 지도 칸"으로 표시 (가짜 좌표 0,0 대신).
- **KER AA Map Toggle** 앱 삭제: Center와 같은 제어 코드(`control.js`)를 쓰는 중복 앱이었음. `control.js`는 `apps/ker_aa_map_center/`로 이동.
- 예전에 순정 칸 상태로 좌표를 저장했다면 프리셋 또는 위치 조절 후 **설정 저장**을 한 번 다시 눌러야 함.
- 실차 미검증.

## Center 0.1.4 (2026-12-12)
App icon (`apps/ker_aa_map_center/icon.png`, 140×140, tile 130×130 with a 5 px clear margin like the other ID7 app icons).

## 0.3.1 service / Center 0.1.3 (2026-12-12)

공개 배포용으로 기본값을 다시 ID7 순정 지도 칸(`map`, 1088×480)으로 되돌림. 프리셋도 0.2.x 목록(순정 / 와이드 / 컴팩트) 그대로. 커스텀 계기판 칸은 센터 앱에서 위치·크기를 맞추고 저장하면 `user-region.json`으로 유지됨. 처리 방식은 0.3.0과 같음 (carplay-map 0.4.1 순차 루프).

## 0.3.0 service / Center 0.1.2 (2026-12-12)

미러링 처리 순서를 차에서 깜빡임 없이 확인된 carplay-map 0.4.1 방식으로 되돌림: 캡처 → 처리 → 전송을 한 장씩 순서대로.
- 제거: 캡처 사이 이전 프레임 재전송, 캡처가 1.5초 넘으면 숨김, 5초마다 센터 화면 전체 PNG 저장(프레임 정지 원인).
- 미리보기: 마지막 캡처를 메모리에서 바로 사용 (파일 저장 없음). AA가 앞에 없을 때만, 60초 뒤 자동 종료.
- 레이어는 한 번만 만들고 위치·크기는 `cr.set`으로 이동. 저장한 크기가 전송 버퍼와 다를 때만 기존 레이어를 `drop` 후 다시 만듦. 전송 버퍼 = 출력 크기 (최대 1088×480).
- 기본값: KER 계기판 지도 칸 (`panel` 551,214, 504×304) — ker-cluster와 함께 차에서 확인된 위치. 센터 앱 프리셋 첫 번째도 이 칸.
- 차에 예전에 저장한 `user-region.json`이 있으면 그것이 우선: 센터 앱에서 "초기화"를 누르면 새 기본값으로 돌아감.
- 실차 미검증.

## 0.2.3 service

Dedicated capture filenames (`ker_aa_map_cap.rgb/png`) to avoid racing old carplay-map; stable 504×304 transfer buffer, geometry-only updates, `drop(ref)` for target change and refused-layer recovery. Bounded short frame re-push to avoid renderer lingering, preview frames refreshed until preview timeout. Real G02 renderer compatibility and stability remain unverified. Do not run legacy carplay-map and KER AA Map at the same time: they can still contend for the renderer even with separate filenames. Center app 0.1.1 unchanged.

## 0.2.2 / Center 0.1.1

Transient capture failure retains the displayed frame for up to 1.5 s while AA is foreground. Factory preset selects the native map slot; custom presets use panel coordinates, not calibrated KER Cluster geometry. Save waits for service acknowledgement and persists target. Legacy Toggle package unchanged. Real G02 rendering and capture stability still need verification.
