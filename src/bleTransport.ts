// Web Bluetooth transport for NABTA protocol 1.1. Every value fits the default
// ATT payload (20 bytes), so no MTU negotiation is needed (report 6).
// Tested only against a simulated GATT stack (tests/helpers/fakeDevice.ts).
import type { DevicePage, NabtaTransport } from "./sync";
import {
  CMD, END_STATUS, FRAME_SIZE, RECORD_SIZE, crc32, decodeEndFrame, decodeFrame, decodeInfo, decodeLive,
  encodeAck, encodeRangeCommand, encodeSetTime, isEndFrame,
  type Cursor, type DeviceInfo, type DeviceRecord
} from "./protocol";

export const UUIDS = {
  service: "7d2a0001-6b7c-4f2a-9d3e-1a2b3c4d5e6f",
  info: "7d2a0002-6b7c-4f2a-9d3e-1a2b3c4d5e6f",
  control: "7d2a0003-6b7c-4f2a-9d3e-1a2b3c4d5e6f",
  data: "7d2a0004-6b7c-4f2a-9d3e-1a2b3c4d5e6f",
  live: "7d2a0005-6b7c-4f2a-9d3e-1a2b3c4d5e6f"
} as const;

export interface BleCharacteristic {
  value?: DataView | null;
  readValue(): Promise<DataView>;
  writeValue?(value: BufferSource): Promise<void>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  startNotifications(): Promise<BleCharacteristic>;
  stopNotifications(): Promise<BleCharacteristic>;
  addEventListener(type: "characteristicvaluechanged", listener: (event: Event) => void): void;
  removeEventListener(type: "characteristicvaluechanged", listener: (event: Event) => void): void;
}
interface BleService { getCharacteristic(uuid: string): Promise<BleCharacteristic> }
interface BleServer {
  connected: boolean;
  getPrimaryService(uuid: string): Promise<BleService>;
  disconnect(): void;
}
interface BleDevice {
  gatt?: { connected: boolean; connect(): Promise<BleServer>; disconnect(): void };
}
export interface BluetoothLike {
  requestDevice(options: { filters: Array<{ services: string[] }> }): Promise<BleDevice>;
}

/** A page could not be transferred intact after all attempts. Nothing from it is saved. */
export class TransferError extends Error {
  constructor(message: string) { super(message); this.name = "TransferError"; }
}

export interface BleOptions {
  /** Time allowed for one page attempt. */
  timeoutMs?: number;
  /** Delay between reads in read-only mode. */
  pollMs?: number;
  attempts?: number;
}

/** Copies the bytes: browsers may reuse the DataView buffer for the next notification. */
function bytesOf(view: DataView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Checks frame numbering, count and CRC. Throws TransferError on any mismatch. */
export function assemblePage(frames: Uint8Array[], end: Uint8Array): DevicePage {
  const e = decodeEndFrame(end);
  if (e.status === END_STATUS.badCommand) throw new TransferError("Device rejected the command");
  if (e.status === END_STATUS.storageError) throw new TransferError("Device storage error");
  if (frames.length !== e.count) throw new TransferError(`Expected ${e.count} frames, got ${frames.length}`);
  const all = new Uint8Array(frames.length * RECORD_SIZE);
  const records: DeviceRecord[] = [];
  frames.forEach((f, i) => {
    const { frameNo, record } = decodeFrame(f);
    if (frameNo !== i) throw new TransferError(`Frame ${i} missing or out of order`);
    all.set(f.subarray(2), i * RECORD_SIZE);
    records.push(record);
  });
  if (crc32(all) !== e.crc) throw new TransferError("CRC mismatch");
  const oldest = e.oldest.bootId === 0 && e.oldest.sequence === 0 ? null : e.oldest;
  return { records, more: e.status === END_STATUS.more, oldest };
}

export class NabtaBleTransport implements NabtaTransport {
  private server: BleServer | undefined;
  private device: BleDevice | undefined;
  private chars: { info: BleCharacteristic; control: BleCharacteristic; data: BleCharacteristic; live: BleCharacteristic } | undefined;
  private notifying = false;
  /** true once notifications failed: pages are then read frame by frame (report 6 read-only mode). */
  readMode = false;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly attempts: number;

  constructor(private readonly bluetooth?: BluetoothLike, options: BleOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.pollMs = options.pollMs ?? 0;
    this.attempts = options.attempts ?? 3;
  }

  static isAvailable(): boolean {
    return typeof navigator !== "undefined" && "bluetooth" in navigator;
  }

  async connect(): Promise<void> {
    const bt = this.bluetooth ?? (navigator as Navigator & { bluetooth?: BluetoothLike }).bluetooth;
    if (!bt) throw new Error("Web Bluetooth is unavailable in this browser");
    this.device = await bt.requestDevice({ filters: [{ services: [UUIDS.service] }] });
    if (!this.device.gatt) throw new Error("Selected device does not expose GATT");
    this.server = await this.device.gatt.connect();
    const service = await this.server.getPrimaryService(UUIDS.service);
    this.chars = {
      info: await service.getCharacteristic(UUIDS.info),
      control: await service.getCharacteristic(UUIDS.control),
      data: await service.getCharacteristic(UUIDS.data),
      live: await service.getCharacteristic(UUIDS.live)
    };
  }

  disconnect(): void {
    this.device?.gatt?.disconnect();
    this.server = undefined;
    this.chars = undefined;
    this.notifying = false;
  }

  private c() {
    if (!this.server?.connected || !this.chars) throw new Error("NABTA BLE is not connected");
    return this.chars;
  }

  private async write(input: Uint8Array): Promise<void> {
    const bytes = new Uint8Array(input) as Uint8Array<ArrayBuffer>;
    const control = this.c().control;
    if (control.writeValueWithResponse) await control.writeValueWithResponse(bytes);
    else if (control.writeValue) await control.writeValue(bytes);
    else throw new Error("Control characteristic is not writable");
  }

  async getInfo(): Promise<DeviceInfo> {
    return decodeInfo(bytesOf(await this.c().info.readValue()));
  }

  async getLive() {
    return decodeLive(bytesOf(await this.c().live.readValue()));
  }

  async setTime(unixSec: number): Promise<void> { await this.write(encodeSetTime(unixSec)); }
  async acknowledge(cursor: Cursor): Promise<void> { await this.write(encodeAck(cursor)); }

  async getPage(after: Cursor | null, limit: number): Promise<DevicePage> {
    let last: Error = new TransferError("transfer failed");
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      try {
        if (!this.readMode && !this.notifying) {
          try {
            await this.c().data.startNotifications();
            this.notifying = true;
          } catch {
            this.readMode = true;
          }
        }
        return this.readMode ? await this.pageByReads(after, limit) : await this.pageByNotify(after, limit);
      } catch (e) {
        if (!(e instanceof TransferError)) throw e;
        last = e;
      }
    }
    throw new TransferError(`${last.message} (after ${this.attempts} attempts)`);
  }

  private pageByNotify(after: Cursor | null, limit: number): Promise<DevicePage> {
    const data = this.c().data;
    return new Promise<DevicePage>((resolve, reject) => {
      const frames: Uint8Array[] = [];
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        data.removeEventListener("characteristicvaluechanged", onValue);
        fn();
      };
      const onValue = (event: Event) => {
        const v = (event.target as unknown as BleCharacteristic).value;
        if (!v) return;
        const b = bytesOf(v);
        if (isEndFrame(b)) {
          try { const page = assemblePage(frames, b); finish(() => resolve(page)); }
          catch (e) { finish(() => reject(e)); }
        } else if (b.length === FRAME_SIZE) {
          frames.push(b);
        } else {
          finish(() => reject(new TransferError(`Unexpected ${b.length}-byte notification`)));
        }
      };
      const timer = setTimeout(
        () => finish(() => reject(new TransferError("NABTA BLE transfer timed out"))), this.timeoutMs);
      data.addEventListener("characteristicvaluechanged", onValue);
      this.write(encodeRangeCommand(CMD.sync, after, limit)).catch(e => finish(() => reject(e)));
    });
  }

  private async pageByReads(after: Cursor | null, limit: number): Promise<DevicePage> {
    const data = this.c().data;
    await this.write(encodeRangeCommand(CMD.selectRead, after, limit));
    const frames: Uint8Array[] = [];
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      if (Date.now() > deadline) throw new TransferError("NABTA BLE transfer timed out");
      const b = bytesOf(await data.readValue());
      if (isEndFrame(b)) return assemblePage(frames, b);
      if (b.length !== FRAME_SIZE) throw new TransferError(`Unexpected ${b.length}-byte value`);
      frames.push(b);
      if (frames.length > limit) throw new TransferError("Device sent more frames than requested");
      if (this.pollMs) await sleep(this.pollMs);
    }
  }
}
