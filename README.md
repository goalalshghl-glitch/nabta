# NABTA (نبتة) 0.6.0 — PWA + firmware

## What is new in 0.6.0 (accounts)
- Sign-in with e-mail and password (Firebase Authentication, no SMS). The same account on any phone or computer shows the same plants, calibrations, device links and readings.
- Data stays in IndexedDB on each device, so the app works offline; changes are pushed when the connection returns (`src/cloud/`).
- Storage: Firestore project `nabta-8bbbe` (Spark, free), location me-central2 (Dammam). Each person can only read and write `users/{their uid}/...` (`firestore.rules`).
- Readings are stored in chunks of 500 per device and boot, merged (never overwritten) when two phones sync the same device; device sync cursors are merged too, so a second phone does not re-read what the first one confirmed.
- Demo data is never uploaded. Using the app without an account stays possible (data on that device only); signing in later uploads it.
- Signing out removes the account's data from that device; it stays in the account.


0.5.0 = the new user interface, built on the approved 0.4.1 base.
Protocol 1.1, firmware (FW 0.4.1) and wiring are unchanged.
Not an approval of the firmware on real hardware.

## What is new in 0.5.0 (UI)
- Arabic RTL interface, IBM Plex Sans Arabic bundled locally (no web fonts).
- Plants: one profile per plant (name, type, place, notes, watering threshold), several plants, delete with a second-click confirm.
- Dashboard: each plant's moisture, state (needs water / ok / stale / uncalibrated / no device), last reading age.
- Plant page: soil-column gauge with the threshold line, battery, sensor mV, device; chart of moisture / sensor mV / battery over 24 h, 7 d, 30 d or all, with likely waterings marked; reading table and CSV export.
- Calibration page: three numbered steps, values picked from recent readings or the connected device's latest reading, live preview.
- Device page: Bluetooth connect, device info and flags, link to a plant, sync with progress, CSV import (Wi-Fi fallback), linked devices with last sync and gaps.
- Mobile (bottom bar) and desktop (side bar) layouts; offline indicator; installable app icons; storage-persistence request.
- Demo data is labelled, only for plants without a real device, and kept out of real charts.

## What is in the package
- **PWA** (`src/`, Arabic RTL, local-only IndexedDB, offline service worker):
  plants, calibration (V_dry/V_wet in ADC-pin mV, ≥ 300 mV apart), reading
  history, CSV export, Bluetooth sync (protocol 1.1), Wi-Fi fallback by
  importing the device's `nabta.csv`, labelled demo readings.
- **Sync safety**: page integrity (frame numbers, count, CRC-32, 3 retries),
  readings + cursor saved in one transaction before the ACK, duplicates
  harmless, gaps recorded, re-flashed device refused, and a different reading
  under an existing identity is refused without writing anything.
- **Firmware** (`firmware/`, Seeed XIAO ESP32C3, Arduino + NimBLE-Arduino 2.x):
  core logic in `nabta_core.*`; board layer in `main.cpp` (ADC, AO3401A switch,
  LittleFS chunk log, BLE GATT, Wi-Fi page, button, deep sleep, bench test mode).
- **Docs**: `docs/NABTA-PROTOCOL-1.1.md`, `docs/CHANGES-0.4.0.md`,
  `docs/REVIEW-NOTES-0.4.0.md`, `docs/TEST-RESULTS-0.4.1.md`.

## Run
Node.js 20+:
```
npm install
npm test                         # 67 tests (11 files)
node tests/e2e/smoke.mjs         # browser smoke test (needs Playwright + `npx vite preview`)
sh firmware/test_host/run.sh     # firmware core host tests, 43 033 checks
npm run build                    # tsc strict + Vite build into dist/
npm run dev                      # local preview
```

## Test status (details: docs/TEST-RESULTS-0.4.1.md, logs/)
| Where | Status |
|---|---|
| Computer | 67/67 PWA tests (account sync tested against an in-memory stand-in for Firestore); browser smoke test of the main flows on 390 px and 1280 px, no errors; 43 033/43 033 core checks, tsc clean, build OK |
| Wokwi simulator | compiles (ESP32-C3 DevKitM-1 and Wokwi's XIAO ESP32-C3 part); setup() runs. LittleFS, BLE, Wi-Fi and deep-sleep wake were not exercised |
| Real board / phone | nothing run yet |

### Wokwi build vs PlatformIO build
- **Wokwi** compiles the code as an Arduino sketch in the cloud, with Wokwi's
  own ESP32 Arduino core version, partition table and board definition. It
  proves the code compiles and that `setup()` starts. Files to repeat it:
  `firmware/wokwi/`.
- **PlatformIO** (`cd firmware && pio run`) builds for `seeed_xiao_esp32c3`
  with the versions in `platformio.ini` and produces the binary that will be
  flashed. **Not run yet; mandatory before flashing.**

## Rules
- No change to protocol 1.1, firmware or wiring during UI work unless a
  technical need is proven.
- No purchase, payment or publishing.
- Do not connect the LiPo before checks P1–P5.
