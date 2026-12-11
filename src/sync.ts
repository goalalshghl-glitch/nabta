import type { Calibration, Reading, SyncGap, SyncState } from "./types";
import { calculateMoisture } from "./calibration";
import { getCalibration, getSyncState, saveReadingsWithSyncState, saveSyncState } from "./db";
import {
  PROTOCOL_MAJOR, PROTOCOL_MIN_MINOR, compareRecordCursor, toStoredReading, validateDeviceRecord,
  type Cursor, type DeviceInfo, type DeviceRecord, type TransportSource
} from "./protocol";

/** One page as delivered by a transport, already integrity-checked (frame numbers, count, CRC). */
export interface DevicePage {
  records: DeviceRecord[];
  /** The device has more records after this page. */
  more?: boolean;
  /** Oldest record the device still holds; null when unknown or the log is empty. */
  oldest: Cursor | null;
}

export interface NabtaTransport {
  getInfo(): Promise<DeviceInfo>;
  getPage(after: Cursor | null, limit: number): Promise<DevicePage>;
  acknowledge(cursor: Cursor): Promise<void>;
  setTime?(unixSec: number): Promise<void>;
}

/** The device reports a lower session counter than already stored: it was re-flashed or reset. */
export class DeviceResetError extends Error {
  constructor(public readonly deviceId: string, public readonly seen: number, public readonly reported: number) {
    super(`Device ${deviceId} reports bootId ${reported}, lower than ${seen} already stored. ` +
      "Syncing would overwrite stored readings with the same identity; sync refused.");
    this.name = "DeviceResetError";
  }
}

// ------------------------------------------------------------- planning
export interface CursorPlan {
  contiguous: Cursor | null;
  received: Cursor | null;
  gaps: Omit<SyncGap, "detectedAt">[];
}

function isNext(prev: Cursor | null, k: Cursor): boolean {
  if (!prev) return k.sequence === 0;
  return (k.bootId === prev.bootId && k.sequence === prev.sequence + 1) ||
    (k.bootId > prev.bootId && k.sequence === 0);
}

/**
 * Pure cursor logic. `keys` must be sorted. The receive cursor always moves to
 * the newest record, so a hole never makes the phone re-read the same page.
 * The contiguous (ACK) cursor stops at the first unexplained hole. A hole that
 * ends at the device's oldest record means the device log was full and dropped
 * those records: it is reported but does not hold the ACK cursor back.
 */
export function planCursor(
  state: { contiguous: Cursor | null; received: Cursor | null },
  keys: Cursor[],
  oldest: Cursor | null
): CursorPlan {
  let { contiguous, received } = state;
  let blocked = received !== null &&
    (contiguous === null || compareRecordCursor(contiguous, received) !== 0);
  const gaps: CursorPlan["gaps"] = [];
  for (const k of keys) {
    if (received && compareRecordCursor(k, received) <= 0) continue;
    if (!isNext(received, k)) {
      const overwrittenOnDevice = oldest !== null && compareRecordCursor(k, oldest) <= 0;
      gaps.push({
        afterBootId: received?.bootId ?? null, afterSequence: received?.sequence ?? null,
        nextBootId: k.bootId, nextSequence: k.sequence, overwrittenOnDevice
      });
      if (!overwrittenOnDevice) blocked = true;
    }
    received = { bootId: k.bootId, sequence: k.sequence };
    if (!blocked) contiguous = received;
  }
  return { contiguous, received, gaps };
}

// ------------------------------------------------------------- ingestion
export interface IngestResult {
  received: number;          // records newer than the previous receive cursor
  stored: number;            // records written (re-deliveries are rewritten idempotently)
  contiguous: Cursor | null;
  receivedCursor: Cursor | null;
  gaps: SyncGap[];
  state: SyncState;
}

function applyCalibration(reading: Reading, calibration?: Calibration): Reading {
  if (reading.quality === "invalid") return { ...reading, moisturePercent: null };
  if (!calibration) return { ...reading, moisturePercent: null, quality: "uncalibrated" };
  const result = calculateMoisture(reading.sensorMv, calibration.vDryMv, calibration.vWetMv);
  if (result.status !== "valid") return { ...reading, moisturePercent: null, quality: "invalid" };
  return { ...reading, moisturePercent: result.moisturePercent, quality: "valid" };
}

function emptyState(deviceId: string): SyncState {
  return {
    deviceId, lastContiguousBootId: null, lastContiguousSequence: null,
    lastReceivedBootId: null, lastReceivedSequence: null,
    lastAckedBootId: null, lastAckedSequence: null,
    highestBootId: 0, gaps: [], lastSyncAt: null, updatedAt: 0
  };
}

const cursorOf = (b: number | null, s: number | null): Cursor | null =>
  b === null || s === null ? null : { bootId: b, sequence: s };

/** Validates and stores one page together with the new cursors, in one transaction. */
export async function ingestPage(
  deviceId: string,
  page: DevicePage,
  source: TransportSource,
  plantId: string,
  now = Date.now()
): Promise<IngestResult> {
  const records = page.records.map(validateDeviceRecord).sort(compareRecordCursor);
  for (let i = 1; i < records.length; i++) {
    if (compareRecordCursor(records[i - 1]!, records[i]!) === 0) throw new Error("Page contains the same record twice");
  }
  const old = (await getSyncState(deviceId)) ?? emptyState(deviceId);
  const prevReceived = cursorOf(old.lastReceivedBootId, old.lastReceivedSequence);
  const plan = planCursor(
    { contiguous: cursorOf(old.lastContiguousBootId, old.lastContiguousSequence), received: prevReceived },
    records, page.oldest
  );
  const calibration = await getCalibration(plantId);
  const stored = records.map(r => applyCalibration(toStoredReading(deviceId, r, source, now), calibration));
  const newGaps: SyncGap[] = plan.gaps.map(g => ({ ...g, detectedAt: now }));
  const highest = records.reduce((m, r) => Math.max(m, r.bootId), old.highestBootId);
  const state: SyncState = {
    ...old,
    lastContiguousBootId: plan.contiguous?.bootId ?? null,
    lastContiguousSequence: plan.contiguous?.sequence ?? null,
    lastReceivedBootId: plan.received?.bootId ?? null,
    lastReceivedSequence: plan.received?.sequence ?? null,
    highestBootId: highest,
    gaps: [...old.gaps, ...newGaps].slice(-50),
    lastSyncAt: now,
    updatedAt: now
  };
  await saveReadingsWithSyncState(stored, state);
  const received = prevReceived
    ? records.filter(r => compareRecordCursor(r, prevReceived) > 0).length
    : records.length;
  return { received, stored: stored.length, contiguous: plan.contiguous, receivedCursor: plan.received, gaps: newGaps, state };
}

// ------------------------------------------------------------ full sync
export interface SyncOptions {
  pageSize?: number;
  maxPages?: number;
  /** Clock source for SET_TIME; return null to skip setting the device clock. */
  nowSec?: () => number | null;
  /** Called after each page is saved (for progress display). */
  onPage?: (progress: { pages: number; received: number }) => void;
}

export interface SyncResult {
  deviceId: string;
  info: DeviceInfo;
  received: number;
  pages: number;
  gaps: SyncGap[];
  acknowledged: Cursor | null;
  /** Message of a failed ACK. Data and cursors are already saved; the next sync re-sends the ACK. */
  ackError: string | null;
  timeSet: boolean;
}

/**
 * Pulls everything after the receive cursor, page by page. For each page:
 * validate → save readings + cursors atomically → only then ACK.
 */
export async function syncDevice(
  transport: NabtaTransport,
  source: TransportSource,
  plantId: string,
  options: SyncOptions = {}
): Promise<SyncResult> {
  const pageSize = options.pageSize ?? 200;
  const maxPages = options.maxPages ?? 200;
  const info = await transport.getInfo();
  if (info.protocolMajor !== PROTOCOL_MAJOR || info.protocolMinor < PROTOCOL_MIN_MINOR) {
    throw new Error(`Unsupported NABTA protocol version ${info.protocolMajor}.${info.protocolMinor}`);
  }
  if (!/^NBTA-[0-9A-F]{8}$/.test(info.deviceId)) throw new Error("Invalid device information");
  const deviceId = info.deviceId;
  const before = await getSyncState(deviceId);
  if (before && info.bootId < before.highestBootId) {
    throw new DeviceResetError(deviceId, before.highestBootId, info.bootId);
  }

  let timeSet = false;
  const now = (options.nowSec ?? (() => Math.floor(Date.now() / 1000)))();
  if (transport.setTime && now !== null) {
    await transport.setTime(now);
    timeSet = true;
  }

  const result: SyncResult = {
    deviceId, info, received: 0, pages: 0, gaps: [], acknowledged: null, ackError: null, timeSet
  };
  let state = before;
  while (result.pages < maxPages) {
    const after = state ? cursorOf(state.lastReceivedBootId, state.lastReceivedSequence) : null;
    const page = await transport.getPage(after, pageSize);
    result.pages++;
    if (page.records.length > pageSize) throw new Error("Device returned more records than requested");
    if (page.records.length > 0) {
      const ingest = await ingestPage(deviceId, page, source, plantId);
      state = ingest.state;
      result.received += ingest.received;
      result.gaps.push(...ingest.gaps);
    }
    options.onPage?.({ pages: result.pages, received: result.received });
    // ACK after the transaction above completed. Also re-sends an ACK that failed last time.
    const contiguous = state ? cursorOf(state.lastContiguousBootId, state.lastContiguousSequence) : null;
    const acked = state ? cursorOf(state.lastAckedBootId, state.lastAckedSequence) : null;
    if (state && contiguous && (!acked || compareRecordCursor(contiguous, acked) !== 0)) {
      try {
        await transport.acknowledge(contiguous);
        result.acknowledged = contiguous;
        state = { ...state, lastAckedBootId: contiguous.bootId, lastAckedSequence: contiguous.sequence, updatedAt: Date.now() };
        await saveSyncState(state);
      } catch (e) {
        result.ackError = e instanceof Error ? e.message : String(e);
        break;
      }
    }
    if (!page.more || page.records.length === 0) break;
  }
  return result;
}
