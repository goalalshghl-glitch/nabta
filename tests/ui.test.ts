import { describe, expect, it } from "vitest";
import { chartable, detectWaterings, moistureOf, plantStatus, seriesOf, stats } from "../src/ui/model";
import { lineChart } from "../src/ui/chart";
import type { Calibration, Plant, Reading } from "../src/types";

const cal: Calibration = { plantId: "p", vDryMv: 1800, vWetMv: 1200, calibratedAt: 0, version: 1 };
const plant: Plant = { id: "p", name: "ليمون", createdAt: 0, updatedAt: 0, thresholdPercent: 40 };
const NOW = 10 * 24 * 3600e3;
function r(seq: number, mv: number, t: number | null, extra: Partial<Reading> = {}): Reading {
  return { deviceId: "D", bootId: 1, sequence: seq, timestampMs: t, moisturePercent: null, sensorMv: mv, batteryMv: 3900,
    rawAdc: 0, flags: 0, source: "ble", receivedAt: NOW, quality: "uncalibrated", ...extra };
}

describe("ui model", () => {
  it("recomputes moisture from the current calibration and rejects over-range or invalid", () => {
    expect(moistureOf(r(1, 1500, NOW), cal)).toBe(50);
    expect(moistureOf(r(1, 1500, NOW), undefined)).toBeNull();
    expect(moistureOf(r(1, 1500, NOW, { flags: 1 }), cal)).toBeNull();
    expect(moistureOf(r(1, 1500, NOW, { quality: "invalid" }), cal)).toBeNull();
  });
  it("keeps demo and clockless readings out of real charts", () => {
    const rows = [r(1, 1500, NOW), r(2, 1500, null), r(3, 1500, NOW, { source: "demo" })];
    expect(chartable(rows, false).map(x => x.sequence)).toEqual([1]);
    expect(chartable(rows, true).map(x => x.sequence)).toEqual([1, 3]);
  });
  it("derives the plant state", () => {
    expect(plantStatus(plant, undefined, [], cal, NOW).state).toBe("no-device");
    expect(plantStatus(plant, "D", [], cal, NOW).state).toBe("no-data");
    expect(plantStatus(plant, "D", [r(1, 1500, NOW)], undefined, NOW).state).toBe("uncalibrated");
    expect(plantStatus(plant, "D", [r(1, 1700, NOW)], cal, NOW).state).toBe("needs-water");
    expect(plantStatus(plant, "D", [r(1, 1300, NOW)], cal, NOW).state).toBe("ok");
    expect(plantStatus(plant, "D", [r(1, 1300, NOW - 3 * 24 * 3600e3)], cal, NOW).state).toBe("stale");
  });
  it("finds waterings and stats in a series", () => {
    const rows: Reading[] = [];
    for (let i = 0; i < 48; i++) rows.push(r(i, i === 24 ? 1250 : 1600 + i, NOW - (48 - i) * 900e3));
    const pts = seriesOf(rows, "moisture", cal, "24h", NOW);
    expect(pts.length).toBe(48);
    expect(detectWaterings(pts).length).toBe(1);
    expect(stats(pts)!.count).toBe(48);
  });
  it("renders an escaped SVG chart and an empty state", () => {
    const svg = lineChart([{ t: 0, v: 10 }, { t: 3600e3, v: 20 }], { width: 600, height: 200, unit: "%", title: "<x>" });
    expect(svg).toContain("<svg");
    expect(svg).not.toContain("<x>");
    expect(lineChart([], { width: 600, height: 200, unit: "%", title: "t" })).not.toContain("<path");
  });
});
