import { DeviceResetError, ingestPage, type IngestResult } from "./sync";
import { getSyncState } from "./db";
import { validateDeviceRecord, type DeviceRecord } from "./protocol";

/**
 * Local Wi-Fi fallback (approved design): the device's own page at
 * 192.168.4.1 offers the log as a CSV download, and the user imports the file
 * here. The PWA does not call the device over HTTP: an HTTPS page cannot fetch
 * http://192.168.4.1 (mixed content), and no extra component is needed.
 * Importing the same file twice is harmless (records are keyed by identity).
 */
export const DEVICE_CSV_HEADER =
  "device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags";

export interface ParsedDeviceCsv {
  deviceId: string;
  records: DeviceRecord[];
}

export function parseDeviceCsv(text: string): ParsedDeviceCsv {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter(l => l.trim() !== "");
  if (lines[0]?.trim() !== DEVICE_CSV_HEADER) {
    throw new Error("This file is not a NABTA device export (unexpected header)");
  }
  if (lines.length > 40_000) throw new Error("File is larger than a full device log");
  let deviceId = "";
  const records: DeviceRecord[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i]!.split(",");
    if (cells.length !== 8) throw new Error(`Line ${i + 1}: expected 8 columns`);
    const [id, ...nums] = cells as [string, ...string[]];
    if (!/^NBTA-[0-9A-F]{8}$/.test(id)) throw new Error(`Line ${i + 1}: invalid device id`);
    if (deviceId && id !== deviceId) throw new Error(`Line ${i + 1}: file mixes two devices`);
    deviceId = id;
    if (!nums.every(n => /^\d{1,10}$/.test(n))) throw new Error(`Line ${i + 1}: invalid number`);
    const [boot, seq, time, sensor, battery, raw, flags] = nums.map(Number) as number[];
    try {
      records.push(validateDeviceRecord({
        bootId: boot!, sequence: seq!, timeSec: time!, sensorMv: sensor!,
        batteryMv: battery!, rawAdc: raw!, flags: flags!
      }));
    } catch (e) {
      throw new Error(`Line ${i + 1}: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (!deviceId) throw new Error("The file contains no readings");
  return { deviceId, records };
}

export async function importDeviceCsv(text: string, plantId: string): Promise<IngestResult & { deviceId: string }> {
  const parsed = parseDeviceCsv(text);
  // Same guard as Bluetooth sync: a re-flashed device restarts its counters,
  // and importing its file would overwrite stored readings with the same identity.
  const state = await getSyncState(parsed.deviceId);
  const fileHighest = parsed.records.reduce((m, r) => Math.max(m, r.bootId), 0);
  if (state && fileHighest < state.highestBootId) {
    throw new DeviceResetError(parsed.deviceId, state.highestBootId, fileHighest);
  }
  // The export holds the whole device log in order, so its first record is
  // the oldest one the device still has.
  const oldest = parsed.records[0] ?? null;
  const result = await ingestPage(parsed.deviceId, {
    records: parsed.records,
    oldest: oldest ? { bootId: oldest.bootId, sequence: oldest.sequence } : null
  }, "wifi", plantId);
  return { ...result, deviceId: parsed.deviceId };
}
