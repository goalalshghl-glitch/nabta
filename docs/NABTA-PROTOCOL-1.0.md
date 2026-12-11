# NABTA Device Protocol 1.0 — Draft for review

Status: protocol proposal only. Not connected to hardware and not field-tested.

## 1. Device identity and record identity
- `deviceId`: stable identifier provisioned once per board, 1–24 uppercase ASCII characters.
- `bootId`: unsigned 32-bit boot/session counter, incremented and committed to NVS before sampling starts.
- `sequence`: unsigned 16-bit counter, starts at 0 after each boot and increments for every stored sample.
- Unique record identity is `(deviceId, bootId, sequence)`. This avoids collisions when the 16-bit sequence wraps or the board restarts.
- If NVS cannot safely update bootId, firmware must report a fault and must not silently reuse an old identity tuple.

## 2. Measurement record
All numeric units are explicit:
```json
{
  "deviceId": "NBTA-000001",
  "bootId": 12,
  "sequence": 431,
  "timestampMs": null,
  "sensorMv": 1432,
  "batteryMv": 3890,
  "rawAdc": 1774,
  "sampleIntervalSec": 900,
  "firmwareVersion": "0.1.0"
}
```
- `timestampMs` is Unix epoch milliseconds or `null` until time is supplied by the phone.
- `sensorMv` is the sensor output voltage measured at the MCU ADC pin, converted back to the sensor-side voltage using the confirmed divider ratio. Do not mix ADC-pin millivolts with sensor-side millivolts.
- `batteryMv` is measured at the battery sense divider and converted to battery-side millivolts.
- `rawAdc` is the raw ADC count, retained for diagnostics.
- `sampleIntervalSec` is 900 in the first prototype.
- Firmware sends raw measurements only. The PWA calculates moisture percentage using the user's saved calibration.

## 3. Wi-Fi local API (required fallback)
The device starts its access point only after a long button press, for two minutes:
- SSID: `NABTA-XXXX` (suffix derived from deviceId).
- Device address: `192.168.4.1`.
- No internet uplink, cloud, login, or remote endpoint.
- HTTP API:
  - `GET /api/v1/info` → device identity, firmware version, bootId, capabilities.
  - `GET /api/v1/readings?afterBootId=N&afterSequence=N&limit=20` → `{"items":[...records...]}` with oldest pending records after cursor, max 20.
  - `POST /api/v1/time` with `{"timestampMs": 1790000000000}` → set device time offset; response acknowledges applied time.
  - `POST /api/v1/ack` with `{"bootId":12,"sequence":431}` → acknowledge records only after the PWA confirms they were saved locally.
  - `GET /api/v1/health` → status flags, uptime, battery voltage.
- Responses use `application/json`, UTF-8, `Cache-Control: no-store`.
- `ack` is idempotent. Firmware must retain unacknowledged readings after disconnect or phone refresh.
- `limit` outside 1–20 is rejected. Invalid cursors return HTTP 400 with a stable error code.

## 4. BLE GATT proposal
BLE remains a required transport, but browser support is not assumed until real device tests.
- Service UUID: `7d2a0001-6b7c-4f2a-9d3e-1a2b3c4d5e6f`
- Info characteristic (read): `7d2a0002-6b7c-4f2a-9d3e-1a2b3c4d5e6f`
- Command characteristic (write): `7d2a0003-6b7c-4f2a-9d3e-1a2b3c4d5e6f`
- Event characteristic (notify): `7d2a0004-6b7c-4f2a-9d3e-1a2b3c4d5e6f`
- Control writes are compact UTF-8 JSON commands: `{"cmd":"sync","afterBootId":12,"afterSequence":431,"limit":10}`.
- Notifications are JSON event envelopes: `{"type":"reading","data":{...record...}}`, followed by `{"type":"sync_end","nextBootId":12,"nextSequence":441}`.
- Each notification must fit the negotiated ATT payload. Firmware must fragment oversized messages using `part`, `parts`, and `transferId`; receiver reassembles and validates before saving. Never acknowledge partial or malformed transfers.
- Button short press opens BLE advertising for 60 seconds. Long press opens Wi-Fi AP for 120 seconds.

## 5. PWA ingestion rules
1. Read device info and validate protocol major version.
2. Fetch readings in bounded batches.
3. Validate every field and numeric range before persistence.
4. Save using key `(deviceId, bootId, sequence)`.
5. Read back or await IndexedDB transaction completion.
6. Only then send device ACK for the highest contiguous saved record.
7. Duplicate deliveries are harmless; gaps are retained and retried.
8. Unknown protocol major versions are rejected. Unknown optional fields are ignored.
9. `source` in the PWA is set by the transport adapter (`ble` or `wifi`), never trusted from a remote record.
10. Moisture percentage is computed locally from the plant's calibration. Device must not send a fabricated percentage.

## 6. Safety and privacy
- AP is local-only and time-limited.
- No cloud, tracking, user accounts, telemetry, or internet service.
- BLE pairing/encryption is not part of prototype v1; do not store sensitive personal information on the device.
- Device must not actuate pumps or control watering.
- Wi-Fi and BLE sessions stop automatically after their time window.


## 7. ACK and gap handling
- The PWA persists every fully validated record in the received page.
- It advances the ACK cursor only across contiguous sequence numbers within a boot, or to sequence 0 of a newer boot after all older records in the ordered page.
- If a gap is found, records are retained locally but ACK stops before the gap. The device must resend unacknowledged records on the next sync.
- Duplicate records are harmless due to the three-part IndexedDB key.
- ACK is sent only after the IndexedDB transaction completes. The local sync cursor is updated only after the device confirms ACK.
- Device API must return pending records in ascending `(bootId, sequence)` order and must not omit unacknowledged records.


## 8. BLE transfer envelope details
- A notification may contain `{"type":"reading","data":{...}}` if it fits the negotiated payload.
- Otherwise send `{"type":"fragment","transferId":"...","part":0,"parts":N,"data":"..."}`.
- `data` fragments are UTF-8 text slices of one complete JSON envelope; the receiver concatenates by part number and parses only after all parts arrive.
- `parts` must be 1–128. The same `transferId` must retain the same `parts` value.
- End a successful transfer with `{"type":"sync_end"}`. Errors use `{"type":"error","message":"stable_error_code"}`.
- The current browser adapter accepts direct reading envelopes and fragmented reading envelopes. It does not persist partial fragments and never ACKs until the sync coordinator completes.
