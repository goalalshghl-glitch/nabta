# Answers to the independent review (ChatGPT), 2026-12-11

## How to reproduce the results
```
npm install
npm test                          # 52 tests (logs/vitest-0.4.0.txt)
sh firmware/test_host/run.sh      # firmware core, ASan/UBSan (logs/firmware-host-0.4.0.txt)
npx tsc --noEmit                  # strict type check (logs/tsc-0.4.0.txt)
cd firmware && pio run            # NOT run yet: PlatformIO registry blocked where this was written
```
Baseline of the 0.3.4 package as received: `logs/baseline-*.txt` (29 of 38 failing, tsc failing).
Version stays 0.4.0 (already the number used in the package's own CHANGES file).

## Record identity (bootId, deep sleep, NVS) — `decideIdentity` in nabta_core.cpp
| Situation | Result | Test |
|---|---|---|
| Wake from deep sleep, RTC state valid | same bootId, sequence continues | testIdentity |
| RTC state valid but flash log already holds a newer record | new bootId | testIdentity |
| Power cut, brown-out, crash, flashing (cold start) | bootId = max(NVS, newest in log) + 1, written to NVS before the first record | testIdentity |
| NVS erased, log intact | newest bootId in the log + 1 (no reuse) | testIdentity |
| Sequence reaches 65535 | new bootId | testIdentity |
| NVS write fails | logging stops (fail closed), info flag "storage error" | main.cpp |
| 65535 sessions used | logging stops | testIdentity |
| Whole flash erased (NVS + log) | counters restart at 1; the PWA refuses sync and CSV import (DeviceResetError) instead of overwriting | sync.test, deviceCsv.test |
Sequence advances only after a record is stored, so a failed write never creates a hole.

## Protocol 1.1 is one definition
Byte layouts are produced by the C++ core and decoded by the PWA from
`tests/fixtures/firmware-vectors.json` (written by the C++ host test). The PWA
also syncs against the compiled C++ `SyncSession` through a pipe
(`tests/firmwareInterop.test.ts`): notifications, read-only fallback, full log,
hole in the log. Docs: `docs/NABTA-PROTOCOL-1.1.md`.

## Storage safety
- Power cut during a write: record slot written first, header second; two
  headers (A/B) with generation + CRC. Host test `testLogPowerLoss` cuts power
  after the record write and before the header write, corrupts the newest
  header, and refuses all writes: in each case at most the record being
  written is lost.
- LittleFS commit is atomic per file close; chunk files are only appended to or
  recreated when the whole chunk is outside the valid window (`testChunkedLog`).
- Log full: ring of 35 040 records (1 year); oldest overwritten; the PWA
  reports those as "overwritten on device", not as a hole.
- Filesystem full / write error: append fails → sequence not advanced,
  `failedAppends` counter, info flag "storage error". Free space of the real
  partition is a bench check (log ≈ 0.5 MB).
- Both headers corrupt: the log is re-initialised (data lost). Two copies make
  this unlikely; not tested on flash.
- Mount failure on a board that already had a filesystem: never formatted.

## Wi-Fi: no HTTP request from the HTTPS page
The PWA does not call 192.168.4.1. The phone joins NABTA-XXXX, opens
http://192.168.4.1 as a normal page, downloads nabta.csv, then imports the file
in the PWA. Mixed content does not apply. Real risk to test in B8: iOS may show
a captive-portal sheet or drop a network without internet; Safari must be
opened manually.

## Not done (needs Ali or hardware)
`pio run`, all bench/phone/site tests (A1–A9, B1–B8, S1–S7, P1–P5, T1, C1–C2),
genuine XIAO source and final prices.

## First real compile (2026-12-11, Wokwi, ESP32-C3 Arduino core + NimBLE-Arduino)
- Build succeeded after one change: `[[noreturn]]` removed from `sleepNow`
  (the Arduino .ino prototype generator rejects it; harmless in PlatformIO).
- The simulated board booted and ran `setup()`: identity, battery read and the
  low-battery branch executed. Not meaningful as hardware results: the
  simulator has no `spiffs` partition (LittleFS did not mount), the battery pin
  floats (2582 mV read), and after entering deep sleep the simulator reported a
  watchdog reset (TG1WDT). Deep-sleep wake must be checked on the real XIAO (A6, A9).
- Board in the simulator: ESP32-C3 DevKitM-1, not the XIAO. `pio run` for
  `seeed_xiao_esp32c3` is still the reference build.


## 0.4.1 changes
- Record identity guard (`saveReadingsWithSyncState`, one IndexedDB transaction):
  key absent → stored; key present with identical device content → safe
  re-delivery; key present with different content → RecordConflictError, the
  transaction is aborted, no readings and no sync state are written, no ACK.
  Applies to BLE and CSV. Tests: equal counters after a reset, full flash wipe
  back to bootId 1 (BLE and CSV), identical re-delivery.
- Limit: after a full wipe, readings under keys the phone never stored (e.g.
  (1,8) when it held (1,0)–(1,7)) cannot be told apart from new readings and
  are stored; nothing existing is replaced.
- Version 0.4.1 in package.json, UI, service worker, firmware (FW_PATCH=1), README, dist.
- Wokwi files and observed output: `firmware/wokwi/`, `logs/wokwi-0.4.1.txt`.
- Test results by location: `docs/TEST-RESULTS-0.4.1.md`.
