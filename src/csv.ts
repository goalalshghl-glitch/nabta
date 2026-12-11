import type { Reading } from "./types";

function csvCell(value: string | number | null): string {
  if (value === null) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function readingsToCsv(readings: Reading[]): string {
  const header = [
    "device_id", "sequence", "timestamp_iso", "moisture_percent",
    "sensor_mv", "battery_mv", "raw_adc", "source", "quality"
  ];
  const rows = readings.map((r) => [
    r.deviceId,
    r.sequence,
    r.timestampMs === null ? "" : new Date(r.timestampMs).toISOString(),
    r.moisturePercent,
    r.sensorMv,
    r.batteryMv,
    r.rawAdc,
    r.source,
    r.quality
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
}

export function downloadReadingsCsv(readings: Reading[], filename = "nabta-readings.csv"): void {
  const blob = new Blob(["\uFEFF", readingsToCsv(readings)], {
    type: "text/csv;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
