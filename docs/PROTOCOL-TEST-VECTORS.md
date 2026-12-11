# Protocol validation vectors

These are software-only cases to implement in unit tests and simulator. They are not hardware results.

1. First record: deviceId NBTA-000001, bootId 1, sequence 0 is accepted.
2. Same tuple delivered twice: second delivery updates/idempotently overwrites the same record, never duplicates it.
3. Sequence 65535 then reboot bootId 2 sequence 0: both records coexist.
4. Same sequence on different bootId: both records coexist.
5. Missing sequence 8 between 7 and 9: do not ACK past 7 until 8 is received and persisted.
6. timestampMs null: preserve the record and sort by receivedAt for display.
7. sensorMv >= 2200: mark invalid; do not derive moisture.
8. Missing batteryMv: accept as null but flag battery unavailable.
9. Unknown protocol major: reject sync and show compatibility error.
10. Oversized BLE fragment / missing fragment / bad transferId: reject transfer; no persistence and no ACK.
