import { beforeEach, describe, expect, it } from "vitest";
import { NabtaBleTransport, TransferError } from "../src/bleTransport";
import { syncDevice } from "../src/sync";
import { countReadings, deleteNabtaDatabase } from "../src/db";
import { CMD } from "../src/protocol";
import { FakeBle, SimDevice, rec } from "./helpers/fakeDevice";

beforeEach(async () => { await deleteNabtaDatabase(); });

async function setup(n = 672) {
  const dev = new SimDevice();
  for (let i = 0; i < n; i++) dev.append(rec(1, i));
  const ble = new FakeBle(dev);
  const t = new NabtaBleTransport(ble.bluetooth(), { timeoutMs: 500, pollMs: 1 });
  await t.connect();
  return { dev, ble, t };
}

describe("Web Bluetooth transport (simulated GATT, no radio)", () => {
  it("syncs a week over 16-byte notifications and ACKs after saving", async () => {
    const { dev, t } = await setup();
    const r = await syncDevice(t, "ble", "lemon", { pageSize: 200, nowSec: () => 1_800_000_123 });
    expect(r.received).toBe(672);
    expect(await countReadings("NBTA-0A1B2C3D")).toBe(672);
    expect(dev.ack).toEqual({ bootId: 1, sequence: 671 });
    expect(dev.clockSec).toBe(1_800_000_123);
  });

  it("copies each notification (the browser may reuse the DataView buffer)", async () => {
    const { t } = await setup(5);
    const page = await t.getPage(null, 5);
    expect(page.records.map(r => r.sequence)).toEqual([0, 1, 2, 3, 4]);
  });

  it("a lost notification is detected and the page is re-requested", async () => {
    const { ble, t } = await setup(50);
    ble.dropFrameOnce = 7;
    const page = await t.getPage(null, 50);
    expect(page.records).toHaveLength(50);
    expect(ble.writes.filter(w => w[0] === CMD.sync)).toHaveLength(2);
  });

  it("a CRC mismatch is detected and retried", async () => {
    const { ble, t } = await setup(20);
    ble.corruptCrcOnce = true;
    const page = await t.getPage(null, 20);
    expect(page.records).toHaveLength(20);
    expect(ble.writes.filter(w => w[0] === CMD.sync)).toHaveLength(2);
  });

  it("gives up after 3 attempts and saves nothing from a broken transfer", async () => {
    const { ble, t } = await setup(20);
    ble.dropAlways = 3;
    await expect(t.getPage(null, 20)).rejects.toBeInstanceOf(TransferError);
    await expect(syncDevice(t, "ble", "lemon")).rejects.toBeInstanceOf(TransferError);
    expect(await countReadings("NBTA-0A1B2C3D")).toBe(0);
  });

  it("falls back to reads when notifications are unsupported (report 6 read-only mode)", async () => {
    const { ble, t, dev } = await setup(30);
    ble.notificationsUnsupported = true;
    const r = await syncDevice(t, "ble", "lemon", { pageSize: 10 });
    expect(t.readMode).toBe(true);
    expect(r.received).toBe(30);
    expect(dev.ack).toEqual({ bootId: 1, sequence: 29 });
  });

  it("uses writeValue when writeValueWithResponse is missing", async () => {
    const dev = new SimDevice(); dev.append(rec(1, 0));
    const ble = new FakeBle(dev); ble.noWriteWithResponse = true;
    const t = new NabtaBleTransport(ble.bluetooth(), { pollMs: 1 });
    await t.connect();
    const r = await syncDevice(t, "ble", "lemon");
    expect(r.received).toBe(1);
  });

  it("times out instead of hanging when the device never ends the transfer", async () => {
    const { ble, t } = await setup(5);
    ble.dropAlways = 5; // the end frame of a 5-record page
    await expect(t.getPage(null, 5)).rejects.toThrow("timed out");
  });
});
