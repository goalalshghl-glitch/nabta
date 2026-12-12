import type { AppSetting, Calibration, NabtaDatabase, Plant, Reading, SyncState } from "./types";

const DB_NAME = "nabta-local";
const DB_VERSION = 2;

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

export function openNabtaDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable in this browser context"));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const oldVersion = (event as IDBVersionChangeEvent).oldVersion;
      const db = request.result;

      if (!db.objectStoreNames.contains("plants")) {
        const store = db.createObjectStore("plants", { keyPath: "id" });
        store.createIndex("byUpdatedAt", "updatedAt");
      }

      if (!db.objectStoreNames.contains("calibrations")) {
        db.createObjectStore("calibrations", { keyPath: "plantId" });
      }

      if (!db.objectStoreNames.contains("readingsV2")) {
        const store = db.createObjectStore("readingsV2", {
          keyPath: ["deviceId", "bootId", "sequence"]
        });
        store.createIndex("byDevice", "deviceId");
      }

      // Copy v1 records into the collision-safe v2 store under bootId 0.
      if (oldVersion === 1 && db.objectStoreNames.contains("readings")) {
        const tx = request.transaction!;
        const oldStore = tx.objectStore("readings");
        const newStore = tx.objectStore("readingsV2");
        const cursorRequest = oldStore.openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          const row = cursor.value as Record<string, unknown>;
          // A row without a usable key would make put() throw and abort the
          // whole upgrade (the app would no longer open). Such a row is left
          // in the old store, which is kept, instead of being lost.
          if (typeof row.deviceId === "string" && row.deviceId &&
              Number.isInteger(row.sequence)) {
            newStore.put({ ...row, bootId: 0 });
          }
          cursor.continue();
        };
      }

      if (!db.objectStoreNames.contains("syncState")) {
        db.createObjectStore("syncState", { keyPath: "deviceId" });
      }

      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open NABTA database"));
    request.onblocked = () => reject(new Error("Database upgrade blocked by another open NABTA tab"));
  });
}

export async function putPlant(plant: Plant): Promise<void> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("plants", "readwrite");
    tx.objectStore("plants").put(plant);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function listPlants(): Promise<Plant[]> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("plants", "readonly");
    const result = await requestResult(tx.objectStore("plants").getAll());
    await transactionDone(tx);
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  } finally {
    db.close();
  }
}

export async function saveCalibration(calibration: Calibration): Promise<void> {
  if (!Number.isFinite(calibration.vDryMv) || !Number.isFinite(calibration.vWetMv)) {
    throw new Error("Calibration values must be finite numbers");
  }
  if (calibration.vDryMv - calibration.vWetMv < 300) {
    throw new Error("Invalid calibration: V_dry must exceed V_wet by at least 300mV");
  }

  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("calibrations", "readwrite");
    tx.objectStore("calibrations").put(calibration);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function getCalibration(plantId: string): Promise<Calibration | undefined> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("calibrations", "readonly");
    const result = await requestResult(tx.objectStore("calibrations").get(plantId));
    await transactionDone(tx);
    return result;
  } finally {
    db.close();
  }
}

function assertReadings(readings: Reading[]): void {
  for (const reading of readings) {
    if (!reading.deviceId || !Number.isInteger(reading.bootId) ||
        reading.bootId < 0 || reading.bootId > 0xffffffff ||
        !Number.isInteger(reading.sequence) || reading.sequence < 0 || reading.sequence > 65535) {
      throw new Error("Reading has an invalid deviceId or 16-bit sequence number");
    }
    if (!Number.isFinite(reading.sensorMv) || !Number.isFinite(reading.rawAdc)) {
      throw new Error("Reading contains invalid sensor values");
    }
    if (reading.moisturePercent !== null &&
        (!Number.isFinite(reading.moisturePercent) ||
         reading.moisturePercent < 0 || reading.moisturePercent > 100)) {
      throw new Error("Moisture percentage must be between 0 and 100, or null");
    }
  }
}

/** A stored reading and an incoming one share (deviceId, bootId, sequence) but differ in content. */
export class RecordConflictError extends Error {
  constructor(public readonly key: [string, number, number]) {
    super(`A different reading already exists for ${key.join("/")}; the device was probably reset or re-flashed. Nothing was saved.`);
    this.name = "RecordConflictError";
  }
}

/** Fields the device fixed when it took the reading. Calibration-derived fields are excluded. */
function sameDeviceContent(a: Reading, b: Reading): boolean {
  return a.timestampMs === b.timestampMs && a.sensorMv === b.sensorMv && a.batteryMv === b.batteryMv &&
    a.rawAdc === b.rawAdc && (a.flags ?? 0) === (b.flags ?? 0);
}

/**
 * Readings and the sync cursor in ONE IndexedDB transaction. The caller sends
 * the device ACK only after this promise resolves (transaction complete), so a
 * crash can never leave an ACKed cursor without its readings, or the reverse.
 * Inside the same transaction every key is looked up first: a re-delivery of
 * the same reading is rewritten, but a DIFFERENT reading under an existing key
 * aborts the whole transaction (RecordConflictError). This catches a reset or
 * re-flashed device even when its counters happen to equal stored ones.
 */
export async function saveReadingsWithSyncState(readings: Reading[], state: SyncState): Promise<void> {
  assertReadings(readings);
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction(["readingsV2", "syncState"], "readwrite");
    const store = tx.objectStore("readingsV2");
    const done = transactionDone(tx);
    let conflict: RecordConflictError | null = null;
    const existing = await Promise.all(readings.map(r =>
      requestResult(store.get([r.deviceId, r.bootId, r.sequence]) as IDBRequest<Reading | undefined>)));
    readings.forEach((r, i) => {
      const old = existing[i];
      if (!conflict && old && old.source !== "demo" && !sameDeviceContent(old, r)) {
        conflict = new RecordConflictError([r.deviceId, r.bootId, r.sequence]);
      }
    });
    if (conflict) {
      tx.abort();
      await done.catch(() => undefined);
      throw conflict;
    }
    for (const reading of readings) store.put(reading);
    tx.objectStore("syncState").put(state);
    await done;
  } finally {
    db.close();
  }
}

export async function saveReadings(readings: Reading[]): Promise<{ insertedOrUpdated: number }> {
  if (readings.length === 0) return { insertedOrUpdated: 0 };
  assertReadings(readings);

  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("readingsV2", "readwrite");
    const store = tx.objectStore("readingsV2");
    for (const reading of readings) store.put(reading);
    await transactionDone(tx);
    return { insertedOrUpdated: readings.length };
  } finally {
    db.close();
  }
}

export async function getReadings(deviceId: string): Promise<Reading[]> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("readingsV2", "readonly");
    const index = tx.objectStore("readingsV2").index("byDevice");
    const rows = await requestResult(index.getAll(IDBKeyRange.only(deviceId)));
    await transactionDone(tx);
    // Device order, not clock order: records taken before the clock was set
    // have no time, and the device clock can be corrected later.
    return rows.sort((a, b) => a.bootId - b.bootId || a.sequence - b.sequence);
  } finally {
    db.close();
  }
}

/** Fills fields added in 0.4.0 so an older stored state keeps working. */
export function normalizeSyncState(s: Partial<SyncState> & { deviceId: string }): SyncState {
  return {
    deviceId: s.deviceId,
    lastContiguousBootId: s.lastContiguousBootId ?? null,
    lastContiguousSequence: s.lastContiguousSequence ?? null,
    lastReceivedBootId: s.lastReceivedBootId ?? s.lastContiguousBootId ?? null,
    lastReceivedSequence: s.lastReceivedSequence ?? s.lastContiguousSequence ?? null,
    lastAckedBootId: s.lastAckedBootId ?? null,
    lastAckedSequence: s.lastAckedSequence ?? null,
    highestBootId: s.highestBootId ?? s.lastContiguousBootId ?? 0,
    gaps: Array.isArray(s.gaps) ? s.gaps : [],
    lastSyncAt: s.lastSyncAt ?? null,
    updatedAt: s.updatedAt ?? 0
  };
}

export async function saveSyncState(state: SyncState): Promise<void> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("syncState", "readwrite");
    tx.objectStore("syncState").put(state);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function getSyncState(deviceId: string): Promise<SyncState | undefined> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("syncState", "readonly");
    const result = await requestResult(tx.objectStore("syncState").get(deviceId));
    await transactionDone(tx);
    return result ? normalizeSyncState(result) : undefined;
  } finally {
    db.close();
  }
}

export async function putSetting(key: string, value: unknown): Promise<void> {
  const setting: AppSetting = { key, value, updatedAt: Date.now() };
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("settings", "readwrite");
    tx.objectStore("settings").put(setting);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function getSetting<T>(key: string): Promise<T | undefined> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("settings", "readonly");
    const result = await requestResult(tx.objectStore("settings").get(key));
    await transactionDone(tx);
    return result?.value as T | undefined;
  } finally {
    db.close();
  }
}

export async function countReadings(deviceId: string): Promise<number> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("readingsV2", "readonly");
    const index = tx.objectStore("readingsV2").index("byDevice");
    const count = await requestResult(index.count(IDBKeyRange.only(deviceId)));
    await transactionDone(tx);
    return count;
  } finally {
    db.close();
  }
}

/** Removes a plant, its calibration and its device link. Readings stay: they belong to the device. */
export async function deletePlant(plantId: string): Promise<void> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction(["plants", "calibrations", "settings"], "readwrite");
    tx.objectStore("plants").delete(plantId);
    tx.objectStore("calibrations").delete(plantId);
    tx.objectStore("settings").delete(`device:${plantId}`);
    const now = Date.now();
    for (const col of ["plants", "calibrations", "links"]) {
      tx.objectStore("settings").put({ key: `tomb:${col}:${plantId}`, value: now, updatedAt: now });
    }
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function getPlant(plantId: string): Promise<Plant | undefined> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("plants", "readonly");
    const result = await requestResult(tx.objectStore("plants").get(plantId));
    await transactionDone(tx);
    return result;
  } finally {
    db.close();
  }
}

export async function listSettings(prefix: string): Promise<AppSetting[]> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("settings", "readonly");
    const all = await requestResult(tx.objectStore("settings").getAll());
    await transactionDone(tx);
    return all.filter(s => s.key.startsWith(prefix));
  } finally {
    db.close();
  }
}

export async function deleteSetting(key: string): Promise<void> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("settings", "readwrite");
    tx.objectStore("settings").delete(key);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

/** Links a device to one plant; any other plant linked to the same device is unlinked. */
export async function linkDevice(plantId: string, deviceId: string): Promise<void> {
  const links = await listSettings("device:");
  for (const l of links) if (l.value === deviceId && l.key !== `device:${plantId}`) await unlinkPlant(l.key.slice(7));
  await putSetting(`device:${plantId}`, deviceId);
  await deleteSetting(`tomb:links:${plantId}`);
}

/** Deletes the readings of a demo device only (ids starting with DEMO-). Real device data is never deleted. */
export async function deleteDemoReadings(deviceId: string): Promise<number> {
  if (!deviceId.startsWith("DEMO-")) throw new Error("Only demo readings can be deleted");
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("readingsV2", "readwrite");
    const store = tx.objectStore("readingsV2");
    const keys = await requestResult(store.index("byDevice").getAllKeys(IDBKeyRange.only(deviceId)));
    for (const k of keys) store.delete(k);
    await transactionDone(tx);
    return keys.length;
  } finally {
    db.close();
  }
}

/** Test-only helper. Do not expose in the production UI. */
export async function deleteNabtaDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Could not delete test database"));
    request.onblocked = () => reject(new Error("Database deletion blocked"));
  });
}

/** Removes a plant's device link and remembers the removal so other phones learn about it. */
export async function unlinkPlant(plantId: string): Promise<void> {
  await deleteSetting(`device:${plantId}`);
  await putSetting(`tomb:links:${plantId}`, Date.now());
}

// ---------------------------------------------------------------- account sync helpers

async function getAllFrom<T>(store: string): Promise<T[]> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction(store, "readonly");
    const rows = await requestResult(tx.objectStore(store).getAll()) as T[];
    await transactionDone(tx);
    return rows;
  } finally {
    db.close();
  }
}

export const listCalibrations = () => getAllFrom<Calibration>("calibrations");
export const listSyncStates = async () => (await getAllFrom<SyncState>("syncState")).map(normalizeSyncState);
export const listAllReadings = () => getAllFrom<Reading>("readingsV2");

/** Readings of one device and boot with sequence in [from, to]. */
export async function getReadingRange(deviceId: string, bootId: number, from: number, to: number): Promise<Reading[]> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("readingsV2", "readonly");
    const rows = await requestResult(tx.objectStore("readingsV2").getAll(
      IDBKeyRange.bound([deviceId, bootId, from], [deviceId, bootId, to]))) as Reading[];
    await transactionDone(tx);
    return rows;
  } finally {
    db.close();
  }
}

/** Writes data that came from the account, without conflict checks or change marks. */
export async function applyRemote(ops: {
  plants?: Plant[]; deletePlants?: string[];
  calibrations?: Calibration[]; deleteCalibrations?: string[];
  links?: { plantId: string; deviceId: string; t: number }[]; deleteLinks?: string[];
  syncStates?: SyncState[]; readings?: Reading[];
}): Promise<void> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction(["plants", "calibrations", "settings", "syncState", "readingsV2"], "readwrite");
    const st = (n: string) => tx.objectStore(n);
    for (const p of ops.plants ?? []) st("plants").put(p);
    for (const id of ops.deletePlants ?? []) st("plants").delete(id);
    for (const c of ops.calibrations ?? []) st("calibrations").put(c);
    for (const id of ops.deleteCalibrations ?? []) st("calibrations").delete(id);
    for (const l of ops.links ?? []) st("settings").put({ key: `device:${l.plantId}`, value: l.deviceId, updatedAt: l.t });
    for (const id of ops.deleteLinks ?? []) st("settings").delete(`device:${id}`);
    for (const s of ops.syncStates ?? []) st("syncState").put(s);
    for (const r of ops.readings ?? []) st("readingsV2").put(r);
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

/** Empties every store (used when a different account signs in on this phone, or on sign-out). */
export async function clearAllLocalData(): Promise<void> {
  const db = await openNabtaDatabase();
  try {
    const stores = ["plants", "calibrations", "settings", "syncState", "readingsV2"];
    const tx = db.transaction(stores, "readwrite");
    for (const s of stores) tx.objectStore(s).clear();
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function getSettingRecord(key: string): Promise<AppSetting | undefined> {
  const db = await openNabtaDatabase();
  try {
    const tx = db.transaction("settings", "readonly");
    const r = await requestResult(tx.objectStore("settings").get(key)) as AppSetting | undefined;
    await transactionDone(tx);
    return r;
  } finally {
    db.close();
  }
}
