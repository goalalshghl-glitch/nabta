// Randomised long-run simulation: a device logging for months with reboots,
// a full log, and a phone that syncs at random times over a lossy link.
// Software only: proves the sync logic, not the radio or the board.
import { beforeEach, describe, expect, it } from "vitest";
import { deleteNabtaDatabase, getReadings, getSyncState } from "../src/db";
import { syncDevice, type NabtaTransport } from "../src/sync";
import { TransferError, assemblePage } from "../src/bleTransport";
import { compareRecordCursor, type Cursor } from "../src/protocol";
import { SimDevice, rec } from "./helpers/fakeDevice";

function rng(seed: number) {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
}

class LossyTransport implements NabtaTransport {
  constructor(private dev: SimDevice, private r: () => number) {}
  async getInfo() { const { decodeInfo } = await import("../src/protocol"); return decodeInfo(this.dev.info()); }
  async getPage(after: Cursor | null, limit: number) {
    const frames = this.dev.syncFrames(after, limit);
    if (this.r() < 0.15 && frames.length > 1) frames.splice(Math.floor(this.r() * (frames.length - 1)), 1);
    return assemblePage(frames.slice(0, -1), frames.at(-1)!);   // throws TransferError if damaged
  }
  async acknowledge(c: Cursor) {
    if (this.r() < 0.15) throw new Error("link lost during ACK");
    this.dev.ack = c;
  }
}

beforeEach(async () => { await deleteNabtaDatabase(); });

describe("soak simulation", () => {
  for (const seed of [1, 7, 42]) {
    it(`seed ${seed}: no duplicates, nothing lost that the device still had, ACK never ahead of storage`, async () => {
      const r = rng(seed);
      const dev = new SimDevice(0x0a1b2c3d, 2000);
      const t = new LossyTransport(dev, r);
      let boot = 1, seq = 0;
      const everPulledable = new Set<string>();
      for (let step = 0; step < 60; step++) {
        const n = Math.floor(r() * 300);
        for (let i = 0; i < n; i++) {
          if (r() < 0.003 || seq === 0xffff) { boot++; seq = 0; }      // cold start or wrap
          dev.append(rec(boot, seq++));
        }
        try { await syncDevice(t, "ble", "lemon", { pageSize: 1 + Math.floor(r() * 300) }); }
        catch (e) { if (!(e instanceof TransferError)) throw e; }
        for (const x of dev.log) everPulledable.add(`${x.bootId}:${x.sequence}`);
        // Invariant: the device's ACK never names a record the phone has not stored.
        if (dev.ack) {
          const rows = await getReadings("NBTA-0A1B2C3D");
          expect(rows.some(x => x.bootId === dev.ack!.bootId && x.sequence === dev.ack!.sequence)).toBe(true);
        }
      }
      // Final clean sync over a good link.
      const clean: NabtaTransport = {
        getInfo: t.getInfo.bind(t),
        getPage: async (a, l) => { const f = dev.syncFrames(a, l); return assemblePage(f.slice(0, -1), f.at(-1)!); },
        acknowledge: async c => { dev.ack = c; }
      };
      await syncDevice(clean, "ble", "lemon");
      const rows = await getReadings("NBTA-0A1B2C3D");
      const keys = rows.map(x => `${x.bootId}:${x.sequence}`);
      expect(new Set(keys).size).toBe(keys.length);                          // no duplicates
      for (const x of dev.log) expect(keys).toContain(`${x.bootId}:${x.sequence}`); // everything still on the device
      for (let i = 1; i < rows.length; i++) expect(compareRecordCursor(rows[i - 1]!, rows[i]!)).toBeLessThan(0);
      const st = (await getSyncState("NBTA-0A1B2C3D"))!;
      expect(dev.ack).toEqual({ bootId: st.lastContiguousBootId, sequence: st.lastContiguousSequence });
      // Only gaps the device itself caused by overwriting may exist.
      expect(st.gaps.every(g => g.overwrittenOnDevice)).toBe(true);
      expect(everPulledable.size).toBeGreaterThanOrEqual(rows.length);
    }, 30000);
  }
});
