// Account sync: pull what changed in the account, merge into IndexedDB, push what changed here.
// The Remote is Firebase in the app and an in-memory fake in tests.
import type { Calibration, Plant, Reading, SyncState } from "../types";
import {
  applyRemote, getReadingRange, getSettingRecord, listAllReadings, listCalibrations, listPlants,
  listSettings, listSyncStates, putSetting, getSetting
} from "../db";
import {
  CHUNK, chunkId, decodeReading, encodeReading, isDemoDevice, mergeSyncStates, sameSyncState,
  type CalibrationDoc, type CloudDoc, type LinkDoc, type PlantDoc, type ReadingRow
} from "./merge";

export interface ChunkDoc { deviceId: string; bootId: number; rows: ReadingRow[] }

export interface Remote {
  /** Documents changed after `since` (server time, ms); null = everything. */
  pull(since: number | null): Promise<{ docs: CloudDoc[]; maxServerMs: number | null }>;
  put(docs: CloudDoc[]): Promise<void>;
  /** Adds rows to a reading chunk without losing rows another phone wrote. */
  mergeChunk(id: string, chunk: ChunkDoc): Promise<void>;
  /** Merges a device sync state with the stored one (furthest cursors, all gaps). */
  mergeSyncState(state: SyncState): Promise<void>;
}

export interface SyncResult { pulled: number; pushed: number; changedLocal: boolean }

const LAST_PULL = "cloud:lastPull";
const LAST_PUSH = "cloud:lastPush";

async function tombTime(col: string, id: string): Promise<number> {
  return (await getSetting<number>(`tomb:${col}:${id}`)) ?? 0;
}

export async function runSync(remote: Remote, now = Date.now()): Promise<SyncResult> {
  const lastPull = (await getSetting<number>(LAST_PULL)) ?? null;
  const lastPush = (await getSetting<number>(LAST_PUSH)) ?? 0;

  // ---------------------------------------------------------------- pull
  const { docs, maxServerMs } = await remote.pull(lastPull);
  const pulledT = new Map<string, number>();
  const pulledChunkRows = new Map<string, number>();
  const statesMatchingRemote = new Set<string>();
  const plants = new Map((await listPlants()).map(p => [p.id, p]));
  const cals = new Map((await listCalibrations()).map(c => [c.plantId, c]));
  const states = new Map((await listSyncStates()).map(s => [s.deviceId, s]));
  const ops: Parameters<typeof applyRemote>[0] = { plants: [], deletePlants: [], calibrations: [], deleteCalibrations: [], links: [], deleteLinks: [], syncStates: [], readings: [] };

  for (const d of docs) {
    if (d.col === "plants") {
      const doc = d.data as unknown as PlantDoc;
      const localT = Math.max(plants.get(d.id)?.updatedAt ?? 0, await tombTime("plants", d.id));
      pulledT.set(`plants/${d.id}`, doc.t);
      if (doc.t > localT) doc.plant ? ops.plants!.push(doc.plant) : ops.deletePlants!.push(d.id);
    } else if (d.col === "calibrations") {
      const doc = d.data as unknown as CalibrationDoc;
      const localT = Math.max(cals.get(d.id)?.calibratedAt ?? 0, await tombTime("calibrations", d.id));
      pulledT.set(`calibrations/${d.id}`, doc.t);
      if (doc.t > localT) doc.calibration ? ops.calibrations!.push(doc.calibration) : ops.deleteCalibrations!.push(d.id);
    } else if (d.col === "links") {
      const doc = d.data as unknown as LinkDoc;
      const rec = await getSettingRecord(`device:${d.id}`);
      const localT = Math.max(rec?.updatedAt ?? 0, await tombTime("links", d.id));
      pulledT.set(`links/${d.id}`, doc.t);
      if (doc.t > localT) doc.deviceId ? ops.links!.push({ plantId: d.id, deviceId: doc.deviceId, t: doc.t }) : ops.deleteLinks!.push(d.id);
    } else if (d.col === "syncStates") {
      const remoteState = d.data as unknown as SyncState;
      const local = states.get(d.id);
      const merged = mergeSyncStates(local, remoteState)!;
      if (sameSyncState(merged, remoteState)) statesMatchingRemote.add(d.id);
      if (!sameSyncState(local, merged)) ops.syncStates!.push(merged);
    } else if (d.col === "chunks") {
      const c = d.data as unknown as ChunkDoc;
      pulledChunkRows.set(d.id, c.rows.length);
      for (const row of c.rows) ops.readings!.push(decodeReading(c.deviceId, c.bootId, row));
    }
  }
  const changedLocal = Object.values(ops).some(a => (a as unknown[]).length > 0);
  if (changedLocal) await applyRemote(ops);
  if (maxServerMs !== null && maxServerMs > (lastPull ?? 0)) await putSetting(LAST_PULL, maxServerMs);

  // ---------------------------------------------------------------- push
  const out: CloudDoc[] = [];
  const changedSince = (t: number, key: string) => t > lastPush && pulledT.get(key) !== t;

  for (const p of await listPlants()) {
    if (changedSince(p.updatedAt, `plants/${p.id}`)) out.push({ col: "plants", id: p.id, data: { plant: p, t: p.updatedAt } satisfies PlantDoc as never });
  }
  for (const c of await listCalibrations()) {
    if (changedSince(c.calibratedAt, `calibrations/${c.plantId}`)) out.push({ col: "calibrations", id: c.plantId, data: { calibration: c, t: c.calibratedAt } satisfies CalibrationDoc as never });
  }
  for (const s of await listSettings("device:")) {
    const deviceId = String(s.value), plantId = s.key.slice(7);
    if (!isDemoDevice(deviceId) && changedSince(s.updatedAt, `links/${plantId}`)) out.push({ col: "links", id: plantId, data: { deviceId, t: s.updatedAt } satisfies LinkDoc as never });
  }
  for (const t of await listSettings("tomb:")) {
    const [, col, id] = t.key.split(":");
    const time = Number(t.value);
    if (!id || !changedSince(time, `${col}/${id}`)) continue;
    if (col === "plants") out.push({ col: "plants", id, data: { plant: null, t: time } satisfies PlantDoc as never });
    if (col === "calibrations") out.push({ col: "calibrations", id, data: { calibration: null, t: time } satisfies CalibrationDoc as never });
    if (col === "links") out.push({ col: "links", id, data: { deviceId: null, t: time } satisfies LinkDoc as never });
  }
  if (out.length) await remote.put(out);

  let pushed = out.length;
  for (const s of await listSyncStates()) {
    if (isDemoDevice(s.deviceId) || statesMatchingRemote.has(s.deviceId)) continue;
    if (s.updatedAt > lastPush || docs.some(d => d.col === "syncStates" && d.id === s.deviceId)) { await remote.mergeSyncState(s); pushed++; }
  }

  // Reading chunks touched since the last push (readings received on this phone or pulled ones not yet merged up).
  const touched = new Map<string, { deviceId: string; bootId: number; base: number }>();
  for (const r of await listAllReadings()) {
    if (r.receivedAt <= lastPush || r.source === "demo" || isDemoDevice(r.deviceId)) continue;
    const id = chunkId(r.deviceId, r.bootId, r.sequence);
    if (!touched.has(id)) touched.set(id, { deviceId: r.deviceId, bootId: r.bootId, base: Math.floor(r.sequence / CHUNK) * CHUNK });
  }
  for (const [id, c] of touched) {
    const rows = (await getReadingRange(c.deviceId, c.bootId, c.base, c.base + CHUNK - 1)).map(encodeReading);
    if ((pulledChunkRows.get(id) ?? -1) >= rows.length) continue;     // the account already has all of them
    await remote.mergeChunk(id, { deviceId: c.deviceId, bootId: c.bootId, rows });
    pushed++;
  }
  await putSetting(LAST_PUSH, now);
  return { pulled: docs.length, pushed, changedLocal };
}

export type { Plant, Calibration, Reading };
