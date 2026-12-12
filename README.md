# ker_aa_map

BMW MGU (iDrive 7 / ID7) 환경에서 센터 디스플레이의 **Android Auto 지도(네이버 지도 등) 화면을 캡처해 디지털 계기판(Instrument Cluster)에 실시간 미러링**하는 도구 및 iDrive 제어 앱입니다.

> **참고:** 본 프로젝트는 [Brusk-eng/carplay-map-cluster](https://github.com/Brusk-eng/carplay-map-cluster) 및 관련 OAP(Online Apps) 구조를 기반으로 Android Auto 환경과 실시간 계기판 영역 조절 기능에 맞게 확장되었습니다.

## 주요 기능

* **실시간 계기판 지도 미러링 (`native/ker-aa-map`):**
  * Wayland 화면 캡처(`winston-grabber`) 및 YUV 4:2:0 비디오 인코딩을 거쳐 `cluster-render` 소켓으로 전송합니다.
  * Android Auto 스트리밍 상태(`AndroidAutoProjectedManager`) 및 대시보드 레이아웃 감지 기능을 통해 지도가 표시될 때만 계기판에 렌더링합니다.
* **유연한 출력 영역 및 크롭 설정 (`region-loader.js`):**
  * 기본 순정 지도 칸(`1088×480`)뿐만 아니라 커스텀 계기판 테마를 위한 임의 출력 영역(`X, Y, W, H`)을 지원합니다.
  * 가로 폭(4의 배수) 및 세로 높이(짝수) 자동 정렬과 `zoom` / `panX` / `panY` 미세 보정을 지원합니다.
* **센터 디스플레이 실시간 설정 앱 (`apps/ker_aa_map_center`, KER AA Map Center):**
  * iDrive 컨트롤러 또는 터치스크린으로 계기판을 보면서 미러링 ON/OFF, 출력 위치(`X, Y`), 크기(`W, H`), 지도 확대/축소(`Zoom`) 및 이동(`Pan X/Y`), 프리셋 전환을 실시간으로 조절할 수 있습니다.
  * 설정 저장 시 `/var/opt/ker-aa-map/user-region.json`에 영구 기록됩니다.

## 저장소 구조

```
ker_aa_map/
├── mgu-repo.json                  # MGU Store 저장소 카탈로그 (schema 1)
├── NOTICE.md                      # 컴포넌트별 라이선스 및 출처 고지
├── LICENSE                        # 오픈소스 라이선스 전문
├── README.md                      # 프로젝트 안내 문서
├── native/
│   └── ker-aa-map/                # 계기판 렌더링 백그라운드 서비스 (tool, v0.3.1)
│       ├── component.json
│       ├── ker-aa-map-cluster.js  # 캡처·인코딩·IPC 소켓 서버
│       ├── region-loader.js       # 계층형 영역/보정 설정 로더
│       ├── check-conflict.js      # 타 계기판 지도 앱 충돌 검사
│       └── ker-aa-map.service     # systemd 유닛 파일
├── apps/
│   └── ker_aa_map_center/         # iDrive 센터 디스플레이 설정 앱 (app, v0.1.5)
│       ├── app.json
│       ├── main.js                # 화면 (터치 캔버스)
│       └── control.js             # /dev/shm/ker-aa-map/ctl.sock 제어 클라이언트
└── tools/
    ├── build_center.py            # Store가 차에서 센터 앱을 빌드할 때 사용
    └── mgu-center-kit.tar.gz
```

## 요구 사항

* **차량 헤드유닛:** BMW MGU (`ID7`)
* **선행 패키지 (MGU Store):**
  * `mgu-deploy` (`>= 0.6.3`)
  * `cluster-render` (`>= 0.2.0`)
* **주의:** 계기판 지도 슬롯을 함께 점유하는 다른 미러링 도구(`waze-on-cluster` 등)가 설치되어 있는 경우 충돌 방지를 위해 실행이 차단됩니다.

## 설치 방법 (MGU Store)

1. 헤드유닛의 **MGU Store** 앱을 실행합니다.
2. 저장소 목록에 본 GitHub 저장소(`https://github.com/ker7123/ker_aa_map`)를 등록하고 새로고침합니다.
3. **KER AA Map**(`native/ker-aa-map`, 서비스)과 **KER AA Map Center**(`apps/ker_aa_map_center`, 센터 앱)를 설치합니다.
   * 예전 **KER AA Map Toggle**이 깔려 있으면 Store에서 지웁니다 (0.1.5부터 Center 하나로 통합, 카탈로그에서 빠짐).

### KER AA Map Center

**Apps → KER AA Map Center**에서 계기판 출력 영역과 미러링 상태를 확인합니다. **위치 · 크기**에서 X/Y/W/H를 조절하고, **확대 · 프리셋**에서 배율, 화면 이동, 프리셋과 초기화를 선택합니다. 현재 값은 **설정 저장**으로 저장합니다.

센터 앱은 터치 입력을 지원하는 MGU 렌더러, `mgu-deploy` 0.7.0 이상과 `app-privacy` 1.0.0 이상이 필요합니다. MGU Store는 헤드유닛의 BMW SDK를 전달하고 `tools/build_center.py`로 한국어 ID7 패키지를 빌드합니다.

## 영역 설정 우선순위 (`region-loader.js`)

본체 서비스는 시작 시 아래 우선순위에 따라 출력 영역(`target`, `rect`)과 지도 보정값(`adjust`)을 불러옵니다.

1. **CLI 실행 인자** (`--target`, `--rect`, `--crop` 등)
2. **사용자 저장 설정:** `/var/opt/ker-aa-map/user-region.json` *(센터 디스플레이 앱에서 `[설정 저장]` 시 생성)*
3. **테마 / 외부 설정 파일:**
   * `/dev/shm/ker-aa-map/region.json`
   * `/var/opt/ker-aa-map/region.json`
   * 패키지 경로 `region.json`
4. **내장 기본값:** 순정 지도 칸 (`target: "map"`, `1088×480`) + 네이버 지도 크롭 (`127, 17, 1145, 686`)

### `region.json` / `user-region.json` 예시

커스텀 계기판 테마를 사용하는 경우, 센터 디스플레이 앱에서 위치를 맞춘 뒤 저장하거나 아래와 같이 직접 설정할 수 있습니다.

```json
{
  "target": "panel",
  "rect": {
    "x": 480,
    "y": 150,
    "w": 960,
    "h": 420
  },
  "crop": {
    "x": 127,
    "y": 17,
    "w": 1145,
    "h": 686
  },
  "cropNav": {
    "x": 127,
    "y": 17,
    "w": 1145,
    "h": 686
  },
  "fit": "fill",
  "scale": "area",
  "adjust": {
    "zoom": 1.0,
    "panX": 0,
    "panY": 0
  }
}
```

## 센터 디스플레이 설정 앱 사용법

**Apps → KER AA Map Center**를 열고 계기판을 보면서 맞춥니다.

* 좌표는 모두 계기판 전체(`panel`, 1920×720) 기준입니다. **BMW 순정 지도 칸**만 BMW의 지도 자리(`map`)를 그대로 씁니다.
* **위치 · 크기**: `X / Y / W / H` 조절. 순정 칸 상태에서 누르면 계기판 좌표 영역으로 바뀌어 조절이 시작됩니다.
* **확대 · 프리셋**: 배율·이동, **프리셋**(BMW 순정 지도 칸 → KER 계기판 지도 칸 `551,214 504×304` → 와이드 `960×420` → 컴팩트 `640×320`), **기본값 초기화**(3초 안에 두 번).
* **설정 저장**: `/var/opt/ker-aa-map/user-region.json`에 저장, 재시동 후에도 유지.
* 단위: 미세 `X/Y/H ±2px`, `W ±4px`, `Zoom ±0.05x` / 크게 `±20px`, `Zoom ±0.20x`.

## 라이선스

본 저장소는 컴포넌트별로 다른 오픈소스 라이선스가 적용됩니다. 자세한 내용은 [NOTICE.md](NOTICE.md) 및 [LICENSE](LICENSE)를 참고하세요.

* `native/ker-aa-map`: **MPL-2.0** (Mozilla Public License 2.0)
* `apps/ker_aa_map_center`: **GPL-3.0-or-later** (GNU General Public License v3.0 or later)

## 0.2.2 / Center 0.1.1

Transient capture failure retains the displayed frame for up to 1.5 s while AA is foreground. Factory preset selects the native map slot; custom presets use panel coordinates, not calibrated KER Cluster geometry. Save waits for service acknowledgement and persists target. Legacy Toggle package unchanged. Real G02 rendering and capture stability still need verification.

## 0.2.3 service

Dedicated capture filenames (`ker_aa_map_cap.rgb/png`) to avoid racing old carplay-map; stable 504×304 transfer buffer, geometry-only updates, `drop(ref)` for target change and refused-layer recovery. Bounded short frame re-push to avoid renderer lingering, preview frames refreshed until preview timeout. Real G02 renderer compatibility and stability remain unverified. Do not run legacy carplay-map and KER AA Map at the same time: they can still contend for the renderer even with separate filenames. Center app 0.1.1 unchanged.

## 0.3.0 service / Center 0.1.2 (2026-12-12)

미러링 처리 순서를 차에서 깜빡임 없이 확인된 carplay-map 0.4.1 방식으로 되돌림: 캡처 → 처리 → 전송을 한 장씩 순서대로.
- 제거: 캡처 사이 이전 프레임 재전송, 캡처가 1.5초 넘으면 숨김, 5초마다 센터 화면 전체 PNG 저장(프레임 정지 원인).
- 미리보기: 마지막 캡처를 메모리에서 바로 사용 (파일 저장 없음). AA가 앞에 없을 때만, 60초 뒤 자동 종료.
- 레이어는 한 번만 만들고 위치·크기는 `cr.set`으로 이동. 저장한 크기가 전송 버퍼와 다를 때만 기존 레이어를 `drop` 후 다시 만듦. 전송 버퍼 = 출력 크기 (최대 1088×480).
- 기본값: KER 계기판 지도 칸 (`panel` 551,214, 504×304) — ker-cluster와 함께 차에서 확인된 위치. 센터 앱 프리셋 첫 번째도 이 칸.
- 차에 예전에 저장한 `user-region.json`이 있으면 그것이 우선: 센터 앱에서 "초기화"를 누르면 새 기본값으로 돌아감.
- 실차 미검증.

## 0.3.1 service / Center 0.1.3 (2026-12-12)

공개 배포용으로 기본값을 다시 ID7 순정 지도 칸(`map`, 1088×480)으로 되돌림. 프리셋도 0.2.x 목록(순정 / 와이드 / 컴팩트) 그대로. 커스텀 계기판 칸은 센터 앱에서 위치·크기를 맞추고 저장하면 `user-region.json`으로 유지됨. 처리 방식은 0.3.0과 같음 (carplay-map 0.4.1 순차 루프).

## Center 0.1.4 (2026-12-12)
App icon (`apps/ker_aa_map_center/icon.png`, 140×140, tile 130×130 with a 5 px clear margin like the other ID7 app icons).

## Center 0.1.5 (2026-12-12)

- 위치 적용 수정: 예전에는 순정 칸(`map`) 상태에서 X/Y/W/H를 바꾸면 좌표가 BMW 지도 칸 안쪽 기준으로 전송되어, 앱에 보이는 위치와 계기판 위치가 달랐음. 이제 위치·크기 조절은 항상 계기판 전체(`panel`) 좌표로 보냄.
- 프리셋에 **KER 계기판 지도 칸**(`panel` 551,214 504×304) 추가.
- 순정 칸일 때 미니 화면에 "BMW 순정 지도 칸"으로 표시 (가짜 좌표 0,0 대신).
- **KER AA Map Toggle** 앱 삭제: Center와 같은 제어 코드(`control.js`)를 쓰는 중복 앱이었음. `control.js`는 `apps/ker_aa_map_center/`로 이동.
- 예전에 순정 칸 상태로 좌표를 저장했다면 프리셋 또는 위치 조절 후 **설정 저장**을 한 번 다시 눌러야 함.
- 실차 미검증.

## 0.3.2 service / Center 0.1.6 (2026-12-13)

미리보기가 계기판에 안 뜨던 문제 수정 (실차 미검증).
- 0.3.0~0.3.1은 미리보기 그림을 한 번만 보내고, 렌더러가 거절하거나 레이어를 다시 만들면 다시 보내지 않았음 → 계기판이 빈 채로 남을 수 있었음. 이제 받아들여질 때까지 다시 보내고, 미리보기 중에는 1초마다 다시 보냄 (비디오 레이어에 한 장만 보내면 유지되지 않을 수 있어서).
- 시동 후 AA 지도가 한 번도 안 떴으면 보여 줄 지도 사진이 없음: 예전에는 이때 센터 화면(센터 앱 자신)을 찍었음. 이제 찍지 않고 센터 앱에 "미리보기: 지도 사진 없음"으로 표시.
- 로그(mirror.log): `preview on … map picture yes/NO`, `preview shown …`, `preview not sent: <이유>`, `preview ignored: Android Auto counted as in front`.

## 0.3.3 service / Center 0.1.7 (2026-12-13)

미리보기는 이제 마지막 캡처 대신 함께 들어 있는 테스트 이미지(`preview-test.png`, 센터 화면 크기 1920×720)를 보여 줌. AA 지도를 먼저 띄우지 않아도 바로 미리보기 가능.
- 이미지 내용: AA 지도 영역(주황 테두리·노란 모서리), 200px마다 좌표가 적힌 격자, 가운데 십자, 내 차 화살표, 오른쪽 네이버 표지판 자리(빨간 칸, 60/80/100 표지판). 지도와 같은 크롭·확대·이동이 적용되므로 무엇이 잘리는지 그대로 보임.
- 테스트 이미지가 없을 때만 마지막 캡처를 사용. 이미지는 `tools/make_preview_test.py`로 다시 만들 수 있음.
