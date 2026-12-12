import { beforeEach, describe, expect, it } from "vitest";
import { runSync, type ChunkDoc, type Remote } from "../src/cloud/engine";
import { mergeSyncStates, unionRows, type CloudDoc, type ReadingRow } from "../src/cloud/merge";
import {
  clearAllLocalData, deletePlant, getCalibration, getReadings, getSetting, getSyncState, linkDevice, listPlants,
  putPlant, saveCalibration, saveReadingsWithSyncState
} from "../src/db";
import type { Reading, SyncState } from "../src/types";

/** In-memory stand-in for Firestore: same merge semantics, with a server clock. */
class FakeRemote implements Remote {
  clock = 1000;
  store = new Map<string, { col: CloudDoc["col"]; data: Record<string, unknown>; u: number }>();
  async pull(since: number | null) {
    const docs: CloudDoc[] = []; let max: number | null = null;
    for (const [key, v] of this.store) if (since === null || v.u > since) {
      docs.push({ col: v.col, id: key.split("/")[1]!, data: structuredClone(v.data) });
      max = Math.max(max ?? 0, v.u);
    }
    return { docs, maxServerMs: max };
  }
  async put(list: CloudDoc[]) { for (const d of list) this.store.set(`${d.col}/${d.id}`, { col: d.col, data: structuredClone(d.data), u: ++this.clock }); }
  async mergeChunk(id: string, c: ChunkDoc) {
    const old = (this.store.get(`chunks/${id}`)?.data as unknown as ChunkDoc | undefined)?.rows ?? [];
    this.store.set(`chunks/${id}`, { col: "chunks", data: { ...c, rows: unionRows(old, c.rows) } as never, u: ++this.clock });
  }
  async mergeSyncState(s: SyncState) {
    const old = this.store.get(`syncStates/${s.deviceId}`)?.data as unknown as SyncState | undefined;
    this.store.set(`syncStates/${s.deviceId}`, { col: "syncStates", data: mergeSyncStates(old, s) as never, u: ++this.clock });
  }
}

function reading(seq: number, receivedAt: number): Reading {
  return { deviceId: "NABTA-A1", bootId: 2, sequence: seq, timestampMs: 1_700_000_000_000 + seq * 900_000, moisturePercent: null,
    sensorMv: 1500 + seq, batteryMv: 3900, rawAdc: 2000, flags: 0, source: "ble", receivedAt, quality: "uncalibrated" };
}
function state(seq: number, t: number): SyncState {
  return { deviceId: "NABTA-A1", lastContiguousBootId: 2, lastContiguousSequence: seq, lastReceivedBootId: 2, lastReceivedSequence: seq,
    lastAckedBootId: 2, lastAckedSequence: seq, highestBootId: 2, gaps: [], lastSyncAt: t, updatedAt: t };
}

/** Each "phone" is the same IndexedDB emptied and refilled from a snapshot, so two phones can be simulated in turn. */
async function asPhone<T>(snap: { data?: unknown }, fn: () => Promise<T>): Promise<T> {
  await clearAllLocalData();
  if (snap.data) await restore(snap.data as Snapshot);
  const out = await fn();
  snap.data = await snapshot();
  return out;
}
type Snapshot = { plants: unknown[]; cals: unknown[]; readings: Reading[]; settings: [string, unknown, number][]; states: SyncState[] };
async function snapshot(): Promise<Snapshot> {
  const db = await import("../src/db");
  const settings = (await db.listSettings("")).map(s => [s.key, s.value, s.updatedAt] as [string, unknown, number]);
  return { plants: await db.listPlants(), cals: await db.listCalibrations(), readings: await db.listAllReadings(), settings, states: await db.listSyncStates() };
}
async function restore(s: Snapshot) {
  const db = await import("../src/db");
  await db.applyRemote({ plants: s.plants as never, calibrations: s.cals as never, readings: s.readings, syncStates: s.states });
  const idb = await db.openNabtaDatabase();
  const tx = idb.transaction("settings", "readwrite");
  for (const [key, value, updatedAt] of s.settings) tx.objectStore("settings").put({ key, value, updatedAt });
  await new Promise(r => { tx.oncomplete = r; });
  idb.close();
}

describe("account sync", () => {
  let remote: FakeRemote;
  const phoneA = {}, phoneB = {};
  beforeEach(async () => { remote = new FakeRemote(); (phoneA as { data?: unknown }).data = undefined; (phoneB as { data?: unknown }).data = undefined; await clearAllLocalData(); });

  it("a plant, its calibration, device link and readings made on one phone appear on another", async () => {
    await asPhone(phoneA, async () => {
      await putPlant({ id: "p1", name: "ليمون", createdAt: 10, updatedAt: 10 });
      await saveCalibration({ plantId: "p1", vDryMv: 1800, vWetMv: 1200, calibratedAt: 20, version: 1 });
      await linkDevice("p1", "NABTA-A1");
      await saveReadingsWithSyncState([reading(0, 30), reading(1, 30), reading(600, 30)], state(600, 30));
      const r = await runSync(remote, 40);
      expect(r.pushed).toBeGreaterThanOrEqual(5);
    });
    await asPhone(phoneB, async () => {
      await runSync(remote, 50);
      expect((await listPlants()).map(p => p.name)).toEqual(["ليمون"]);
      expect((await getCalibration("p1"))?.vDryMv).toBe(1800);
      expect(await getSetting("device:p1")).toBe("NABTA-A1");
      expect((await getReadings("NABTA-A1")).map(r => r.sequence)).toEqual([0, 1, 600]);
      expect((await getSyncState("NABTA-A1"))?.lastAckedSequence).toBe(600);
    });
  });

  it("readings synced from the device on two phones are merged, not overwritten", async () => {
    await asPhone(phoneA, async () => { await saveReadingsWithSyncState([reading(0, 30), reading(1, 30)], state(1, 30)); await runSync(remote, 40); });
    await asPhone(phoneB, async () => { await saveReadingsWithSyncState([reading(2, 45)], state(2, 45)); await runSync(remote, 50); });
    await asPhone(phoneA, async () => {
      await runSync(remote, 60);
      expect((await getReadings("NABTA-A1")).map(r => r.sequence)).toEqual([0, 1, 2]);
      expect((await getSyncState("NABTA-A1"))?.lastContiguousSequence).toBe(2);
    });
    const chunk = remote.store.get("chunks/NABTA-A1~2~0")!.data as unknown as { rows: ReadingRow[] };
    expect(chunk.rows.map(r => r[0])).toEqual([0, 1, 2]);
  });

  it("a deletion on one phone removes the plant on the other; the newest edit wins", async () => {
    await asPhone(phoneA, async () => { await putPlant({ id: "p1", name: "أ", createdAt: 1, updatedAt: 1 }); await runSync(remote, 5); });
    await asPhone(phoneB, async () => {
      await runSync(remote, 6);
      await putPlant({ id: "p1", name: "ب", createdAt: 1, updatedAt: 7 });
      await runSync(remote, 8);
    });
    await asPhone(phoneA, async () => {
      await runSync(remote, 9);
      expect((await listPlants())[0]?.name).toBe("ب");
      await deletePlant("p1");
      await runSync(remote, Date.now());
    });
    await asPhone(phoneB, async () => { await runSync(remote, Date.now()); expect(await listPlants()).toEqual([]); });
  });

  it("demo data is never uploaded", async () => {
    await asPhone(phoneA, async () => {
      await putPlant({ id: "p1", name: "x", createdAt: 1, updatedAt: 1 });
      await linkDevice("p1", "DEMO-P1");
      await saveReadingsWithSyncState([{ ...reading(0, 30), deviceId: "DEMO-P1", source: "demo" }], { ...state(0, 30), deviceId: "DEMO-P1" });
      await runSync(remote, 40);
    });
    expect([...remote.store.keys()].filter(k => k.includes("DEMO") || k.startsWith("links/"))).toEqual([]);
  });

  it("a second sync with nothing new pushes nothing", async () => {
    await asPhone(phoneA, async () => {
      await putPlant({ id: "p1", name: "x", createdAt: 1, updatedAt: 1 });
      await runSync(remote, 10);
      expect((await runSync(remote, 20)).pushed).toBe(0);
    });
  });
});
