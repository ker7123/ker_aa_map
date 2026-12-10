# Android Auto 지도 → 계기판: 기술 노트 (ker7123, 2026-12-09)

나중에 "아무 계기판에나 넣을 수 있는 독립 지도 앱"을 만들 때 쓰려고 정리한 것.
지금은 ker7123의 계기판 디자인 전용으로 먼저 만든다.

## 차량 / 환경
- 2020 BMW G02 X4 M40i, MGU, iDrive 7 MainApp (`/usr/lib/oap-mainapp`), 센터·계기판 모두 1920x720
- 네이버 지도 (Android Auto). AA의 계기판 전용 지도 영상은 Google Maps만 지원 → 센터 화면 캡처가 유일한 방법

## 방식
- 캡처: `winston-grabber -s center -n1` (raw BGRA 1920x720). Android Auto 화면도 캡처 차단(HDCP) 없음
- 출력: cluster-render 레이어. 순정 지도 칸(`map` 1088x480) 또는 계기판 전체(`panel` 1920x720)의 임의 위치(x,y,w,h)
- 축소: `--scale area` (블록 평균) — 44% 축소에서도 글씨가 깨지지 않음. bilinear는 계단 현상
- 한 장 처리 후 다음 캡처 (직렬) → 설정 fps보다 느리면 그냥 느려질 뿐 밀리지 않음

## Android Auto가 앞에 있는지 (검증됨, 원본 64장)
- SOME/IP `AndroidAutoProjectedManager` service 64371 (0xFB73), inst 128, version 1.0
  - `isVideoStreaming` getter 1 / notifier 32769 (group 1): AA 전체 화면 = true, BMW 화면(메뉴 속 AA 위젯 포함) = false
  - `projectedGuidanceActive` getter 2 / notifier 32770 (group 2)
  - `videoFocusRequest` event 32776 (group 8): VIDEO_FOCUS_PROJECTED / NATIVE
- 구현: `ker-aa-map-cluster.js`의 `startAaGate` (`--aa-gate`), 관찰만: `--aa-observe`

## 네이버 지도 AA 화면 치수 (센터 화면 픽셀, 2026-12-08 원본)
- 왼쪽 AA 아이콘 줄: x 0~120 / 지도 영역: **x 127~1272, y 17~703 (1145x686, 비율 1.67)** / 오른쪽 음악 카드: x 1290~1900
- 지도 안 오버레이 (상태에 따라 위치·크기 변함)
  - 현재 속도·제한속도·경고 표지판 칸 + 진행 막대: x 약 1062~1245
  - 길안내 회전 카드: 왼쪽 위 (x 145~583, y 35~245)
  - 도착 예정 카드: 왼쪽 아래 (x 145~583, y 565~685)
  - 나침반: x 620~690, y 40~105
  - 길안내 중 내 차: 지도 오른쪽 아래 쪽 (약 x 930, y 590)
- 고속도로 분기점·차선 안내 큰 카드: 오른쪽에 크게 뜸 (주행 샘플 필요)
- 결론: 부분 크롭은 상태마다 잘림이 생김 → **지도 영역 전체를 원본 비율로 축소**하는 것이 가장 안정적

## ker7123 계기판 디자인 (cluster_handoff v4 이후)
- panel_main(평행사변형) 안 지도 칸: **x 551, y 214, 504x304** (ker-aa-map 0.4.1), 지도 영역 전체를 44%로 (`--rect 551,214,504,304 --crop 127,17,1145,686 --scale area`)
- cluster-render 0.9.x는 영상 폭이 4의 배수가 아니면 레이어를 거부함 (506 → `video width must be a multiple of 4`, 2026-12-09 지도가 안 뜬 원인). 디자인 창은 506 그대로, 지도는 1px씩 안쪽이고 창 테두리(1.6px)가 덮음

## 독립 앱으로 만들 때 할 일
- 표시 영역을 설정값으로: 기본 = 순정 지도 칸(map 1088x480, 계기판 설정 "지도 보기"), 테마가 자기 칸을 알려 주기, 직접 지정
- 영역 안 조절: 확대/축소(기본 = 전체가 맞는 상태), 상하좌우 이동, 맞춤 방식(전체 보기 / 꽉 채우기), 초기화, 저장
- iDrive 조절 앱: 기존 ker_aa_map_toggle(GPL-3.0) 확장
- 고유 이름 / 새 저장소 (CarPlay 원본 `carplay-map`과 충돌 방지), 원작자 표기 (Brusk-eng/carplay-map-cluster, MPL-2.0)
- 공개 버전은 AA 화면일 때만 표시 (도로교통법: 운전 중 지리안내 외 영상 표시 금지)
- HUD: cluster-render `hud` 800x480 가능. 검은색=투명, 작은 글씨 안 읽힘 → 회전 카드나 표지판만 잘라 보내는 게 적합

## 진단 도구
- `--snap-usb SEC --snap-max N`: 화면이 바뀌었을 때만 센터 화면 원본을 USB `aa-snaps/`에 저장 (파일명에 shown/hidden, aa1/aa0)
- 차는 USB를 읽기 전용(`/media/<label>`, `/dev/sd*`)으로 연결 → 쓸 때만 `mount -o remount,rw`, 끝나면 ro
- 지도 앱 로그: `/var/opt/ker-aa-map/mirror.log` (이 차는 journal에 안 남음)
- `ker-someip-export`(Store 도구): 설치하면 지도 앱 상태·AA 신호 기록·USB 스냅샷 수를 빨간 글씨로 보여 주고 진단 파일을 USB로 복사

## 전방 카메라 (계획: 지도/카메라 선택)
- 같은 칸·같은 출력 구조, 소스만 선택 (조절 앱에 "지도 / 카메라")
- 이 차는 Turn View 경로(ICAM2Proxy 63370, DR_ACTIVE 스트림 + AVB)에 카메라 ECU가 응답하지 않음 (turnview.log: camera 'waiting'에서 멈춤)
- 조사 후보 (카탈로그): CameraProvider 64517 inst 1 (clientAttach: clientType, name, framerate / storePicture / cameraStatus), DasVideo 63368 inst 128 (startVideo(watchdog) / stopVideo / dasVideoState), VideoBuffer 63372, CameraPlayer 63373, ParkCameraPlayer 63375
- 1단계: 읽기만 하는 점검 (서비스 응답 여부·상태값) → 2단계: 주차 상태에서 영상 요청 시험 (반드시 detach/stop) → 3단계: 계기판 표시
- 대안: 저속에서 센터 화면의 BMW 주차 카메라 화면을 캡처 (지도와 같은 기술, 주차·저속 전용)

## PDC overlay and gear-based camera (idea, 2026-12)

- Goal: draw our own PDC distance overlay (sectors, green/yellow/red) on the front camera image in the cluster.
- Candidate signals, notifier-only (no getter), so they need `p.subscribe({name, onReceive})`:
  - ParkDistanceInformation 13618 inst "1": FrontDistanceNotificationPDC2 (ev 32771), RearDistanceNotificationPDC2 (ev 32772), eventgroup 2.
  - ParkDistanceInformationProvision 12320 inst "1"/"2": distanceNotificationPDCFront 32769, ...Rear 32770, statusFunctionPDC2 32771, eventgroup 1.
  - PDCFunctions 12302: statusFunctionActivePDC, drivingTube, flank protection L/R, audibleMessagePDC.
- Gear: VehicleInformation 5430 StatusReverseGear (32775) / statusGearboxDrive (32776). Speed: SpeedAcceleration 30003 vehicleSpeed (getter 2).
- Use: low-speed auto camera. Cluster shows front camera + PDC when slow in D, without the stock "Auto" button (stock defaults to rear). R stays on the stock center-screen rear camera.
- Check: someip-export 1.1.0 listens to these for ~20 s and reports message counts and changes. Run it parked next to a wall, PDC on.

## Center-screen control app: menu (agreed 2026-12-09, build after the car tests)

- Cluster display (main)
  - Display on/off
  - Source: Map / Front camera
  - Auto switch: front camera in D below ~20 km/h; back to map when speed rises; switch to camera on a PDC warning
  - Map position > ; Camera settings >
- Map position: zoom + / -, pan up/down/left/right, fit (whole / fill), reset
- Camera settings: PDC overlay on/off, quality-first / smoothness-first
- The map items are certain. Camera, PDC and auto-switch depend on the probe results.
- Base: extend the GPL ker_aa_map_toggle (RHMI lists, toggles, buttons; driven by the controller).

## Telltales

- cluster-render's panel layer sits above the gauges and BELOW the stock telltales (verified on the car, cluster-render.conf).
- The KOMBI draws warning and indicator lights itself, always on top. A theme does not draw them and cannot hide them; the design only has to leave room at their positions.
- Positions: photograph the cluster during the bulb check at ignition-on, when all lights flash.
- Optional: Check Control messages are readable (KombiIF 46363 standardCCMessage/extendedCCMessage; CheckControlMaster 46412 basicList).

## Later plans (2026-12-09)

- Control app: build on DSOGH/apps kit (MIT, fork of robertnisipeanu/idrive7-apps). It has a demo mode (built-in demo drive when there is no vehicle data) and preview.js (PC render with a stubbed head unit), so the app can be tested on a PC first. Replaces the plan to extend GPL ker_aa_map_toggle.
- HUD signs:
  1. The user turns off the stock HUD speed-limit info (it sometimes shows limits of roads not on the route).
  2. Collect driving samples (USB snaps).
  3. Cut only the sign from the AA capture: search the right column (x ~1062-1245), find the red ring or triangle by colour, check the shape, fill the inside into a mask, make everything else black (transparent on the HUD), feather 1 px, show after 2-3 frames, hold 1 s.
  - Option: template-match Naver's fixed icons and digits, then redraw clean signs at HUD resolution.
  - Others' samples: a separate tool that saves only the sign column (no map, no location), from a small separate public repo.
- Auto Hold and other green indicators: cluster-preview shows whether they are drawn above the theme. Candidate signal: VehicleStabilizationManagement 30004 displayEPBOperation.
- Turn snapshots off (--snap-usb) once the layout is final: the PNG encode every 10 s can stall frames.
