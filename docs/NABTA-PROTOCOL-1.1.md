# NABTA Device Protocol 1.1

Status: implemented in firmware core (`firmware/src/nabta_core.*`) and PWA
(`src/protocol.ts`, `src/sync.ts`, `src/bleTransport.ts`, `src/deviceCsv.ts`).
Verified by host and browser-less simulation tests only. Not tested on a board,
a phone, or over a real radio.

Replaces draft 1.0 (JSON over BLE, PWA calling the device over HTTP). Reasons:
- A JSON reading is ~200 bytes; the default ATT payload is 20 bytes, and even the
  1.0 fragment envelope did not fit in 20 bytes. Report 6 (approved) requires
  16-byte notifications that work without MTU negotiation.
- An HTTPS PWA cannot fetch `http://192.168.4.1` (mixed content). Report 6
  (approved) defines the Wi-Fi fallback as a device page with a CSV download.

## Record (14 bytes, little-endian)
| Offset | Size | Field | Meaning |
|---|---|---|---|
| 0 | u16 | bootId | session counter, changes only on a cold start or sequence wrap |
| 2 | u16 | sequence | 0.. within the session |
| 4 | u32 | timeSec | Unix seconds; 0 = device clock not set |
| 8 | u16 | sensorMv | sensor voltage **at the ADC pin**, after the 150k/220k divider |
| 10 | u16 | batteryMv | battery-side mV (pin × 2); 0 = not measured |
| 12 | u16 | raw/flags | bits 0–11 raw ADC average; bit 12 sensor ≥ 2200 mV, bit 13 battery < 3.6 V, bit 14 clock unset |

Identity = (deviceId, bootId, sequence). Deep-sleep wakes keep the session (RTC
memory); a cold start opens bootId+1 above NVS and the flash log. Calibration
(V_dry, V_wet) uses the same ADC-pin millivolts; nothing converts back to the
sensor side.

## BLE GATT
Service `7d2a0001-6b7c-4f2a-9d3e-1a2b3c4d5e6f`
| UUID suffix | Name | Properties | Content |
|---|---|---|---|
| 0002 | Info | read | 16 B: proto maj/min, fw maj/min/patch, flags, device id u32, bootId, interval, reserved |
| 0003 | Control | write / write-no-response | commands below (≤ 8 B) |
| 0004 | Data | notify + read | 16 B frames: frame no. u16 + record; end frame 13 B |
| 0005 | Live | read + notify | newest record (14 B) + device clock u32 |

Commands: `01` SYNC [hasCursor][afterBoot][afterSeq][max 1..1000] ·
`02` ACK [boot][seq] · `03` SET_TIME [u32 ≥ 1700000000] ·
`04` SELECT_READ (same layout as SYNC, then read Data frame by frame) · `05` KEEPALIVE.

End frame: `FFFF` count u16, CRC-32 (zlib) over the record bytes u32, status
(0 ok, 1 more, 2 bad command, 3 storage error), oldest stored record (boot, seq).
The PWA checks frame numbers 0..n-1, count and CRC, and re-requests the page on
any mismatch (3 attempts). A bad command always gets an end frame, so the phone
never waits forever.

## ACK semantics
ACK records how far the phone holds a gap-free copy. It never deletes data on
the device; the device log is a 1-year ring (35 040 records) that only
overwrites its oldest records when full. The PWA sends ACK only after the page
and its cursor were committed in one IndexedDB transaction.

## Wi-Fi fallback
Long press (≥ 5 s) → open AP `NABTA-XXXX`, 120 s, page at `http://192.168.4.1/`
showing the newest reading and `/nabta.csv` (whole log). Columns:
`device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags`.
The user imports the file in the PWA. No ACK over Wi-Fi.

## PWA ingestion rules
1. Reject protocol major ≠ 1 or minor < 1.
2. Refuse to sync if the device bootId is lower than one already seen (re-flash);
   continuing would overwrite stored readings with the same identity.
3. Set the device clock, then pull pages after the last received record.
4. Validate structure; a sensor value ≥ 2200 mV is stored as `invalid`, never
   rejected (one bad sample must not block sync).
5. Save readings + cursor atomically, then ACK the last gap-free record.
6. Gaps are recorded in the sync state; records the device reports as
   overwritten are marked as such and do not block ACK.
