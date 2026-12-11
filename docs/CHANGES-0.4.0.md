# 0.3.4 → 0.4.0: review findings and fixes

No component, pin or wiring change. Where 0.3.4 differed from report 6 (the
approved design), 0.4.0 returns to report 6.

| # | Finding in 0.3.4 | Effect | Fix in 0.4.0 |
|---|---|---|---|
| 1 | Firmware incremented bootId in `setup()`; on ESP32-C3 every deep-sleep wake is a reset | bootId +1 every 15 min, sequence always 0, NVS written 96×/day | Session kept in RTC memory, checked against the flash log; new bootId only on cold start or 16-bit wrap (`decideIdentity`) |
| 2 | BLE carried JSON readings (~200 B) with a JSON fragment envelope | Neither fits the 20-byte default payload; fails without MTU negotiation | 16-byte binary frames + end frame with count and CRC-32 (report 6) |
| 3 | PWA fetched `http://192.168.4.1` | Blocked from an HTTPS PWA (mixed content); device had no CORS either | Device page + CSV download, imported in the PWA (report 6) |
| 4 | `sensorMv ≥ 2200` threw during validation | One bad sample rejected the page and blocked every later sync | Kept, marked `invalid` |
| 5 | A gap stopped the cursor, and the next sync asked again from the same point | Sync could be stuck forever; first sync required sequence 0 even if the device had overwritten it | Receive cursor and ACK cursor separated; gaps recorded; device reports its oldest record |
| 6 | `sensorMv` documented as sensor-side but validated against the ADC-pin limit | Calibration and limits in different units | ADC-pin mV everywhere (annex 3), documented in protocol and UI |
| 7 | deviceId from the low 32 bits of the eFuse MAC | Those bytes are mostly the Espressif OUI → boards can collide | Bytes 2–5 of the MAC |
| 8 | Readings and sync cursor saved in separate transactions | Crash between them could desynchronise | One IndexedDB transaction; ACK after it completes |
| 9 | History sorted by time, falling back to receive time | Wrong order for records taken before the clock was set | Sorted by (bootId, sequence); UI says when the clock was not set |
| 10 | Divider ratios and MOSFET polarity left at 0 / "unreviewed" | Firmware could not measure anything | Set from the approved drawing; MOSFET LOW = on, high-Z = off |
| 11 | No sync path in the UI | Transports unreachable | Bluetooth button + CSV import, device auto-linked to the plant |
| 12 | Re-flashed device (counters back to 1) not detected | New readings would overwrite old ones with the same key | Sync refused with an explicit message |

Kept as is: IndexedDB schema v2 and its v1→v2 migration (reviewed and now
tested; no v1 was ever deployed), calibration rule (≥ 300 mV), demo data
labelling, service worker.


## Completed in the 2026-12-11 review (0.3.4 package → 0.4.0)
State found: firmware core, host tests, CSV importer and PWA tests were at
protocol 1.1, but `protocol.ts`, `sync.ts`, `bleTransport.ts`, `db.ts`,
`main.ts` were still 1.0 (JSON over BLE, HTTP to 192.168.4.1) and
`firmware/src/main.cpp` was the scaffold (bootId bug #1 still present).
Result: `tsc` failed, 29 of 38 PWA tests failed, findings 1, 2, 3, 5, 8, 9, 11
above were documented but not implemented.

| # | Change |
|---|---|
| 13 | PWA protocol 1.1 codec, cursor planner, atomic page save, BLE transport with frame/count/CRC checks, retries, read-only fallback, timeouts |
| 14 | `wifiTransport.ts` removed (mixed content); CSV import is the Wi-Fi path |
| 15 | CSV import refuses files from a re-flashed device (same guard as BLE) |
| 16 | Failed ACK is re-sent on the next sync (state keeps the last ACKed cursor) |
| 17 | v1→v2 migration skips rows without a key instead of aborting the upgrade; now actually tested (the earlier "now tested" line had no test) |
| 18 | Firmware board layer written: ADC (12 dB, eFuse mV, 16 samples), MOSFET LOW/high-Z, identity via RTC+NVS, LittleFS, NimBLE GATT, Wi-Fi page + CSV, button, 60/120 s windows, 3.4/3.6 V policy, deep sleep, bench test mode |
| 19 | Record log stored as append-only chunk files (480 records) + two header files. The 0.4.0 core wrote the header at offset 0 of one 490 KB LittleFS file: LittleFS rewrites every block after a mid-file change, i.e. the whole file on every sample |
| 20 | Core: sampling schedule without drift or catch-up bursts, radio window with activity extension and cap, `samplingAllowed` |
| 21 | Service worker network-first for pages (0.3.4 cached `/` forever), relative paths for a sub-path host |
| 22 | Tests added: protocol vs firmware vectors, migration, randomised soak, PWA ↔ real C++ core |
