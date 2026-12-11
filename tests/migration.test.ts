// IndexedDB v1 -> v2 upgrade. No v1 build was ever deployed (Ali, 2026-12-11),
// but the upgrade path exists in db.ts, so it must not lose or block data.
import { beforeEach, describe, expect, it } from "vitest";
import { countReadings, deleteNabtaDatabase, getReadings, listPlants, openNabtaDatabase } from "../src/db";

function openV1(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("nabta-local", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("plants", { keyPath: "id" });
      db.createObjectStore("calibrations", { keyPath: "plantId" });
      const r = db.createObjectStore("readings", { autoIncrement: true });
      r.createIndex("byDevice", "deviceId");
      db.createObjectStore("syncState", { keyPath: "deviceId" });
      db.createObjectStore("settings", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function put(db: IDBDatabase, store: string, value: unknown) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

beforeEach(async () => { await deleteNabtaDatabase(); });

describe("IndexedDB migration v1 -> v2", () => {
  it("copies v1 readings into readingsV2 with bootId 0 and keeps plants", async () => {
    const v1 = await openV1();
    await put(v1, "plants", { id: "lemon", name: "ليمون", createdAt: 1, updatedAt: 1 });
    for (let s = 0; s < 3; s++) {
      await put(v1, "readings", { deviceId: "DEMO-1", sequence: s, timestampMs: s, moisturePercent: null,
        sensorMv: 1200, batteryMv: null, rawAdc: 1, source: "demo", receivedAt: 1, quality: "uncalibrated" });
    }
    await put(v1, "readings", { note: "row without a key" });
    v1.close();

    expect(await countReadings("DEMO-1")).toBe(3);
    expect((await getReadings("DEMO-1")).map(r => [r.bootId, r.sequence])).toEqual([[0, 0], [0, 1], [0, 2]]);
    expect((await listPlants()).map(p => p.id)).toEqual(["lemon"]);

    // The old store is kept (nothing deleted), including the row that could not be copied.
    const db = await openNabtaDatabase();
    expect(db.version).toBe(2);
    const n = await new Promise<number>((resolve) => {
      const req = db.transaction("readings").objectStore("readings").count();
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    expect(n).toBe(4);
  });

  it("opening an existing v2 database twice changes nothing", async () => {
    (await openNabtaDatabase()).close();
    const db = await openNabtaDatabase();
    expect([...db.objectStoreNames].sort()).toEqual(["calibrations", "plants", "readingsV2", "settings", "syncState"]);
    db.close();
  });
});
