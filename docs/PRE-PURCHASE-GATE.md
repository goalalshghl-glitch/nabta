# NABTA — Pre-purchase Gate Checklist

Decision status: NOT APPROVED YET. This document is a readiness checklist, not permission to purchase.

## Must be complete before presenting a purchase decision
- [x] Hardware architecture and GPIO allocation frozen.
- [x] Initial bill of materials and quantities drafted.
- [x] Local PWA data model and first UI package created.
- [x] Measurement and calibration approach documented.
- [x] Protocol v1 draft prepared, including rollover-safe record identity.
- [~] Firmware source implemented and reviewed. Core: host-tested. Board layer: written, type-checked against stubs only, never compiled for ESP32.
- [x] PWA transports implemented: BLE (protocol 1.1) and Wi-Fi via device page + CSV import.
- [x] End-to-end simulator tests pass without physical hardware (52 PWA tests incl. PWA ↔ C++ core; host tests).
- [x] Pin map, divider ratios, MOSFET gate polarity and ADC constants cross-checked against report 6 + closing annex.
- [ ] Supplier evidence confirms exact TLC555I sensor board and protected LiPo model.
- [ ] Current delivered-price comparison (item, shipping, VAT, seller, stock, return terms).
- [ ] Final risk register and test procedure reviewed.
- [ ] Final report explicitly states hardware tests are pending purchase.

## What cannot be proven before purchase
- Actual battery protection behavior and cell condition.
- Sensor current, stabilization time, and real output range.
- Sleep current and 72-hour runtime.
- Actual ADC/divider error and analog noise.
- Enclosure temperature and water ingress performance.
- Real BLE range and browser compatibility at the tree.
- Real Wi-Fi local sync behavior on the physical board.

## Purchase decision rule
Only after all pre-purchase software, documentation, sourcing, and design checks are complete, prepare a final recommendation with exact quantities and total delivered cost. Stop and wait for Ali's explicit authorization. No order, payment, checkout, or substitution is allowed without that separate authorization.
