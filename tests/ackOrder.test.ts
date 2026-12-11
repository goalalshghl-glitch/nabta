// ACK must never be sent before the readings are committed to IndexedDB.
import { describe, expect, it, vi } from "vitest";

const events: string[] = [];
let failSave = false;

vi.mock("../src/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/db")>();
  return {
    ...real,
    saveReadingsWithSyncState: async (...args: Parameters<typeof real.saveReadingsWithSyncState>) => {
      if (failSave) { events.push("save-failed"); throw new Error("QuotaExceededError"); }
      await real.saveReadingsWithSyncState(...args);
      events.push("save-committed");
    }
  };
});

const { syncDevice } = await import("../src/sync");
const { decodeEndFrame, decodeFrame, decodeInfo } = await import("../src/protocol");
const { SimDevice, rec } = await import("./helpers/fakeDevice");
const { deleteNabtaDatabase, countReadings } = await import("../src/db");

function transport(dev: InstanceType<typeof SimDevice>) {
  return {
    async getInfo() { return decodeInfo(dev.info()); },
    async getPage(after: any, limit: number) {
      const f = dev.syncFrames(after, limit);
      const end = decodeEndFrame(f.at(-1)!);
      return { records: f.slice(0, -1).map(x => decodeFrame(x).record), more: end.status === 1, oldest: end.oldest };
    },
    async acknowledge() { events.push("ack"); }
  };
}

describe("ACK ordering", () => {
  it("sends ACK only after each page's IndexedDB transaction completed", async () => {
    await deleteNabtaDatabase();
    events.length = 0; failSave = false;
    const dev = new SimDevice();
    for (let i = 0; i < 450; i++) dev.append(rec(1, i));
    await syncDevice(transport(dev), "ble", "p", { pageSize: 200 });
    expect(events).toEqual(["save-committed", "ack", "save-committed", "ack", "save-committed", "ack"]);
  });

  it("sends no ACK when saving fails", async () => {
    await deleteNabtaDatabase();
    events.length = 0; failSave = true;
    const dev = new SimDevice();
    for (let i = 0; i < 10; i++) dev.append(rec(1, i));
    await expect(syncDevice(transport(dev), "ble", "p")).rejects.toThrow("QuotaExceededError");
    expect(events).toEqual(["save-failed"]);
    expect(await countReadings("NBTA-0A1B2C3D")).toBe(0);
  });
});
