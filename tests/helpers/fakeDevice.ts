// A software NABTA device that mirrors firmware/src/nabta_core.cpp
// (RecordLog + SyncSession) closely enough to exercise the PWA. The byte
// format itself is pinned by the C++-generated vectors in tests/fixtures.
import {
  CMD, END_STATUS, FRAME_SIZE, RECORD_SIZE, compareRecordCursor, crc32, encodeRecord,
  type Cursor, type DeviceRecord
} from "../../src/protocol";
import type { BleCharacteristic, BluetoothLike } from "../../src/bleTransport";
import { UUIDS } from "../../src/bleTransport";

export function rec(bootId: number, sequence: number, extra: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    bootId, sequence, timeSec: 1_800_000_000 + sequence * 900, sensorMv: 1200 + (sequence % 300),
    batteryMv: 3900, rawAdc: 1500, flags: 0, ...extra
  };
}

function u16(v: number) { return [v & 0xff, (v >>> 8) & 0xff]; }
function u32(v: number) { return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]; }

export class SimDevice {
  log: DeviceRecord[] = [];
  ack: Cursor | null = null;
  clockSec = 0;
  bootId = 1;
  constructor(public deviceId32 = 0x0a1b2c3d, public capacity = 35040) {}

  append(r: DeviceRecord) {
    this.log.push(r);
    if (this.log.length > this.capacity) this.log.shift();
    this.bootId = Math.max(this.bootId, r.bootId);
  }

  firstAfter(c: Cursor): number {
    const i = this.log.findIndex(r => compareRecordCursor(r, c) > 0);
    return i < 0 ? this.log.length : i;
  }

  /** Same output as SyncSession::handle(CMD_SYNC). */
  syncFrames(after: Cursor | null, limit: number): Uint8Array[] {
    const start = after ? this.firstAfter(after) : 0;
    const stop = Math.min(this.log.length, start + limit);
    const frames: Uint8Array[] = [];
    const all = new Uint8Array((stop - start) * RECORD_SIZE);
    for (let i = start; i < stop; i++) {
      const body = encodeRecord(this.log[i]!);
      all.set(body, (i - start) * RECORD_SIZE);
      frames.push(new Uint8Array([...u16(i - start), ...body]));
    }
    const oldest = this.log[0] ?? { bootId: 0, sequence: 0 };
    frames.push(new Uint8Array([
      ...u16(0xffff), ...u16(stop - start), ...u32(crc32(all)),
      stop < this.log.length ? END_STATUS.more : END_STATUS.ok, ...u16(oldest.bootId), ...u16(oldest.sequence)
    ]));
    return frames;
  }

  info(): Uint8Array {
    return new Uint8Array([1, 1, 0, 4, 1, this.clockSec ? 1 : 0, ...u32(this.deviceId32), ...u16(this.bootId), ...u16(900), 0, 0]);
  }

  live(): Uint8Array {
    const newest = this.log.at(-1);
    const body = newest ? encodeRecord(newest) : new Uint8Array(RECORD_SIZE);
    return new Uint8Array([...body, ...u32(this.clockSec)]);
  }
}

type Listener = (e: Event) => void;

/** Fake Web Bluetooth stack around a SimDevice, with fault injection. */
export class FakeBle {
  dropFrameOnce: number | null = null;     // index of a frame to lose once
  corruptCrcOnce = false;
  dropAlways: number | null = null;
  notificationsUnsupported = false;
  noWriteWithResponse = false;
  reuseBuffer = true;                       // emulate a DataView whose buffer is reused
  writes: Uint8Array[] = [];
  private readQueue: Uint8Array[] = [];

  constructor(public dev: SimDevice) {}

  bluetooth(): BluetoothLike {
    const self = this;
    const listeners = new Set<Listener>();
    const shared = new Uint8Array(20);
    const view = (bytes: Uint8Array) => {
      if (!self.reuseBuffer) return new DataView(bytes.slice().buffer);
      shared.fill(0xee);
      shared.set(bytes);
      return new DataView(shared.buffer, 0, bytes.length);
    };
    const dataChar: BleCharacteristic = {
      value: null,
      async readValue() {
        const next = self.readQueue.shift();
        if (!next) throw new Error("nothing to read");
        return new DataView(next.slice().buffer);
      },
      async startNotifications() {
        if (self.notificationsUnsupported) throw new Error("NotSupportedError");
        return dataChar;
      },
      async stopNotifications() { return dataChar; },
      addEventListener(_t, l) { listeners.add(l); },
      removeEventListener(_t, l) { listeners.delete(l); }
    };
    const handleWrite = async (buf: BufferSource) => {
      const b = new Uint8Array(buf instanceof ArrayBuffer ? buf : (buf as ArrayBufferView).buffer);
      self.writes.push(b.slice());
      const cmd = b[0];
      const cursor = b[1] ? { bootId: b[2]! | (b[3]! << 8), sequence: b[4]! | (b[5]! << 8) } : null;
      const limit = b[6]! | (b[7]! << 8);
      if (cmd === CMD.sync) {
        const frames = self.dev.syncFrames(cursor, limit);
        // Deliver asynchronously, like real notifications.
        setTimeout(() => {
          frames.forEach((f, i) => {
            if (i === self.dropAlways) return;
            if (i === self.dropFrameOnce) { self.dropFrameOnce = null; return; }
            let out = f;
            if (self.corruptCrcOnce && f.length !== FRAME_SIZE) {
              self.corruptCrcOnce = false;
              out = f.slice(); out[4] = out[4]! ^ 0xff;
            }
            dataChar.value = view(out);
            for (const l of listeners) l({ target: dataChar } as unknown as Event);
          });
        }, 0);
      } else if (cmd === CMD.selectRead) {
        self.readQueue = self.dev.syncFrames(cursor, limit);
      } else if (cmd === CMD.ack) {
        self.dev.ack = { bootId: b[1]! | (b[2]! << 8), sequence: b[3]! | (b[4]! << 8) };
      } else if (cmd === CMD.setTime) {
        self.dev.clockSec = (b[1]! | (b[2]! << 8) | (b[3]! << 16) | (b[4]! << 24)) >>> 0;
      }
    };
    const control: BleCharacteristic = {
      async readValue() { throw new Error("not readable"); },
      async writeValue(buf) { await handleWrite(buf); },
      async startNotifications() { return control; },
      async stopNotifications() { return control; },
      addEventListener() {}, removeEventListener() {}
    };
    if (!this.noWriteWithResponse) control.writeValueWithResponse = async (buf) => { await handleWrite(buf); };
    const simple = (read: () => Uint8Array): BleCharacteristic => ({
      async readValue() { return new DataView(read().slice().buffer); },
      async startNotifications() { return this; },
      async stopNotifications() { return this; },
      addEventListener() {}, removeEventListener() {}
    });
    const chars: Record<string, BleCharacteristic> = {
      [UUIDS.info]: simple(() => self.dev.info()),
      [UUIDS.control]: control,
      [UUIDS.data]: dataChar,
      [UUIDS.live]: simple(() => self.dev.live())
    };
    const server = {
      connected: true,
      async getPrimaryService(uuid: string) {
        if (uuid !== UUIDS.service) throw new Error("no service");
        return { async getCharacteristic(u: string) { return chars[u]!; } };
      },
      disconnect() { server.connected = false; }
    };
    return {
      async requestDevice() {
        return { gatt: { connected: true, async connect() { return server; }, disconnect() { server.connected = false; } } };
      }
    };
  }
}
