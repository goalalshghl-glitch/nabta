import { beforeEach, describe, expect, it } from "vitest";
import { RecordConflictError, countReadings, deleteNabtaDatabase, getReadings, getSyncState, saveCalibration } from "../src/db";
import { DeviceResetError, planCursor, syncDevice, type NabtaTransport } from "../src/sync";
import { decodeEndFrame, decodeFrame, decodeInfo, type Cursor } from "../src/protocol";
import { SimDevice, rec } from "./helpers/fakeDevice";

/** Transport that talks to SimDevice through the same bytes BLE would carry. */
class SimTransport implements NabtaTransport {
  acks: Cursor[] = [];
  failAck = false;
  timeSet: number | null = null;
  constructor(public dev: SimDevice) {}
  async getInfo() { return decodeInfo(this.dev.info()); }
  async getPage(after: Cursor | null, limit: number) {
    const frames = this.dev.syncFrames(after, limit);
    const end = decodeEndFrame(frames.at(-1)!);
    return {
      records: frames.slice(0, -1).map(f => decodeFrame(f).record),
      more: end.status === 1,
      oldest: end.oldest.bootId === 0 ? null : end.oldest
    };
  }
  async acknowledge(c: Cursor) {
    if (this.failAck) throw new Error("link lost");
    this.acks.push(c); this.dev.ack = c;
  }
  async setTime(sec: number) { this.timeSet = sec; this.dev.clockSec = sec; }
}

const ID = "NBTA-0A1B2C3D";
beforeEach(async () => { await deleteNabtaDatabase(); });

function week(dev: SimDevice, boot = 1, n = 672) {
  for (let i = 0; i < n; i++) dev.append(rec(boot, i));
}

describe("planCursor (pure)", () => {
  const c = (bootId: number, sequence: number) => ({ bootId, sequence });
  it("vector 1: first record of the first sync is accepted", () => {
    const p = planCursor({ contiguous: null, received: null }, [c(1, 0)], c(1, 0));
    expect(p.contiguous).toEqual(c(1, 0)); expect(p.gaps).toHaveLength(0);
  });
  it("vector 3/4: rollover to a new boot at sequence 0 is contiguous", () => {
    const p = planCursor({ contiguous: c(1, 65535), received: c(1, 65535) }, [c(2, 0), c(2, 1)], c(1, 0));
    expect(p.contiguous).toEqual(c(2, 1));
  });
  it("vector 5: a hole stops the ACK cursor but not the receive cursor", () => {
    const p = planCursor({ contiguous: c(1, 6), received: c(1, 6) }, [c(1, 7), c(1, 9), c(1, 10)], c(1, 0));
    expect(p.contiguous).toEqual(c(1, 7));
    expect(p.received).toEqual(c(1, 10));
    expect(p.gaps).toMatchObject([{ afterSequence: 7, nextSequence: 9, overwrittenOnDevice: false }]);
  });
  it("records overwritten on a full device log are reported, and ACK continues", () => {
    const p = planCursor({ contiguous: c(1, 10), received: c(1, 10) }, [c(1, 50), c(1, 51)], c(1, 50));
    expect(p.contiguous).toEqual(c(1, 51));
    expect(p.gaps[0]!.overwrittenOnDevice).toBe(true);
  });
  it("a new boot not starting at 0 is a gap", () => {
    const p = planCursor({ contiguous: c(1, 5), received: c(1, 5) }, [c(2, 3)], c(1, 0));
    expect(p.contiguous).toEqual(c(1, 5)); expect(p.gaps).toHaveLength(1);
  });
});

describe("syncDevice end to end (software device, no hardware)", () => {
  it("pulls one week (672 records) in pages, persists, then ACKs the last record", async () => {
    const dev = new SimDevice(); week(dev);
    const t = new SimTransport(dev);
    const r = await syncDevice(t, "ble", "lemon", { pageSize: 200, nowSec: () => 1_800_000_000 });
    expect(r).toMatchObject({ deviceId: ID, received: 672, pages: 4, gaps: [], ackError: null, timeSet: true });
    expect(await countReadings(ID)).toBe(672);
    expect(dev.ack).toEqual({ bootId: 1, sequence: 671 });
    expect(t.timeSet).toBe(1_800_000_000);
  });

  it("repeat sync with nothing new transfers nothing and creates no duplicates", async () => {
    const dev = new SimDevice(); week(dev, 1, 50);
    const t = new SimTransport(dev);
    await syncDevice(t, "ble", "lemon");
    const again = await syncDevice(t, "ble", "lemon");
    expect(again.received).toBe(0);
    expect(await countReadings(ID)).toBe(50);
  });

  it("vector 2: the same page delivered twice is stored once", async () => {
    const dev = new SimDevice(); week(dev, 1, 20);
    const t = new SimTransport(dev);
    const page = await t.getPage(null, 20);
    t.getPage = async () => page; // device resends identical data
    await syncDevice(t, "ble", "lemon", { maxPages: 3 });
    await syncDevice(t, "ble", "lemon", { maxPages: 3 });
    expect(await countReadings(ID)).toBe(20);
  });

  it("continues across a device reboot (new bootId starting at 0)", async () => {
    const dev = new SimDevice(); week(dev, 1, 30);
    const t = new SimTransport(dev);
    await syncDevice(t, "ble", "lemon");
    for (let i = 0; i < 10; i++) dev.append(rec(2, i));
    const r = await syncDevice(t, "ble", "lemon");
    expect(r.received).toBe(10);
    expect(dev.ack).toEqual({ bootId: 2, sequence: 9 });
    const rows = await getReadings(ID);
    expect(rows.at(-1)).toMatchObject({ bootId: 2, sequence: 9 });
    expect(rows[29]).toMatchObject({ bootId: 1, sequence: 29 });
  });

  it("ACK failure loses nothing: data and cursor are saved, next sync continues", async () => {
    const dev = new SimDevice(); week(dev, 1, 40);
    const t = new SimTransport(dev);
    t.failAck = true;
    const r1 = await syncDevice(t, "ble", "lemon");
    expect(r1.ackError).toBe("link lost");
    expect(await countReadings(ID)).toBe(40);
    t.failAck = false;
    dev.append(rec(1, 40));
    const r2 = await syncDevice(t, "ble", "lemon");
    expect(r2.received).toBe(1);
    expect(dev.ack).toEqual({ bootId: 1, sequence: 40 });
  });

  it("an unexpected hole is reported; ACK stops before it but later records still sync", async () => {
    const dev = new SimDevice();
    for (const s of [0, 1, 2, 3, 4, 6, 7]) dev.append(rec(1, s));
    const t = new SimTransport(dev);
    const r = await syncDevice(t, "ble", "lemon");
    expect(r.gaps).toHaveLength(1);
    expect(dev.ack).toEqual({ bootId: 1, sequence: 4 });
    dev.append(rec(1, 8));
    const r2 = await syncDevice(t, "ble", "lemon");
    expect(r2.received).toBe(1);                 // not stuck re-reading the same page
    const st = await getSyncState(ID);
    expect(st).toMatchObject({ lastReceivedSequence: 8, lastContiguousSequence: 4 });
  });

  it("records overwritten on a full device are reported and do not block ACK", async () => {
    const dev = new SimDevice(0x0a1b2c3d, 100); week(dev, 1, 50);
    const t = new SimTransport(dev);
    await syncDevice(t, "ble", "lemon");
    for (let i = 50; i < 400; i++) dev.append(rec(1, i)); // phone away: 300 lost on device
    const r = await syncDevice(t, "ble", "lemon");
    expect(r.gaps).toMatchObject([{ afterSequence: 49, nextSequence: 300, overwrittenOnDevice: true }]);
    expect(dev.ack).toEqual({ bootId: 1, sequence: 399 });
    expect(await countReadings(ID)).toBe(150);
  });

  it("refuses to sync when the device counters went backwards (would overwrite data)", async () => {
    const dev = new SimDevice(); week(dev, 5, 10);
    const t = new SimTransport(dev);
    await syncDevice(t, "ble", "lemon");
    const reflashed = new SimDevice(); week(reflashed, 1, 10);
    await expect(syncDevice(new SimTransport(reflashed), "ble", "lemon")).rejects.toBeInstanceOf(DeviceResetError);
    const rows = await getReadings(ID);
    expect(rows.every(r => r.bootId === 5)).toBe(true);
  });

  it("an over-range sample is stored as invalid and does not stop the sync", async () => {
    const dev = new SimDevice();
    dev.append(rec(1, 0)); dev.append(rec(1, 1, { sensorMv: 2400, flags: 1 })); dev.append(rec(1, 2));
    await saveCalibration({ plantId: "lemon", vDryMv: 1800, vWetMv: 1200, calibratedAt: 1, version: 1 });
    const r = await syncDevice(new SimTransport(dev), "ble", "lemon");
    expect(r.received).toBe(3);
    const rows = await getReadings(ID);
    expect(rows.map(x => x.quality)).toEqual(["valid", "invalid", "valid"]);
    expect(rows[0]!.moisturePercent).toBeCloseTo(100 * (1800 - 1200) / 600);
  });

  it("rejects an unsupported protocol version before touching data", async () => {
    const dev = new SimDevice(); week(dev, 1, 5);
    const t = new SimTransport(dev);
    t.getInfo = async () => ({ ...decodeInfo(dev.info()), protocolMajor: 2 });
    await expect(syncDevice(t, "ble", "lemon")).rejects.toThrow("Unsupported NABTA protocol");
    expect(await countReadings(ID)).toBe(0);
  });

  it("re-flashed device whose counters equal stored ones: refused, nothing overwritten, no ACK", async () => {
    const dev = new SimDevice(); week(dev, 5, 10);
    const t = new SimTransport(dev);
    await syncDevice(t, "ble", "lemon");
    const before = await getReadings(ID);
    // Same deviceId, bootId 5 again, but different readings (new session after a reset).
    const reset = new SimDevice();
    for (let i = 0; i < 12; i++) reset.append(rec(5, i, { sensorMv: 1700 + i, timeSec: 1_900_000_000 + i * 900 }));
    const t2 = new SimTransport(reset);
    // Make the phone ask from the start, as it would after its cursor was lost.
    t2.getPage = async (_after, limit) => { const p = await new SimTransport(reset).getPage(null, limit); return p; };
    await expect(syncDevice(t2, "ble", "lemon")).rejects.toBeInstanceOf(RecordConflictError);
    expect(t2.acks).toHaveLength(0);
    expect(await getReadings(ID)).toEqual(before);
  });

  it("the same reading delivered again is not a conflict", async () => {
    const dev = new SimDevice(); week(dev, 2, 5);
    const t = new SimTransport(dev);
    await syncDevice(t, "ble", "lemon");
    const t2 = new SimTransport(dev);
    t2.getPage = async (_a, limit) => new SimTransport(dev).getPage(null, limit);
    await expect(syncDevice(t2, "ble", "lemon", { maxPages: 1 })).resolves.toBeTruthy();
    expect(await countReadings(ID)).toBe(5);
  });

  it("full flash wipe: device returns with bootId 1 = stored highest, new readings refused atomically (BLE)", async () => {
    const dev = new SimDevice(); week(dev, 1, 8);
    await syncDevice(new SimTransport(dev), "ble", "lemon");
    const before = await getReadings(ID);
    const stateBefore = await getSyncState(ID);
    const wiped = new SimDevice();                          // same board, counters start again at boot 1
    for (let i = 0; i < 12; i++) wiped.append(rec(1, i, { sensorMv: 1800, timeSec: 1_900_000_000 + i * 900 }));
    const t = new SimTransport(wiped);
    // Cursor at (1,7): the device sends (1,8)...(1,11) first — new keys, not conflicts.
    // The phone must still not lose data; then a fresh phone cursor re-reads (1,0..7) -> conflict.
    await syncDevice(t, "ble", "lemon");
    const t2 = new SimTransport(wiped);
    t2.getPage = async (_a, l) => new SimTransport(wiped).getPage(null, l);
    await expect(syncDevice(t2, "ble", "lemon")).rejects.toBeInstanceOf(RecordConflictError);
    const after = await getReadings(ID);
    for (const r of before) expect(after).toContainEqual(r);   // nothing replaced
    expect(t2.acks).toHaveLength(0);
    const st = await getSyncState(ID);
    expect(st!.lastReceivedSequence).toBeGreaterThanOrEqual(stateBefore!.lastReceivedSequence!);
  });
});
