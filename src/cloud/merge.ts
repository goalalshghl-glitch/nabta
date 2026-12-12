// Pure merge rules for account sync. No Firebase or IndexedDB here, so it can be unit-tested.
import type { Calibration, Plant, Reading, SyncGap, SyncState } from "../types";

/** One stored object in the account. `t` is the client-side change time used for last-writer-wins. */
export type CloudCollection = "plants" | "calibrations" | "links" | "syncStates" | "chunks";
export interface CloudDoc { col: CloudCollection; id: string; data: Record<string, unknown> }

export interface PlantDoc { plant: Plant | null; t: number }              // null = deleted
export interface CalibrationDoc { calibration: Calibration | null; t: number }
export interface LinkDoc { deviceId: string | null; t: number }          // null = unlinked

/** Readings are stored in chunks of up to CHUNK readings of one device and boot. */
export const CHUNK = 500;
export function chunkId(deviceId: string, bootId: number, sequence: number): string {
  return `${deviceId}~${bootId}~${Math.floor(sequence / CHUNK)}`;
}

/** Compact row: [seq, timestampMs, sensorMv, batteryMv, rawAdc, flags, source, receivedAt, quality, moisture]. */
export type ReadingRow = [number, number | null, number, number | null, number, number, 0 | 1, number, 0 | 1 | 2, number | null];
const SOURCES = ["ble", "wifi"] as const;
const QUALITY = ["valid", "invalid", "uncalibrated"] as const;

export function encodeReading(r: Reading): ReadingRow {
  return [r.sequence, r.timestampMs, r.sensorMv, r.batteryMv, r.rawAdc, r.flags ?? 0, r.source === "wifi" ? 1 : 0,
    r.receivedAt, QUALITY.indexOf(r.quality) as 0 | 1 | 2, r.moisturePercent];
}

export function decodeReading(deviceId: string, bootId: number, row: ReadingRow): Reading {
  const [sequence, timestampMs, sensorMv, batteryMv, rawAdc, flags, src, receivedAt, q, moisturePercent] = row;
  return { deviceId, bootId, sequence, timestampMs, sensorMv, batteryMv, rawAdc, flags, source: SOURCES[src] ?? "ble",
    receivedAt, quality: QUALITY[q] ?? "uncalibrated", moisturePercent };
}

/** Union of two row lists by sequence. Readings never change once recorded; the first copy wins. */
export function unionRows(a: ReadingRow[], b: ReadingRow[]): ReadingRow[] {
  const bySeq = new Map<number, ReadingRow>();
  for (const r of a) bySeq.set(r[0], r);
  for (const r of b) if (!bySeq.has(r[0])) bySeq.set(r[0], r);
  return [...bySeq.values()].sort((x, y) => x[0] - y[0]);
}

/** Last writer wins; ties keep the local copy. */
export function newer<T extends { t: number }>(local: T | undefined, remote: T | undefined): "local" | "remote" | "same" {
  if (!local && !remote) return "same";
  if (!local) return "remote";
  if (!remote) return "local";
  if (remote.t > local.t) return "remote";
  if (local.t > remote.t) return "local";
  return "same";
}

function cursorKey(boot: number | null, seq: number | null): number {
  return boot === null || seq === null ? -1 : boot * 65536 + seq;
}

/**
 * Two phones may sync the same device. The merged state keeps the furthest cursors and
 * every gap, so neither phone asks the device for readings the other already confirmed.
 */
export function mergeSyncStates(a: SyncState | undefined, b: SyncState | undefined): SyncState | undefined {
  if (!a) return b;
  if (!b) return a;
  const pick = <K extends "Contiguous" | "Received" | "Acked">(k: K) => {
    const ka = cursorKey(a[`last${k}BootId`], a[`last${k}Sequence`]);
    const kb = cursorKey(b[`last${k}BootId`], b[`last${k}Sequence`]);
    const src = kb > ka ? b : a;
    return { boot: src[`last${k}BootId`], seq: src[`last${k}Sequence`] };
  };
  const c = pick("Contiguous"), r = pick("Received"), k = pick("Acked");
  const gaps = new Map<string, SyncGap>();
  for (const g of [...a.gaps, ...b.gaps]) gaps.set(`${g.nextBootId}:${g.nextSequence}`, g);
  return {
    deviceId: a.deviceId,
    lastContiguousBootId: c.boot, lastContiguousSequence: c.seq,
    lastReceivedBootId: r.boot, lastReceivedSequence: r.seq,
    lastAckedBootId: k.boot, lastAckedSequence: k.seq,
    highestBootId: Math.max(a.highestBootId, b.highestBootId),
    gaps: [...gaps.values()].sort((x, y) => cursorKey(x.nextBootId, x.nextSequence) - cursorKey(y.nextBootId, y.nextSequence)),
    lastSyncAt: Math.max(a.lastSyncAt ?? 0, b.lastSyncAt ?? 0) || null,
    updatedAt: Math.max(a.updatedAt, b.updatedAt)
  };
}

export function sameSyncState(a: SyncState | undefined, b: SyncState | undefined): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 });
}

/** Demo data stays on the phone that created it. */
export const isDemoDevice = (deviceId: string) => deviceId.startsWith("DEMO-");
