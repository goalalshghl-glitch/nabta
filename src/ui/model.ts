// Pure helpers for the UI: no DOM, no IndexedDB. Unit-tested in tests/ui.test.ts.
import type { Calibration, Plant, Reading } from "../types";
import { calculateMoisture } from "../calibration";
import { FLAG } from "../protocol";

const AR = "ar-SA-u-nu-latn"; // Arabic text, Western digits (easier to read next to mV values)

export function fmtNumber(n: number, digits = 0): string {
  return n.toLocaleString(AR, { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

export function fmtDateTime(ms: number): string {
  return new Date(ms).toLocaleString(AR, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

/** "قبل 5 دقائق" style age; `now` injectable for tests. */
export function fmtAge(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "الآن";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "قبل دقيقة" : m === 2 ? "قبل دقيقتين" : `قبل ${m} دقيقة`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "قبل ساعة" : h === 2 ? "قبل ساعتين" : `قبل ${h} ساعة`;
  const d = Math.round(h / 24);
  return d === 1 ? "قبل يوم" : d === 2 ? "قبل يومين" : `قبل ${d} يوم`;
}

/** Moisture recomputed from the current calibration, so a new calibration applies to old readings too. */
export function moistureOf(r: Reading, cal: Calibration | undefined): number | null {
  if (!cal || r.quality === "invalid") return null;
  if (r.flags !== undefined && (r.flags & FLAG.sensorOverRange)) return null;
  const res = calculateMoisture(r.sensorMv, cal.vDryMv, cal.vWetMv);
  return res.status === "valid" ? res.moisturePercent : null;
}

/** Readings that may appear in charts: real device readings with a set clock. Demo only for a demo device. */
export function chartable(rows: Reading[], allowDemo: boolean): Reading[] {
  return rows.filter(r => r.timestampMs !== null && (allowDemo || r.source !== "demo"));
}

export type RangeKey = "24h" | "7d" | "30d" | "all";
export const RANGES: Record<RangeKey, { label: string; ms: number }> = {
  "24h": { label: "24 ساعة", ms: 24 * 3600e3 },
  "7d": { label: "7 أيام", ms: 7 * 24 * 3600e3 },
  "30d": { label: "30 يومًا", ms: 30 * 24 * 3600e3 },
  all: { label: "الكل", ms: Infinity }
};

export interface Point { t: number; v: number }

export type Metric = "moisture" | "sensor" | "battery";

export function seriesOf(rows: Reading[], metric: Metric, cal: Calibration | undefined, range: RangeKey, now = Date.now()): Point[] {
  const from = now - RANGES[range].ms;
  const pts: Point[] = [];
  for (const r of rows) {
    if (r.timestampMs === null || r.timestampMs < from) continue;
    const v = metric === "moisture" ? moistureOf(r, cal)
      : metric === "sensor" ? (r.quality === "invalid" ? null : r.sensorMv)
      : r.batteryMv;
    if (v !== null && Number.isFinite(v)) pts.push({ t: r.timestampMs, v });
  }
  return pts.sort((a, b) => a.t - b.t);
}

/** Keeps at most `max` points by averaging buckets; keeps first and last exactly. */
export function downsample(pts: Point[], max: number): Point[] {
  if (pts.length <= max || max < 3) return pts;
  const out: Point[] = [pts[0]!];
  const inner = pts.slice(1, -1);
  const size = inner.length / (max - 2);
  for (let i = 0; i < max - 2; i++) {
    const bucket = inner.slice(Math.floor(i * size), Math.floor((i + 1) * size));
    if (!bucket.length) continue;
    out.push({ t: bucket.reduce((s, p) => s + p.t, 0) / bucket.length, v: bucket.reduce((s, p) => s + p.v, 0) / bucket.length });
  }
  out.push(pts.at(-1)!);
  return out;
}

export interface Stats { min: number; max: number; avg: number; count: number }
export function stats(pts: Point[]): Stats | null {
  if (!pts.length) return null;
  let min = Infinity, max = -Infinity, sum = 0;
  for (const p of pts) { min = Math.min(min, p.v); max = Math.max(max, p.v); sum += p.v; }
  return { min, max, avg: sum / pts.length, count: pts.length };
}

/** Rises of moisture of at least `jump` points within 2 hours: likely waterings. */
export function detectWaterings(pts: Point[], jump = 8): number[] {
  const out: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    let lo = pts[i - 1]!;
    for (let j = i - 1; j >= 0 && pts[i]!.t - pts[j]!.t <= 2 * 3600e3; j--) if (pts[j]!.v < lo.v) lo = pts[j]!;
    if (pts[i]!.v - lo.v >= jump && (!out.length || pts[i]!.t - out.at(-1)! > 6 * 3600e3)) out.push(pts[i]!.t);
  }
  return out;
}

export type PlantState = "no-device" | "no-data" | "uncalibrated" | "needs-water" | "ok" | "no-threshold" | "stale";

export interface PlantStatus {
  state: PlantState;
  label: string;
  detail: string;
  moisture: number | null;
  latest: Reading | null;
}

/** Device sampling is every 15 min; a phone only sees data after a sync, so "stale" means no new reading for 2 days. */
export function plantStatus(plant: Plant, deviceId: string | undefined, rows: Reading[], cal: Calibration | undefined, now = Date.now()): PlantStatus {
  if (!deviceId) return { state: "no-device", label: "بلا جهاز", detail: "اربط جهاز نبتة من صفحة الجهاز", moisture: null, latest: null };
  const latest = [...rows].reverse().find(r => r.quality !== "invalid") ?? null;
  if (!latest) return { state: "no-data", label: "لا قراءات", detail: "زامن الجهاز لتصل أول قراءة", moisture: null, latest: null };
  const moisture = moistureOf(latest, cal);
  if (!cal || moisture === null) return { state: "uncalibrated", label: "تحتاج معايرة", detail: "الرطوبة لا تُحسب قبل المعايرة", moisture: null, latest };
  const t = latest.timestampMs ?? latest.receivedAt;
  if (now - t > 2 * 24 * 3600e3) return { state: "stale", label: "قراءة قديمة", detail: `آخر قراءة ${fmtAge(t, now)}`, moisture, latest };
  if (plant.thresholdPercent === undefined) return { state: "no-threshold", label: "حد الري غير محدد", detail: "حدده بعد أسبوعين من المتابعة", moisture, latest };
  if (moisture < plant.thresholdPercent) return { state: "needs-water", label: "تحتاج ري", detail: `أقل من حد الري ${fmtNumber(plant.thresholdPercent)}%`, moisture, latest };
  return { state: "ok", label: "الرطوبة جيدة", detail: `فوق حد الري ${fmtNumber(plant.thresholdPercent)}%`, moisture, latest };
}

export function batteryLabel(mv: number | null): { text: string; low: boolean } {
  if (mv === null) return { text: "غير مقاسة", low: false };
  // Rough LiPo guide; the device itself flags < 3.6 V and stops below 3.4 V (annex section 4).
  const pct = Math.max(0, Math.min(100, ((mv - 3400) / (4150 - 3400)) * 100));
  return { text: `${fmtNumber(mv / 1000, 2)} ف (≈ ${fmtNumber(Math.round(pct / 5) * 5)}%)`, low: mv < 3600 };
}

export function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
