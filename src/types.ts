export interface Plant {
  id: string;
  name: string;
  species?: string;
  /** Where the plant is (e.g. "الحوش الأمامي"). */
  location?: string;
  notes?: string;
  /** Moisture % below which the plant is shown as needing water. Unset until the owner decides. */
  thresholdPercent?: number;
  createdAt: number;
  updatedAt: number;
}

/** Last device information seen by the phone (Bluetooth info characteristic). */
export interface DeviceSeen {
  deviceId: string;
  firmwareVersion: string;
  protocol: string;
  bootId: number;
  flags: number;
  seenAt: number;
}

export interface Calibration {
  plantId: string;
  vDryMv: number;
  vWetMv: number;
  calibratedAt: number;
  version: 1;
}

export interface Reading {
  /** Stable hardware identifier, not a display name. */
  deviceId: string;
  /** Persistent boot/session counter supplied by firmware. */
  bootId: number;
  /** 16-bit sequence number supplied by firmware; unique within bootId. */
  sequence: number;
  /** Unix timestamp in milliseconds; null until device time is synchronized. */
  timestampMs: number | null;
  moisturePercent: number | null;
  sensorMv: number;
  batteryMv: number | null;
  rawAdc: number;
  /** Device flag bits (protocol 1.1): 1 sensor over range, 2 battery low, 4 clock unset. */
  flags?: number;
  source: "ble" | "wifi" | "demo";
  receivedAt: number;
  quality: "valid" | "invalid" | "uncalibrated";
}

export interface SyncGap {
  afterBootId: number | null;
  afterSequence: number | null;
  nextBootId: number;
  nextSequence: number;
  /** true: the device log was full and dropped these records before the phone read them. */
  overwrittenOnDevice: boolean;
  detectedAt: number;
}

export interface SyncState {
  deviceId: string;
  /** Last record held locally with no unexplained hole before it (ACK cursor). */
  lastContiguousBootId: number | null;
  lastContiguousSequence: number | null;
  /** Last record received (pull cursor). Can be ahead of the ACK cursor after a gap. */
  lastReceivedBootId: number | null;
  lastReceivedSequence: number | null;
  /** Last cursor the device confirmed (ACK delivered). */
  lastAckedBootId: number | null;
  lastAckedSequence: number | null;
  /** Highest bootId ever seen from this device; a lower one means a re-flashed device. */
  highestBootId: number;
  gaps: SyncGap[];
  lastSyncAt: number | null;
  updatedAt: number;
}

export interface AppSetting {
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface NabtaDatabase {
  plants: Plant;
  calibrations: Calibration;
  readings: Reading;
  syncState: SyncState;
  settings: AppSetting;
}
