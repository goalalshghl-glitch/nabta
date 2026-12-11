# NABTA firmware 0.4.1

Target: Seeed XIAO ESP32C3, Arduino framework, PlatformIO, NimBLE-Arduino 2.x.

## Status (2026-12-11)
- `src/nabta_core.*`: all logic that does not touch hardware (record format,
  identity across deep sleep, ring log, BLE sync protocol 1.1, CSV, schedule,
  button, radio windows, battery policy). Covered by `test_host` (runs on a PC).
- `src/main.cpp`: board layer (pins, ADC, LittleFS chunk files, NimBLE GATT,
  Wi-Fi page, deep sleep, bench test mode). Type-checked against stub headers
  only. **Not compiled with the real ESP32 toolchain and not run on a board.**

## Before the first flash
1. `pio run` — must build without errors (first real compile).
2. `pio run -e xiao_esp32c3_benchtest -t upload` for the current tests A1/A2/S7.
3. Do not connect the LiPo until P1–P5 pass (closing annex, section 4/7.2).

## Wiring assumed (report 6, v3 drawing + annex section 3)
| Pin | Use |
|---|---|
| GPIO3 / A1 | sensor AOUT → 150k → pin, 220k + 100nF pin → GND |
| GPIO4 / A2 | battery 220k/220k midpoint + 100nF |
| GPIO5 / D3 | button to GND, 100k pull-up to 3V3 |
| GPIO10 / D10 | AO3401A gate, 100k pull-up to 3V3; LOW = on, INPUT = off |

`sensorMv` in records is millivolts at the ADC pin (after the divider);
calibration uses the same unit. Battery mV = pin mV × 2.

## Host tests
`sh test_host/run.sh` (g++ with ASan/UBSan). Also rewrites
`../tests/fixtures/firmware-vectors.json`, which the PWA tests decode.
