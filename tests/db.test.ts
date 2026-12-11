import { beforeEach, describe, expect, it } from "vitest";
import {
  countReadings, deleteNabtaDatabase, getCalibration, getReadings,
  putPlant, saveCalibration, saveReadings
} from "../src/index";
import type { Reading } from "../src/types";

beforeEach(async () => {
  await deleteNabtaDatabase();
});

function sample(sequence: number): Reading {
  return {
    deviceId: "NABTA-TEST",
    bootId: 1,
    sequence,
    timestampMs: 1_800_000_000_000 + sequence * 900_000,
    moisturePercent: 42,
    sensorMv: 1200,
    batteryMv: 3900,
    rawAdc: 1500,
    source: "demo",
    receivedAt: Date.now(),
    quality: "valid"
  };
}

describe("NABTA IndexedDB", () => {
  it("stores and reads plant calibration", async () => {
    await putPlant({ id: "lemon-1", name: "ليمون", createdAt: 1, updatedAt: 1 });
    await saveCalibration({
      plantId: "lemon-1", vDryMv: 1800, vWetMv: 1300,
      calibratedAt: 100, version: 1
    });
    expect(await getCalibration("lemon-1")).toMatchObject({ vDryMv: 1800, vWetMv: 1300 });
  });

  it("rejects calibration with less than 300mV range", async () => {
    await expect(saveCalibration({
      plantId: "lemon-1", vDryMv: 1500, vWetMv: 1250,
      calibratedAt: 100, version: 1
    })).rejects.toThrow("at least 300mV");
  });

  it("stores 672 records and avoids duplicates on repeated sync", async () => {
    const batch = Array.from({ length: 672 }, (_, i) => sample(i));
    await saveReadings(batch);
    await saveReadings(batch);
    expect(await countReadings("NABTA-TEST")).toBe(672);
    expect((await getReadings("NABTA-TEST"))).toHaveLength(672);
  });

  it("keeps different devices separate", async () => {
    await saveReadings([sample(1), { ...sample(1), deviceId: "NABTA-OTHER" }]);
    expect(await countReadings("NABTA-TEST")).toBe(1);
    expect(await countReadings("NABTA-OTHER")).toBe(1);
  });
});
