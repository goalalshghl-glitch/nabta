import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { importDeviceCsv, parseDeviceCsv } from "../src/deviceCsv";
import { RecordConflictError, countReadings, deleteNabtaDatabase, getReadings, getSyncState } from "../src/db";
import { DeviceResetError, syncDevice } from "../src/sync";
import { NabtaBleTransport } from "../src/bleTransport";
import { FakeBle, SimDevice, rec } from "./helpers/fakeDevice";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/firmware-vectors.json", import.meta.url), "utf8"));
beforeEach(async () => { await deleteNabtaDatabase(); });

describe("Wi-Fi page CSV import (file written by the firmware CSV code)", () => {
  it("parses the exact CSV produced by the C++ firmware core", () => {
    const p = parseDeviceCsv(vectors.csv);
    expect(p.deviceId).toBe("NBTA-0A1B2C3D");
    expect(p.records).toHaveLength(5);
    expect(p.records[1]).toMatchObject({ sensorMv: 2250, flags: 1, rawAdc: 4095 });
  });

  it("imports, marks invalid samples, and importing twice creates no duplicates", async () => {
    await importDeviceCsv(vectors.csv, "lemon");
    await importDeviceCsv("﻿" + vectors.csv, "lemon");
    const rows = await getReadings("NBTA-0A1B2C3D");
    expect(rows).toHaveLength(5);
    expect(rows[1]!.quality).toBe("invalid");
    expect(rows.every(r => r.source === "wifi")).toBe(true);
    expect(await getSyncState("NBTA-0A1B2C3D")).toMatchObject({ lastReceivedBootId: 8, lastReceivedSequence: 1 });
  });

  it("a later Bluetooth sync continues after the imported records", async () => {
    const dev = new SimDevice();
    for (let i = 0; i < 10; i++) dev.append(rec(1, i));
    const lines = ["device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags",
      ...dev.log.map(r => `NBTA-0A1B2C3D,${r.bootId},${r.sequence},${r.timeSec},${r.sensorMv},${r.batteryMv},${r.rawAdc},${r.flags}`)];
    await importDeviceCsv(lines.join("\r\n"), "lemon");
    for (let i = 10; i < 15; i++) dev.append(rec(1, i));
    const t = new NabtaBleTransport(new FakeBle(dev).bluetooth(), { pollMs: 1 });
    await t.connect();
    const r = await syncDevice(t, "ble", "lemon");
    expect(r.received).toBe(5);
    expect(await countReadings("NBTA-0A1B2C3D")).toBe(15);
  });

  it("rejects files that are not a NABTA export or are inconsistent", () => {
    expect(() => parseDeviceCsv("a,b,c\n1,2,3")).toThrow("header");
    const header = "device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags";
    expect(() => parseDeviceCsv(`${header}\nNBTA-0A1B2C3D,1,0,0,100,0,10,0\nNBTA-FFFFFFFF,1,1,0,100,0,10,0`)).toThrow("two devices");
    expect(() => parseDeviceCsv(`${header}\nNBTA-0A1B2C3D,1,-1,0,100,0,10,0`)).toThrow("invalid number");
    expect(() => parseDeviceCsv(`${header}\nNBTA-0A1B2C3D,1,70000,0,100,0,10,0`)).toThrow("sequence");
    expect(() => parseDeviceCsv(header)).toThrow("no readings");
  });

  it("refuses a file from a re-flashed device (counters lower than stored)", async () => {
    await importDeviceCsv(vectors.csv, "lemon");                       // bootIds 7 and 8
    const header = "device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags";
    await expect(importDeviceCsv(`${header}\r\nNBTA-0A1B2C3D,1,0,0,1300,3900,1600,0`, "lemon"))
      .rejects.toBeInstanceOf(DeviceResetError);
    expect((await getReadings("NBTA-0A1B2C3D")).every(r => r.bootId >= 7)).toBe(true);
  });

  it("refuses a file whose reading differs from a stored one with the same identity", async () => {
    await importDeviceCsv(vectors.csv, "lemon");
    const changed = vectors.csv.replace("NBTA-0A1B2C3D,8,1,1800003600,1299", "NBTA-0A1B2C3D,8,1,1800003600,1555");
    await expect(importDeviceCsv(changed, "lemon")).rejects.toBeInstanceOf(RecordConflictError);
    expect((await getReadings("NBTA-0A1B2C3D")).at(-1)!.sensorMv).toBe(1299);
  });

  it("full flash wipe via CSV: same bootId 1 and sequences, different values -> refused, sync state unchanged", async () => {
    const header = "device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags";
    const first = [header, ...[0, 1, 2].map(i => `NBTA-0A1B2C3D,1,${i},${1800000000 + i * 900},1300,3900,1600,0`)].join("\r\n");
    await importDeviceCsv(first, "lemon");
    const stateBefore = await getSyncState("NBTA-0A1B2C3D");
    const wiped = [header, ...[0, 1, 2, 3].map(i => `NBTA-0A1B2C3D,1,${i},${1900000000 + i * 900},1700,3900,2000,0`)].join("\r\n");
    await expect(importDeviceCsv(wiped, "lemon")).rejects.toBeInstanceOf(RecordConflictError);
    expect((await getReadings("NBTA-0A1B2C3D")).map(r => r.sensorMv)).toEqual([1300, 1300, 1300]);
    expect(await getSyncState("NBTA-0A1B2C3D")).toEqual(stateBefore);
  });
});
