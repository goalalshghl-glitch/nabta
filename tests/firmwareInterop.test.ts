// End-to-end without hardware: the PWA's real Bluetooth transport and sync
// coordinator talk to the REAL firmware core (C++ RecordLog + SyncSession,
// built by firmware/test_host/run.sh) through a byte pipe. Only the radio,
// the browser's Web Bluetooth stack and the board are missing.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NabtaBleTransport, UUIDS, type BleCharacteristic, type BluetoothLike } from "../src/bleTransport";
import { countReadings, deleteNabtaDatabase, getReadings, getSyncState } from "../src/db";
import { syncDevice } from "../src/sync";

const BIN = "/tmp/nabta_sim_device";
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], h => parseInt(h, 16));

class FirmwarePipe {
  proc: ChildProcessWithoutNullStreams;
  private lines: string[] = [];
  private waiters: Array<() => void> = [];
  constructor(args: string[]) {
    this.proc = spawn(BIN, args);
    createInterface({ input: this.proc.stdout }).on("line", l => { this.lines.push(l); this.waiters.shift()?.(); });
  }
  private async line(): Promise<string> {
    while (!this.lines.length) await new Promise<void>(r => this.waiters.push(r));
    return this.lines.shift()!;
  }
  async ask(cmd: string): Promise<string> { this.proc.stdin.write(cmd + "\n"); return this.line(); }
  async write(bytes: Uint8Array): Promise<Uint8Array[]> {
    this.proc.stdin.write(`W ${hex(bytes)}\n`);
    const out: Uint8Array[] = [];
    for (let l = await this.line(); l !== "."; l = await this.line()) out.push(unhex(l));
    return out;
  }
  close() { this.proc.stdin.end(); }
}

/** Web Bluetooth surface backed by the firmware pipe. Notifications are delivered asynchronously. */
function bluetoothFor(pipe: FirmwarePipe, opts: { notify: boolean }): BluetoothLike {
  const listeners = new Set<(e: Event) => void>();
  const view = (b: Uint8Array) => new DataView(b.slice().buffer);
  const data: BleCharacteristic = {
    value: null,
    async readValue() { return view(unhex(await pipe.ask("R"))); },
    async startNotifications() { if (!opts.notify) throw new Error("NotSupportedError"); return data; },
    async stopNotifications() { return data; },
    addEventListener(_t, l) { listeners.add(l); },
    removeEventListener(_t, l) { listeners.delete(l); }
  };
  const control: BleCharacteristic = {
    async readValue() { throw new Error("not readable"); },
    async writeValueWithResponse(buf) {
      const frames = await pipe.write(new Uint8Array(buf as ArrayBuffer));
      setTimeout(() => frames.forEach(f => { data.value = view(f); listeners.forEach(l => l({ target: data } as unknown as Event)); }), 0);
    },
    async startNotifications() { return control; }, async stopNotifications() { return control; },
    addEventListener() {}, removeEventListener() {}
  };
  const info: BleCharacteristic = { ...control, async readValue() { return view(unhex(await pipe.ask("I"))); } };
  const chars: Record<string, BleCharacteristic> = { [UUIDS.info]: info, [UUIDS.control]: control, [UUIDS.data]: data, [UUIDS.live]: info };
  const server = { connected: true, async getPrimaryService() { return { async getCharacteristic(u: string) { return chars[u]!; } }; }, disconnect() {} };
  return { async requestDevice() { return { gatt: { connected: true, async connect() { return server; }, disconnect() {} } }; } };
}

const ID = "NBTA-0A1B2C3D";
let pipe: FirmwarePipe | undefined;
beforeEach(async () => { await deleteNabtaDatabase(); });
afterEach(() => { pipe?.close(); pipe = undefined; });

describe.skipIf(!existsSync(BIN))("PWA ↔ real firmware core (no radio, no board)", () => {
  it("one week over notifications: 672 records, CRC-checked, ACK stored on the device, clock set", async () => {
    pipe = new FirmwarePipe(["672"]);
    const t = new NabtaBleTransport(bluetoothFor(pipe, { notify: true }), { timeoutMs: 5000 });
    await t.connect();
    const r = await syncDevice(t, "ble", "lemon", { pageSize: 200, nowSec: () => 1_800_100_000 });
    expect(r).toMatchObject({ received: 672, pages: 4, gaps: [], ackError: null });
    expect(await countReadings(ID)).toBe(672);
    expect(await pipe.ask("A")).toBe("3 671");
    expect(await pipe.ask("C")).toBe("1800100000");
    const rows = await getReadings(ID);
    expect(rows[0]).toMatchObject({ bootId: 3, sequence: 0, sensorMv: 1000, batteryMv: 3900, timestampMs: 1_800_000_000_000 });
  });

  it("read-only fallback (no notifications) gets the same data", async () => {
    pipe = new FirmwarePipe(["300"]);
    const t = new NabtaBleTransport(bluetoothFor(pipe, { notify: false }), { timeoutMs: 5000 });
    await t.connect();
    const r = await syncDevice(t, "ble", "lemon", { pageSize: 128 });
    expect(t.readMode).toBe(true);
    expect(r.received).toBe(300);
    expect(await pipe.ask("A")).toBe("3 299");
  });

  it("full device log: overwritten records are reported, ACK reaches the newest record", async () => {
    pipe = new FirmwarePipe(["1000", "400"]);
    const t = new NabtaBleTransport(bluetoothFor(pipe, { notify: true }), { timeoutMs: 5000 });
    await t.connect();
    const r = await syncDevice(t, "ble", "lemon");
    expect(r.received).toBe(400);
    expect(r.gaps).toMatchObject([{ afterSequence: null, nextSequence: 600, overwrittenOnDevice: true }]);
    expect(await pipe.ask("A")).toBe("3 999");
  });

  it("a hole in the device log stops the ACK before it", async () => {
    pipe = new FirmwarePipe(["20", "35040", "10"]);
    const t = new NabtaBleTransport(bluetoothFor(pipe, { notify: true }), { timeoutMs: 5000 });
    await t.connect();
    await syncDevice(t, "ble", "lemon");
    expect(await pipe.ask("A")).toBe("3 9");
    expect(await getSyncState(ID)).toMatchObject({ lastContiguousSequence: 9, lastReceivedSequence: 20 });
  });
});
