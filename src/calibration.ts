export type CalibrationResult =
  | { status: "valid"; moisturePercent: number }
  | { status: "invalid-calibration"; moisturePercent: null }
  | { status: "invalid-reading"; moisturePercent: null };

export function calculateMoisture(
  sensorMv: number,
  vDryMv: number,
  vWetMv: number
): CalibrationResult {
  if (![sensorMv, vDryMv, vWetMv].every(Number.isFinite) ||
      vDryMv - vWetMv < 300) {
    return { status: "invalid-calibration", moisturePercent: null };
  }

  if (sensorMv < 0 || sensorMv >= 2200) {
    return { status: "invalid-reading", moisturePercent: null };
  }

  const raw = 100 * (vDryMv - sensorMv) / (vDryMv - vWetMv);
  const moisturePercent = Math.min(100, Math.max(0, raw));
  return { status: "valid", moisturePercent };
}
