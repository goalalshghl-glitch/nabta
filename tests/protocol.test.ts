// Cross-checks the TypeScript codec against bytes produced by the C++
// firmware core (tests/fixtures/firmware-vectors.json, written by
// firmware/test_host). If either side changes its layout, this fails.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CMD, crc32, decodeEndFrame, decodeFrame, decodeInfo, decodeLive, encodeAck, encodeRangeCommand,
  encodeRecord, encodeSetTime, toStoredReading, validateDeviceRecord, compareRecordCursor
} from "../src/protocol";

const v = JSON.parse(readFileSync(new URL("./fixtures/firmware-vectors.json", import.meta.url), "utf8"));
const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map(h => parseInt(h, 16)));
const toHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");

describe("protocol 1.1 codec vs firmware vectors", () => {
  it("CRC-32 matches zlib", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("decodes the firmware's data frames and re-encodes the same bytes", () => {
    const frames = [...v.page1.slice(0, -1), ...v.page2.slice(0, -1)].map(hex);
    frames.forEach((f: Uint8Array, i: number) => {
      const { record } = decodeFrame(f);
      const want = v.records[i];
      expect(record).toEqual({
        bootId: want.bootId, sequence: want.sequence, timeSec: want.timeSec, sensorMv: want.sensorMv,
        batteryMv: want.batteryMv, rawAdc: want.raw, flags: want.flags
      });
      expect(toHex(encodeRecord(record))).toBe(toHex(f.subarray(2)));
    });
  });

  it("end frames: count, CRC over the record bytes, status and oldest record", () => {
    const pages = [v.page1, v.page2].map((p: string[]) => p.map(hex));
    for (const p of pages) {
      const end = decodeEndFrame(p.at(-1)!);
      const body = p.slice(0, -1);
      expect(end.count).toBe(body.length);
      const all = new Uint8Array(body.length * 14);
      body.forEach((f, i) => all.set(f.subarray(2), i * 14));
      expect(end.crc).toBe(crc32(all));
      expect(end.oldest).toEqual({ bootId: 7, sequence: 0 });
    }
    expect(decodeEndFrame(pages[0]![3]!).status).toBe(1); // more
    expect(decodeEndFrame(pages[1]![2]!).status).toBe(0); // ok
  });

  it("info and live characteristics", () => {
    expect(decodeInfo(hex(v.info))).toEqual({
      protocolMajor: 1, protocolMinor: 1, firmwareVersion: "0.4.1", flags: 1,
      deviceId: "NBTA-0A1B2C3D", bootId: 8, intervalSec: 900
    });
    const live = decodeLive(hex(v.live));
    expect(live.newest).toMatchObject({ bootId: 8, sequence: 1 });
    expect(live.deviceTimeSec).toBe(1800003700);
  });

  it("commands fit the 20-byte default payload and use the firmware layout", () => {
    expect(toHex(encodeRangeCommand(CMD.sync, { bootId: 7, sequence: 2 }, 200))).toBe("010107000200c800");
    expect(toHex(encodeRangeCommand(CMD.sync, null, 1))).toBe("0100000000000100");
    expect(toHex(encodeAck({ bootId: 8, sequence: 1 }))).toBe("0208000100");
    expect(toHex(encodeSetTime(1800000000))).toBe("0300d2496b");
    expect(() => encodeRangeCommand(CMD.sync, null, 1001)).toThrow();
    expect(() => encodeSetTime(5)).toThrow();
  });
});

describe("record validation and storage mapping", () => {
  const base = { bootId: 2, sequence: 0, timeSec: 0, sensorMv: 1432, batteryMv: 0, rawAdc: 1774, flags: 4 };
  it("maps clock-unset and missing battery to null, source set locally", () => {
    const r = toStoredReading("NBTA-0A1B2C3D", validateDeviceRecord(base), "wifi", 1234);
    expect(r).toMatchObject({ timestampMs: null, batteryMv: null, source: "wifi", receivedAt: 1234,
      moisturePercent: null, quality: "uncalibrated" });
  });
  it("keeps an over-range value but marks it invalid", () => {
    expect(toStoredReading("NBTA-0A1B2C3D", validateDeviceRecord({ ...base, sensorMv: 2200 }), "ble").quality).toBe("invalid");
  });
  it("rejects out-of-range fields", () => {
    expect(() => validateDeviceRecord({ ...base, sequence: 65536 })).toThrow("sequence");
    expect(() => validateDeviceRecord({ ...base, rawAdc: 4096 })).toThrow("rawAdc");
    expect(() => validateDeviceRecord({ ...base, flags: 16 })).toThrow("flags");
  });
  it("orders across a 16-bit wrap when bootId changes", () => {
    expect(compareRecordCursor({ bootId: 1, sequence: 65535 }, { bootId: 2, sequence: 0 })).toBeLessThan(0);
  });
});
