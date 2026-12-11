#include "nabta_core.h"

#include <stdio.h>
#include <string.h>

namespace nabta {

// ------------------------------------------------------------------- bytes
void putU16(uint8_t* p, uint16_t v) { p[0] = v & 0xFF; p[1] = v >> 8; }
void putU32(uint8_t* p, uint32_t v) {
  p[0] = v & 0xFF; p[1] = (v >> 8) & 0xFF; p[2] = (v >> 16) & 0xFF; p[3] = v >> 24;
}
uint16_t getU16(const uint8_t* p) { return uint16_t(p[0] | (p[1] << 8)); }
uint32_t getU32(const uint8_t* p) {
  return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}

void encodeRecord(const Record& r, uint8_t out[RECORD_SIZE]) {
  putU16(out + 0, r.bootId);
  putU16(out + 2, r.sequence);
  putU32(out + 4, r.timeSec);
  putU16(out + 8, r.sensorMv);
  putU16(out + 10, r.batteryMv);
  putU16(out + 12, r.rawAdc);
}

Record decodeRecord(const uint8_t in[RECORD_SIZE]) {
  Record r;
  r.bootId = getU16(in + 0);
  r.sequence = getU16(in + 2);
  r.timeSec = getU32(in + 4);
  r.sensorMv = getU16(in + 8);
  r.batteryMv = getU16(in + 10);
  r.rawAdc = getU16(in + 12);
  return r;
}

// IEEE 802.3 CRC-32 (same as zlib / PNG). crc32Update(0, "123456789") = 0xCBF43926.
uint32_t crc32Update(uint32_t crc, const uint8_t* data, size_t len) {
  crc = ~crc;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int k = 0; k < 8; ++k) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
  }
  return ~crc;
}

int compareCursor(uint16_t bootA, uint16_t seqA, uint16_t bootB, uint16_t seqB) {
  if (bootA != bootB) return bootA < bootB ? -1 : 1;
  if (seqA != seqB) return seqA < seqB ? -1 : 1;
  return 0;
}

// ------------------------------------------------------------- measurement
uint16_t batteryMvFromPin(uint16_t pinMv) {
  uint32_t v = (uint32_t(pinMv) * BATTERY_DIV_NUM + BATTERY_DIV_DEN / 2) / BATTERY_DIV_DEN;
  return v > 0xFFFF ? 0xFFFF : uint16_t(v);
}

Record makeRecord(uint16_t bootId, uint16_t sequence, uint32_t timeSec,
                  uint16_t sensorPinMv, uint16_t rawAdcAvg, uint16_t batteryPinMv,
                  bool batteryMeasured) {
  Record r;
  r.bootId = bootId;
  r.sequence = sequence;
  r.timeSec = timeSec;
  r.sensorMv = sensorPinMv;
  uint16_t flags = 0;
  if (sensorPinMv >= SENSOR_PIN_INVALID_MV) flags |= FLAG_SENSOR_OVER_RANGE;
  if (batteryMeasured) {
    r.batteryMv = batteryMvFromPin(batteryPinMv);
    if (r.batteryMv == 0) r.batteryMv = 1;  // 0 is reserved for "unavailable"
    if (r.batteryMv < BATTERY_WARN_MV) flags |= FLAG_BATTERY_LOW;
  } else {
    r.batteryMv = 0;
  }
  if (timeSec == 0) flags |= FLAG_TIME_UNSET;
  r.rawAdc = uint16_t((rawAdcAvg > RAW_MASK ? RAW_MASK : rawAdcAvg) | flags);
  return r;
}

RadioPolicy radioPolicy(uint16_t batteryMv) {
  // batteryMv == 0 means the reading is unavailable: do not block the radio on
  // a missing measurement, the low-battery flag is simply not raised.
  if (batteryMv != 0 && batteryMv < BATTERY_NO_RADIO_MV) return RadioPolicy::BlockedLowBattery;
  return RadioPolicy::Allowed;
}

// ----------------------------------------------------------------- identity
IdentityResult decideIdentity(const IdentityInput& in) {
  IdentityResult res{true, 0, 0, false};
  bool useRtc = in.wokeFromDeepSleep && in.rtcStateValid;
  if (useRtc && in.logHasRecords) {
    // The flash log must not already contain this identity or a newer one.
    if (in.rtcNextSequence == 0 ||
        compareCursor(in.logLastBootId, in.logLastSequence, in.rtcBootId,
                      uint16_t(in.rtcNextSequence - 1)) > 0) {
      useRtc = false;
    }
  }
  if (useRtc && in.rtcNextSequence <= 0xFFFF) {
    res.bootId = in.rtcBootId;
    res.nextSequence = uint16_t(in.rtcNextSequence);
    return res;
  }
  // Cold start, invalid RTC state, inconsistent state or sequence wrap:
  // open a new boot session above everything seen before.
  uint32_t base = in.nvsLastBootId;
  if (in.logHasRecords && in.logLastBootId > base) base = in.logLastBootId;
  if (useRtc && in.rtcBootId > base) base = in.rtcBootId;
  if (base >= 0xFFFF) {
    res.ok = false;  // 65535 sessions used: stop logging rather than reuse identities
    return res;
  }
  res.bootId = uint16_t(base + 1);
  res.nextSequence = 0;
  res.mustPersistBootId = true;
  return res;
}

// ----------------------------------------------------------------- schedule
SampleDecision decideSample(bool coldStart, uint64_t nowUs, uint64_t nextSampleUs) {
  if (coldStart) return {true, nowUs + SAMPLE_INTERVAL_US};
  if (nowUs + SAMPLE_EARLY_TOLERANCE_US < nextSampleUs) return {false, nextSampleUs};
  uint64_t next = nextSampleUs + SAMPLE_INTERVAL_US;
  if (next <= nowUs + SAMPLE_EARLY_TOLERANCE_US) next = nowUs + SAMPLE_INTERVAL_US;  // skip missed slots
  return {true, next};
}

uint64_t sleepUntilUs(uint64_t nowUs, uint64_t nextSampleUs) {
  if (nextSampleUs <= nowUs + 1000000ull) return 1000000ull;
  uint64_t d = nextSampleUs - nowUs;
  return d > SAMPLE_INTERVAL_US ? SAMPLE_INTERVAL_US : d;
}

bool samplingAllowed(uint16_t batteryMv) { return batteryMv == 0 || batteryMv >= BATTERY_NO_RADIO_MV; }

void RadioWindow::activity(uint32_t nowMs) {
  if (!open_) return;
  uint32_t want = nowMs + extend_;
  uint32_t capAt = start_ + cap_;
  if (int32_t(want - capAt) > 0) want = capAt;
  if (int32_t(want - deadline_) > 0) deadline_ = want;
}

// ------------------------------------------------------------------- button
Press classifyPress(uint32_t heldMs) {
  if (heldMs >= LONG_PRESS_MIN_MS) return Press::Long;
  if (heldMs >= SHORT_PRESS_MIN_MS && heldMs <= SHORT_PRESS_MAX_MS) return Press::Short;
  return Press::None;  // bounce, or an ambiguous 2-5 s press
}

// -------------------------------------------------------------- record log
namespace {
constexpr uint32_t LOG_MAGIC = 0x314C424E;  // "NBL1"
constexpr uint16_t LOG_VERSION = 2;  // 2: spare slots stored in the header
}

// Physical slots = capacity + spare (>= 1). The slot written next is always
// outside the window of valid records, so an interrupted append can never
// damage a record that the header already counts.

bool RecordLog::writeHeader() {
  uint8_t h[HEADER_SIZE] = {0};
  uint32_t gen = gen_ + 1;
  putU32(h + 0, LOG_MAGIC);
  putU16(h + 4, LOG_VERSION);
  putU16(h + 6, RECORD_SIZE);
  putU32(h + 8, cap_);
  putU32(h + 12, gen);
  putU32(h + 16, total_);
  h[20] = hasAck_ ? 1 : 0;
  putU16(h + 22, ackBoot_);
  putU16(h + 24, ackSeq_);
  putU16(h + 26, uint16_t(spare_));
  putU32(h + 28, crc32Update(0, h, 28));
  uint32_t off = (gen & 1) ? HEADER_SIZE : 0;
  if (!st_.write(off, h, HEADER_SIZE) || !st_.flush()) return false;
  gen_ = gen;
  return true;
}

bool RecordLog::begin() {
  if (cap_ == 0 || spare_ > 0xFFFF) return false;
  bool found = false;
  for (int i = 0; i < 2; ++i) {
    uint8_t h[HEADER_SIZE];
    if (!st_.read(i * HEADER_SIZE, h, HEADER_SIZE)) continue;
    if (getU32(h) != LOG_MAGIC || getU16(h + 4) != LOG_VERSION || getU16(h + 6) != RECORD_SIZE ||
        getU32(h + 8) != cap_ || getU16(h + 26) != uint16_t(spare_) ||
        getU32(h + 28) != crc32Update(0, h, 28)) continue;
    uint32_t gen = getU32(h + 12);
    if (!found || gen > gen_) {
      found = true;
      gen_ = gen;
      total_ = getU32(h + 16);
      hasAck_ = h[20] == 1;
      ackBoot_ = getU16(h + 22);
      ackSeq_ = getU16(h + 24);
    }
  }
  if (found) return true;
  gen_ = 0; total_ = 0; hasAck_ = false; ackBoot_ = ackSeq_ = 0;
  return writeHeader();
}

uint32_t RecordLog::count() const { return total_ < cap_ ? total_ : cap_; }

bool RecordLog::append(const Record& r) {
  uint8_t buf[RECORD_SIZE];
  encodeRecord(r, buf);
  uint32_t slot = total_ % physicalSlots();
  if (!st_.write(DATA_OFFSET + slot * RECORD_SIZE, buf, RECORD_SIZE) || !st_.flush()) return false;
  ++total_;
  if (!writeHeader()) { --total_; return false; }
  return true;
}

bool RecordLog::get(uint32_t i, Record& out) const {
  uint32_t n = count();
  if (i >= n) return false;
  uint32_t abs = total_ - n + i;
  uint32_t slot = abs % physicalSlots();
  uint8_t buf[RECORD_SIZE];
  if (!st_.read(DATA_OFFSET + slot * RECORD_SIZE, buf, RECORD_SIZE)) return false;
  out = decodeRecord(buf);
  return true;
}

bool RecordLog::newest(Record& out) const { return count() > 0 && get(count() - 1, out); }
bool RecordLog::oldest(Record& out) const { return count() > 0 && get(0, out); }

uint32_t RecordLog::firstAfter(uint16_t bootId, uint16_t seq) const {
  uint32_t lo = 0, hi = count();
  while (lo < hi) {
    uint32_t mid = lo + (hi - lo) / 2;
    Record r;
    if (!get(mid, r)) return count();
    if (compareCursor(r.bootId, r.sequence, bootId, seq) <= 0) lo = mid + 1; else hi = mid;
  }
  return lo;
}

bool RecordLog::setAck(uint16_t bootId, uint16_t seq) {
  bool oldHas = hasAck_;
  uint16_t ob = ackBoot_, os = ackSeq_;
  hasAck_ = true; ackBoot_ = bootId; ackSeq_ = seq;
  if (!writeHeader()) { hasAck_ = oldHas; ackBoot_ = ob; ackSeq_ = os; return false; }
  return true;
}

// ------------------------------------------------------------ BLE protocol
void encodeFrame(uint16_t frameNo, const Record& r, uint8_t out[FRAME_SIZE]) {
  putU16(out, frameNo);
  encodeRecord(r, out + 2);
}

void encodeEndFrame(uint16_t count, uint32_t crc, uint8_t status, uint16_t oldestBoot,
                    uint16_t oldestSeq, uint8_t out[END_FRAME_SIZE]) {
  putU16(out + 0, END_FRAME_MARK);
  putU16(out + 2, count);
  putU32(out + 4, crc);
  out[8] = status;
  putU16(out + 9, oldestBoot);
  putU16(out + 11, oldestSeq);
}

void encodeInfo(uint32_t deviceId32, uint16_t bootId, uint8_t flags, uint8_t out[INFO_SIZE]) {
  out[0] = PROTOCOL_MAJOR; out[1] = PROTOCOL_MINOR;
  out[2] = FW_MAJOR; out[3] = FW_MINOR; out[4] = FW_PATCH;
  out[5] = flags;
  putU32(out + 6, deviceId32);
  putU16(out + 10, bootId);
  putU16(out + 12, uint16_t(SAMPLE_INTERVAL_SEC));
  putU16(out + 14, 0);  // reserved; the device clock is on the Live characteristic
}

void encodeLive(const Record& newest, bool hasRecord, uint32_t nowSec, uint8_t out[LIVE_SIZE]) {
  if (hasRecord) {
    encodeRecord(newest, out);
  } else {
    memset(out, 0, RECORD_SIZE);
  }
  putU32(out + RECORD_SIZE, nowSec);
}

bool SyncSession::parseRange(const uint8_t* d, size_t len, uint32_t& start, uint16_t& max) {
  if (len != 8 || d[1] > 1) return false;
  max = getU16(d + 6);
  if (max == 0 || max > MAX_RECORDS_PER_SYNC) return false;
  start = d[1] ? log_.firstAfter(getU16(d + 2), getU16(d + 4)) : 0;
  return true;
}

static void oldestCursor(RecordLog& log, uint16_t& b, uint16_t& s) {
  Record r;
  if (log.oldest(r)) { b = r.bootId; s = r.sequence; } else { b = 0; s = 0; }
}

CommandEffects SyncSession::handle(const uint8_t* d, size_t len, FrameSink& sink) {
  CommandEffects fx;
  uint8_t end[END_FRAME_SIZE];
  uint16_t ob, os;
  oldestCursor(log_, ob, os);
  if (len == 0) { fx.bad = true; return fx; }

  switch (d[0]) {
    case CMD_SYNC: {
      uint32_t start; uint16_t max;
      if (!parseRange(d, len, start, max)) break;
      uint32_t n = log_.count();
      uint32_t stop = start + max < n ? start + max : n;
      uint32_t crc = 0;
      uint16_t frameNo = 0;
      uint8_t status = END_OK;
      for (uint32_t i = start; i < stop; ++i) {
        Record r;
        if (!log_.get(i, r)) { status = END_STORAGE_ERROR; break; }
        uint8_t frame[FRAME_SIZE];
        encodeFrame(frameNo, r, frame);
        if (!sink.send(frame, FRAME_SIZE)) return fx;  // link lost: client will retry
        crc = crc32Update(crc, frame + 2, RECORD_SIZE);
        ++frameNo;
      }
      if (status == END_OK && stop < n) status = END_MORE;
      encodeEndFrame(frameNo, crc, status, ob, os, end);
      sink.send(end, END_FRAME_SIZE);
      return fx;
    }
    case CMD_SELECT_READ: {
      uint32_t start; uint16_t max;
      if (!parseRange(d, len, start, max)) break;
      uint32_t n = log_.count();
      readActive_ = true;
      readIndex_ = start;
      readEnd_ = start + max < n ? start + max : n;
      readMore_ = readEnd_ < n;
      readFrame_ = 0;
      readCrc_ = 0;
      return fx;
    }
    case CMD_ACK: {
      if (len != 5) break;
      uint16_t b = getU16(d + 1), s = getU16(d + 3);
      Record newest;
      if (!log_.newest(newest) || compareCursor(b, s, newest.bootId, newest.sequence) > 0) break;
      if (!log_.setAck(b, s)) break;
      fx.acked = true;
      return fx;
    }
    case CMD_SET_TIME: {
      if (len != 5) break;
      uint32_t t = getU32(d + 1);
      if (t < 1700000000u) break;  // before Nov 2023: certainly not a real clock
      fx.timeSet = true;
      fx.timeSec = t;
      return fx;
    }
    case CMD_KEEPALIVE:
      if (len != 1) break;
      fx.keepAlive = true;
      return fx;
    default:
      break;
  }
  fx.bad = true;
  encodeEndFrame(0, 0, END_BAD_COMMAND, ob, os, end);
  sink.send(end, END_FRAME_SIZE);
  return fx;
}

size_t SyncSession::readNext(uint8_t* out, size_t cap) {
  uint16_t ob, os;
  oldestCursor(log_, ob, os);
  if (readActive_ && readIndex_ < readEnd_) {
    if (cap < FRAME_SIZE) return 0;
    Record r;
    if (!log_.get(readIndex_, r)) {
      readActive_ = false;
      if (cap < END_FRAME_SIZE) return 0;
      encodeEndFrame(readFrame_, readCrc_, END_STORAGE_ERROR, ob, os, out);
      return END_FRAME_SIZE;
    }
    encodeFrame(readFrame_, r, out);
    readCrc_ = crc32Update(readCrc_, out + 2, RECORD_SIZE);
    ++readFrame_;
    ++readIndex_;
    return FRAME_SIZE;
  }
  if (cap < END_FRAME_SIZE) return 0;
  encodeEndFrame(readActive_ ? readFrame_ : 0, readActive_ ? readCrc_ : 0,
                 readActive_ && readMore_ ? END_MORE : END_OK, ob, os, out);
  readActive_ = false;
  return END_FRAME_SIZE;
}

// --------------------------------------------------------------------- CSV
size_t csvRow(const char* deviceId, const Record& r, char* buf, size_t cap) {
  int n = snprintf(buf, cap, "%s,%u,%u,%lu,%u,%u,%u,%u\r\n", deviceId, unsigned(r.bootId),
                   unsigned(r.sequence), static_cast<unsigned long>(r.timeSec),
                   unsigned(r.sensorMv), unsigned(r.batteryMv), unsigned(r.rawAdc & RAW_MASK),
                   unsigned(r.rawAdc >> 12));
  if (n < 0 || size_t(n) >= cap) return 0;
  return size_t(n);
}

void formatDeviceId(uint32_t deviceId32, char out[14]) {
  snprintf(out, 14, "NBTA-%08lX", static_cast<unsigned long>(deviceId32));
}

}  // namespace nabta
