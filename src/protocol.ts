// NABTA device protocol 1.1 (docs/NABTA-PROTOCOL-1.1.md).
// Byte layouts mirror firmware/src/nabta_core.cpp and are pinned by the
// C++-generated vectors in tests/fixtures/firmware-vectors.json.
import type { Reading } from "./types";

export const PROTOCOL_MAJOR = 1;
export const PROTOCOL_MIN_MINOR = 1;
export const RECORD_SIZE = 14;
export const FRAME_SIZE = 16;
export const END_FRAME_SIZE = 13;
export const END_FRAME_MARK = 0xffff;
export const INFO_SIZE = 16;
export const LIVE_SIZE = 18;
export const MAX_RECORDS_PER_SYNC = 1000;
export const SAMPLE_INTERVAL_SEC = 900;
/** ADC-pin millivolts at or above this value are not a valid soil reading (annex, section 3). */
export const SENSOR_PIN_INVALID_MV = 2200;

export const CMD = { sync: 0x01, ack: 0x02, setTime: 0x03, selectRead: 0x04, keepalive: 0x05 } as const;
export const END_STATUS = { ok: 0, more: 1, badCommand: 2, storageError: 3 } as const;
export const FLAG = { sensorOverRange: 1, batteryLow: 2, timeUnset: 4 } as const;
export const INFO_FLAG = { clockSet: 1, batteryLow: 2, storageError: 4 } as const;

export interface Cursor { bootId: number; sequence: number }

/** One device record as stored in the device log (14 bytes on the wire). */
export interface DeviceRecord {
  bootId: number;      // u16
  sequence: number;    // u16
  timeSec: number;     // u32 Unix seconds, 0 = device clock not set
  sensorMv: number;    // u16, millivolts at the ADC pin (after the 150k/220k divider)
  batteryMv: number;   // u16, battery-side millivolts, 0 = not measured
  rawAdc: number;      // 12-bit raw ADC average
  flags: number;       // 4 bits: FLAG.*
}

export interface DeviceInfo {
  protocolMajor: number;
  protocolMinor: number;
  firmwareVersion: string;
  flags: number;
  deviceId: string;    // "NBTA-XXXXXXXX"
  bootId: number;
  intervalSec: number;
}

export interface EndFrame {
  count: number;
  crc: number;
  status: number;
  oldest: Cursor;
}

export type TransportSource = "ble" | "wifi";

// ------------------------------------------------------------------ bytes
const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
function put16(b: Uint8Array, o: number, v: number) { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; }
function put32(b: Uint8Array, o: number, v: number) {
  b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** IEEE CRC-32 (zlib). crc32("123456789") = 0xCBF43926. */
export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

export function formatDeviceId(id32: number): string {
  return `NBTA-${(id32 >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

export function compareRecordCursor(a: Cursor, b: Cursor): number {
  return a.bootId - b.bootId || a.sequence - b.sequence;
}

// ----------------------------------------------------------------- codec
export function encodeRecord(r: DeviceRecord): Uint8Array {
  const b = new Uint8Array(RECORD_SIZE);
  put16(b, 0, r.bootId);
  put16(b, 2, r.sequence);
  put32(b, 4, r.timeSec);
  put16(b, 8, r.sensorMv);
  put16(b, 10, r.batteryMv);
  put16(b, 12, (r.rawAdc & 0x0fff) | ((r.flags & 0x0f) << 12));
  return b;
}

export function decodeRecord(b: Uint8Array, offset = 0): DeviceRecord {
  if (b.length - offset < RECORD_SIZE) throw new Error("Record is shorter than 14 bytes");
  const raw = u16(b, offset + 12);
  return {
    bootId: u16(b, offset),
    sequence: u16(b, offset + 2),
    timeSec: u32(b, offset + 4),
    sensorMv: u16(b, offset + 8),
    batteryMv: u16(b, offset + 10),
    rawAdc: raw & 0x0fff,
    flags: raw >>> 12
  };
}

export function isEndFrame(b: Uint8Array): boolean {
  return b.length === END_FRAME_SIZE && u16(b, 0) === END_FRAME_MARK;
}

export function decodeFrame(b: Uint8Array): { frameNo: number; record: DeviceRecord } {
  if (b.length !== FRAME_SIZE) throw new Error(`Data frame must be ${FRAME_SIZE} bytes`);
  return { frameNo: u16(b, 0), record: decodeRecord(b, 2) };
}

export function decodeEndFrame(b: Uint8Array): EndFrame {
  if (!isEndFrame(b)) throw new Error("Not an end frame");
  return { count: u16(b, 2), crc: u32(b, 4), status: b[8]!, oldest: { bootId: u16(b, 9), sequence: u16(b, 11) } };
}

export function decodeInfo(b: Uint8Array): DeviceInfo {
  if (b.length < INFO_SIZE) throw new Error("Device info must be 16 bytes");
  return {
    protocolMajor: b[0]!,
    protocolMinor: b[1]!,
    firmwareVersion: `${b[2]}.${b[3]}.${b[4]}`,
    flags: b[5]!,
    deviceId: formatDeviceId(u32(b, 6)),
    bootId: u16(b, 10),
    intervalSec: u16(b, 12)
  };
}

export function decodeLive(b: Uint8Array): { newest: DeviceRecord | null; deviceTimeSec: number } {
  if (b.length < LIVE_SIZE) throw new Error("Live value must be 18 bytes");
  const empty = b.subarray(0, RECORD_SIZE).every(x => x === 0);
  return { newest: empty ? null : decodeRecord(b), deviceTimeSec: u32(b, RECORD_SIZE) };
}

/** [cmd][hasCursor][afterBoot u16][afterSeq u16][max u16] = 8 bytes */
export function encodeRangeCommand(cmd: number, after: Cursor | null, limit: number): Uint8Array {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECORDS_PER_SYNC) {
    throw new Error(`Page size must be 1..${MAX_RECORDS_PER_SYNC}`);
  }
  const b = new Uint8Array(8);
  b[0] = cmd;
  b[1] = after ? 1 : 0;
  put16(b, 2, after?.bootId ?? 0);
  put16(b, 4, after?.sequence ?? 0);
  put16(b, 6, limit);
  return b;
}

export function encodeAck(c: Cursor): Uint8Array {
  const b = new Uint8Array(5);
  b[0] = CMD.ack; put16(b, 1, c.bootId); put16(b, 3, c.sequence);
  return b;
}

export function encodeSetTime(unixSec: number): Uint8Array {
  if (!Number.isInteger(unixSec) || unixSec < 1_700_000_000 || unixSec > 0xffffffff) {
    throw new Error("Invalid clock value");
  }
  const b = new Uint8Array(5);
  b[0] = CMD.setTime; put32(b, 1, unixSec);
  return b;
}

// ------------------------------------------------------------- validation
function intIn(v: unknown, lo: number, hi: number): boolean {
  return Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
}

/** Structural validation only. An over-range sensor value is kept (marked invalid later), never rejected. */
export function validateDeviceRecord(value: unknown): DeviceRecord {
  if (!value || typeof value !== "object") throw new Error("Record must be an object");
  const r = value as Record<string, unknown>;
  if (!intIn(r.bootId, 0, 0xffff)) throw new Error("Invalid bootId");
  if (!intIn(r.sequence, 0, 0xffff)) throw new Error("Invalid sequence");
  if (!intIn(r.timeSec, 0, 0xffffffff)) throw new Error("Invalid timeSec");
  if (!intIn(r.sensorMv, 0, 0xffff)) throw new Error("Invalid sensorMv");
  if (!intIn(r.batteryMv, 0, 0xffff)) throw new Error("Invalid batteryMv");
  if (!intIn(r.rawAdc, 0, 0x0fff)) throw new Error("Invalid rawAdc");
  if (!intIn(r.flags, 0, 0x0f)) throw new Error("Invalid flags");
  return {
    bootId: r.bootId as number, sequence: r.sequence as number, timeSec: r.timeSec as number,
    sensorMv: r.sensorMv as number, batteryMv: r.batteryMv as number,
    rawAdc: r.rawAdc as number, flags: r.flags as number
  };
}

export function isSensorValueInvalid(r: Pick<DeviceRecord, "sensorMv" | "flags">): boolean {
  return r.sensorMv >= SENSOR_PIN_INVALID_MV || (r.flags & FLAG.sensorOverRange) !== 0;
}

/** Device record → stored reading. Source is set by the transport, never by the device. */
export function toStoredReading(
  deviceId: string,
  r: DeviceRecord,
  source: TransportSource,
  receivedAt = Date.now()
): Reading {
  return {
    deviceId,
    bootId: r.bootId,
    sequence: r.sequence,
    timestampMs: r.timeSec === 0 ? null : r.timeSec * 1000,
    moisturePercent: null,
    sensorMv: r.sensorMv,
    batteryMv: r.batteryMv === 0 ? null : r.batteryMv,
    rawAdc: r.rawAdc,
    flags: r.flags,
    source,
    receivedAt,
    quality: isSensorValueInvalid(r) ? "invalid" : "uncalibrated"
  };
}
