# NABTA 0.4.1 — test results, separated by where they ran

## 1. Computer (repeatable; logs in `logs/`)
| Test | Command | Result | Log |
|---|---|---|---|
| PWA unit + integration (incl. PWA ↔ real C++ core, soak, migration, record-conflict guard) | `npm test` | 57/57 passed | `logs/vitest-0.4.1.txt` |
| Firmware core host tests (ASan/UBSan) | `sh firmware/test_host/run.sh` | 43 033 checks, 0 failed | `logs/firmware-host-0.4.1.txt` |
| TypeScript strict check | `npx tsc --noEmit` | 0 errors | `logs/tsc-0.4.1.txt` |
| Production build (dist/) | `npm run build` | built from 0.4.1 | `logs/build-0.4.1.txt` |
Baseline of the 0.3.4 package as received: `logs/baseline-*.txt` (29/38 failing, tsc failing).

## 2. Simulator (Wokwi; partly repeatable, see `firmware/wokwi/`)
| Test | Result |
|---|---|
| Compile with ESP32 Arduino core + NimBLE-Arduino, ESP32-C3 DevKitM-1 | passed after removing `[[noreturn]]` |
| Compile with Wokwi XIAO ESP32-C3 part | passed |
| setup() runs (id, battery read, battery branch) | yes |
| LittleFS, record log, BLE, Wi-Fi, CSV | **not exercised** (no partition, paths not reached) |
| Deep sleep and wake | **not simulated** (each entry ended in a reset) |
Details: `logs/wokwi-0.4.1.txt`.

## 3. Real board and phone (none run yet)
PlatformIO build for `seeed_xiao_esp32c3` (mandatory, pending), S1–S7, P1–P5,
A1–A9, B1–B8, T1, C1–C2, calibration at the tree.
