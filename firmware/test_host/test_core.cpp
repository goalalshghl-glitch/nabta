// Host-side simulation tests for the NABTA firmware core.
// Build & run: see firmware/test_host/run.sh. These run on a PC, not on the
// XIAO ESP32C3; they prove logic, not hardware behaviour.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <string>
#include <vector>

#include "../src/nabta_core.h"

using namespace nabta;

static int g_checks = 0, g_failed = 0;
#define CHECK(cond)                                                               \
  do {                                                                            \
    ++g_checks;                                                                   \
    if (!(cond)) {                                                                \
      ++g_failed;                                                                 \
      std::fprintf(stderr, "FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond);        \
    }                                                                             \
  } while (0)

// RAM storage with optional fault injection.
class RamStorage : public Storage {
 public:
  explicit RamStorage(size_t n) : mem(n, 0xFF) {}
  std::vector<uint8_t> mem;
  int failWritesAfter = -1;  // -1 = never fail
  bool read(uint32_t off, uint8_t* b, size_t len) override {
    if (off + len > mem.size()) return false;
    std::memcpy(b, mem.data() + off, len);
    return true;
  }
  bool write(uint32_t off, const uint8_t* b, size_t len) override {
    if (failWritesAfter == 0) return false;
    if (failWritesAfter > 0) --failWritesAfter;
    if (off + len > mem.size()) return false;
    std::memcpy(mem.data() + off, b, len);
    return true;
  }
  bool flush() override { return true; }
};

class VecSink : public FrameSink {
 public:
  std::vector<std::vector<uint8_t>> frames;
  int dropAfter = -1;  // simulate link loss
  bool send(const uint8_t* d, size_t n) override {
    if (dropAfter == 0) return false;
    if (dropAfter > 0) --dropAfter;
    frames.emplace_back(d, d + n);
    return true;
  }
};

static Record rec(uint16_t b, uint16_t s, uint16_t mv = 1500) {
  return makeRecord(b, s, 1800000000u + s * 900u, mv, 1800, 1950, true);
}

static std::string hex(const uint8_t* d, size_t n) {
  static const char* h = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < n; ++i) { s += h[d[i] >> 4]; s += h[d[i] & 15]; }
  return s;
}

static void testCrcAndCodec() {
  const char* v = "123456789";
  CHECK(crc32Update(0, reinterpret_cast<const uint8_t*>(v), 9) == 0xCBF43926u);
  // Incremental CRC equals one-shot CRC.
  uint32_t c = crc32Update(0, reinterpret_cast<const uint8_t*>(v), 4);
  c = crc32Update(c, reinterpret_cast<const uint8_t*>(v) + 4, 5);
  CHECK(c == 0xCBF43926u);

  Record r = makeRecord(0x0102, 0x0304, 0x05060708, 1432, 1774, 1945, true);
  uint8_t b[RECORD_SIZE];
  encodeRecord(r, b);
  CHECK(b[0] == 0x02 && b[1] == 0x01 && b[2] == 0x04 && b[3] == 0x03);
  CHECK(b[4] == 0x08 && b[7] == 0x05);
  Record d = decodeRecord(b);
  CHECK(d.bootId == r.bootId && d.sequence == r.sequence && d.timeSec == r.timeSec);
  CHECK(d.sensorMv == 1432 && d.batteryMv == 3890 && (d.rawAdc & RAW_MASK) == 1774);
  CHECK(RECORD_SIZE == 14 && FRAME_SIZE == 16 && END_FRAME_SIZE <= 20 && INFO_SIZE <= 20 &&
        LIVE_SIZE <= 20);
}

static void testMeasurement() {
  CHECK(batteryMvFromPin(2100) == 4200);
  CHECK(batteryMvFromPin(1500) == 3000);
  Record over = makeRecord(1, 0, 0, 2200, 5000, 2000, true);
  CHECK(over.rawAdc & FLAG_SENSOR_OVER_RANGE);
  CHECK((over.rawAdc & RAW_MASK) == RAW_MASK);  // clamped to 12 bits
  CHECK(over.rawAdc & FLAG_TIME_UNSET);
  Record ok = makeRecord(1, 0, 1800000000u, 2199, 100, 1900, true);
  CHECK(!(ok.rawAdc & FLAG_SENSOR_OVER_RANGE));
  CHECK(!(ok.rawAdc & FLAG_BATTERY_LOW) && ok.batteryMv == 3800);
  Record low = makeRecord(1, 0, 1800000000u, 1000, 100, 1790, true);
  CHECK(low.batteryMv == 3580 && (low.rawAdc & FLAG_BATTERY_LOW));
  Record nobat = makeRecord(1, 0, 1800000000u, 1000, 100, 0, false);
  CHECK(nobat.batteryMv == 0 && !(nobat.rawAdc & FLAG_BATTERY_LOW));
  CHECK(radioPolicy(3399) == RadioPolicy::BlockedLowBattery);
  CHECK(radioPolicy(3400) == RadioPolicy::Allowed);
  CHECK(radioPolicy(0) == RadioPolicy::Allowed);
}

static void testIdentity() {
  IdentityInput in{};
  // Cold start.
  in.nvsLastBootId = 5;
  IdentityResult r = decideIdentity(in);
  CHECK(r.ok && r.bootId == 6 && r.nextSequence == 0 && r.mustPersistBootId);
  // Normal deep-sleep wake keeps the session.
  in = {};
  in.wokeFromDeepSleep = true; in.rtcStateValid = true;
  in.rtcBootId = 6; in.rtcNextSequence = 41; in.nvsLastBootId = 6;
  in.logHasRecords = true; in.logLastBootId = 6; in.logLastSequence = 40;
  r = decideIdentity(in);
  CHECK(r.ok && r.bootId == 6 && r.nextSequence == 41 && !r.mustPersistBootId);
  // Wake with corrupted RTC memory -> new session.
  in.rtcStateValid = false;
  r = decideIdentity(in);
  CHECK(r.bootId == 7 && r.nextSequence == 0 && r.mustPersistBootId);
  // RTC state older than the flash log (would duplicate an identity) -> new session.
  in.rtcStateValid = true; in.logLastSequence = 41;
  r = decideIdentity(in);
  CHECK(r.bootId == 7 && r.nextSequence == 0);
  // 16-bit sequence exhausted -> new session, never wrap to 0 in the same boot.
  in = {};
  in.wokeFromDeepSleep = true; in.rtcStateValid = true;
  in.rtcBootId = 9; in.rtcNextSequence = 65536; in.nvsLastBootId = 9;
  in.logHasRecords = true; in.logLastBootId = 9; in.logLastSequence = 65535;
  r = decideIdentity(in);
  CHECK(r.ok && r.bootId == 10 && r.nextSequence == 0 && r.mustPersistBootId);
  // NVS lost (e.g. erased) but the log survived -> continue above the log.
  in = {};
  in.nvsLastBootId = 0; in.logHasRecords = true; in.logLastBootId = 30; in.logLastSequence = 3;
  r = decideIdentity(in);
  CHECK(r.bootId == 31);
  // Counter exhausted -> refuse rather than reuse identities.
  in = {};
  in.nvsLastBootId = 0xFFFF;
  r = decideIdentity(in);
  CHECK(!r.ok);
}

static void testButton() {
  CHECK(classifyPress(20) == Press::None);
  CHECK(classifyPress(50) == Press::Short);
  CHECK(classifyPress(2000) == Press::Short);
  CHECK(classifyPress(3000) == Press::None);
  CHECK(classifyPress(5000) == Press::Long);
}

static void testLogBasics() {
  const uint32_t cap = 5;
  RamStorage st(RecordLog::storageBytes(cap) + RECORD_SIZE);
  {
    RecordLog log(st, cap);
    CHECK(log.begin());
    CHECK(log.count() == 0);
    for (uint16_t i = 0; i < 3; ++i) CHECK(log.append(rec(1, i)));
    CHECK(log.count() == 3);
  }
  {  // Reopen: state survives "reboot".
    RecordLog log(st, cap);
    CHECK(log.begin());
    CHECK(log.count() == 3);
    Record r;
    CHECK(log.newest(r) && r.sequence == 2);
    for (uint16_t i = 3; i < 12; ++i) CHECK(log.append(rec(1, i)));
    CHECK(log.count() == 5 && log.totalWritten() == 12);
    CHECK(log.oldest(r) && r.sequence == 7);
    CHECK(log.newest(r) && r.sequence == 11);
    CHECK(log.firstAfter(1, 8) == 2);
    CHECK(log.firstAfter(0, 0) == 0);
    CHECK(log.firstAfter(1, 11) == 5);
    CHECK(log.setAck(1, 9));
  }
  {
    RecordLog log(st, cap);
    CHECK(log.begin());
    CHECK(log.hasAck() && log.ackBoot() == 1 && log.ackSeq() == 9);
    CHECK(log.count() == 5);  // ACK never deletes records
  }
}

static void testLogPowerLoss() {
  const uint32_t cap = 4;
  RamStorage st(RecordLog::storageBytes(cap) + RECORD_SIZE);
  RecordLog log(st, cap);
  CHECK(log.begin());
  for (uint16_t i = 0; i < 6; ++i) CHECK(log.append(rec(2, i)));  // full, wrapped
  std::vector<uint8_t> before = st.mem;
  // Power cut after the record write, before the header write.
  st.failWritesAfter = 1;
  CHECK(!log.append(rec(2, 6)));
  st.failWritesAfter = -1;
  RecordLog reopened(st, cap);
  CHECK(reopened.begin());
  CHECK(reopened.count() == 4);
  Record r;
  for (uint32_t i = 0; i < 4; ++i) {
    CHECK(reopened.get(i, r) && r.bootId == 2 && r.sequence == 2 + i);  // window intact
  }
  // Corrupt the newest header: the other (older) header is used, losing at
  // most the last append, never earlier data.
  RamStorage st2(RecordLog::storageBytes(cap) + RECORD_SIZE);
  RecordLog l2(st2, cap);
  CHECK(l2.begin());
  for (uint16_t i = 0; i < 3; ++i) CHECK(l2.append(rec(3, i)));
  // gen after begin=1, after 3 appends=4 -> newest header in slot 0.
  st2.mem[0 + 16] ^= 0xFF;  // damage header A
  RecordLog l3(st2, cap);
  CHECK(l3.begin());
  CHECK(l3.count() == 2);
  CHECK(l3.get(1, r) && r.sequence == 1);
  // Storage refusing writes: append reports failure and count stays.
  RamStorage st3(RecordLog::storageBytes(cap) + RECORD_SIZE);
  RecordLog l4(st3, cap);
  CHECK(l4.begin());
  st3.failWritesAfter = 0;
  CHECK(!l4.append(rec(4, 0)));
  CHECK(l4.count() == 0);
}

static uint32_t crcOfFrames(const std::vector<std::vector<uint8_t>>& f, size_t n) {
  uint32_t c = 0;
  for (size_t i = 0; i < n; ++i) c = crc32Update(c, f[i].data() + 2, RECORD_SIZE);
  return c;
}

static void testSyncSession() {
  const uint32_t cap = 50;
  RamStorage st(RecordLog::storageBytes(cap) + RECORD_SIZE);
  RecordLog log(st, cap);
  CHECK(log.begin());
  for (uint16_t i = 0; i < 30; ++i) CHECK(log.append(rec(1, i)));
  for (uint16_t i = 0; i < 5; ++i) CHECK(log.append(rec(2, i)));
  SyncSession s(log);

  // Sync from the start, 20 records.
  VecSink sink;
  uint8_t cmd[8] = {CMD_SYNC, 0, 0, 0, 0, 0, 0, 0};
  putU16(cmd + 6, 20);
  s.handle(cmd, 8, sink);
  CHECK(sink.frames.size() == 21);
  for (size_t i = 0; i < 20; ++i) {
    CHECK(sink.frames[i].size() == FRAME_SIZE && getU16(sink.frames[i].data()) == i);
    CHECK(decodeRecord(sink.frames[i].data() + 2).sequence == i);
  }
  const auto& e = sink.frames[20];
  CHECK(e.size() == END_FRAME_SIZE && getU16(e.data()) == END_FRAME_MARK);
  CHECK(getU16(e.data() + 2) == 20 && getU32(e.data() + 4) == crcOfFrames(sink.frames, 20));
  CHECK(e[8] == END_MORE && getU16(e.data() + 9) == 1 && getU16(e.data() + 11) == 0);

  // Continue after cursor (1,19): 10 of boot 1 + 5 of boot 2, then done.
  VecSink s2;
  cmd[1] = 1; putU16(cmd + 2, 1); putU16(cmd + 4, 19); putU16(cmd + 6, 100);
  s.handle(cmd, 8, s2);
  CHECK(s2.frames.size() == 16);
  CHECK(decodeRecord(s2.frames[0].data() + 2).sequence == 20);
  Record last = decodeRecord(s2.frames[14].data() + 2);
  CHECK(last.bootId == 2 && last.sequence == 4);
  CHECK(s2.frames[15][8] == END_OK && getU16(s2.frames[15].data() + 2) == 15);

  // Nothing new.
  VecSink s3;
  putU16(cmd + 2, 2); putU16(cmd + 4, 4);
  s.handle(cmd, 8, s3);
  CHECK(s3.frames.size() == 1 && getU16(s3.frames[0].data() + 2) == 0 && s3.frames[0][8] == END_OK);

  // Malformed commands get an explicit error end-frame (client never hangs).
  VecSink s4;
  uint8_t bad1[3] = {CMD_SYNC, 0, 0};
  CommandEffects fx = s.handle(bad1, 3, s4);
  CHECK(fx.bad && s4.frames.size() == 1 && s4.frames[0][8] == END_BAD_COMMAND);
  uint8_t zeroMax[8] = {CMD_SYNC, 0, 0, 0, 0, 0, 0, 0};
  fx = s.handle(zeroMax, 8, s4);
  CHECK(fx.bad);
  uint8_t unknown[1] = {0x7F};
  CHECK(s.handle(unknown, 1, s4).bad);

  // ACK: valid cursor accepted, future cursor rejected.
  uint8_t ack[5] = {CMD_ACK};
  putU16(ack + 1, 2); putU16(ack + 3, 4);
  CHECK(s.handle(ack, 5, s4).acked && log.ackBoot() == 2 && log.ackSeq() == 4);
  putU16(ack + 3, 5);
  CHECK(s.handle(ack, 5, s4).bad);
  CHECK(log.count() == 35);

  // SET_TIME: plausible clock accepted, absurd one rejected.
  uint8_t tm[5] = {CMD_SET_TIME};
  putU32(tm + 1, 1800000000u);
  fx = s.handle(tm, 5, s4);
  CHECK(fx.timeSet && fx.timeSec == 1800000000u);
  putU32(tm + 1, 1000);
  CHECK(s.handle(tm, 5, s4).bad);

  // Link lost mid-transfer: no end frame -> client sees a short transfer.
  VecSink s5;
  s5.dropAfter = 5;
  cmd[1] = 0; putU16(cmd + 6, 20);
  s.handle(cmd, 8, s5);
  CHECK(s5.frames.size() == 5);

  // Read fallback returns exactly the same bytes as the notification stream.
  uint8_t sel[8] = {CMD_SELECT_READ, 0, 0, 0, 0, 0, 0, 0};
  putU16(sel + 6, 20);
  VecSink unused;
  CHECK(!s.handle(sel, 8, unused).bad && unused.frames.empty());
  std::vector<std::vector<uint8_t>> rd;
  for (int i = 0; i < 30; ++i) {
    uint8_t buf[20];
    size_t n = s.readNext(buf, sizeof buf);
    rd.emplace_back(buf, buf + n);
    if (n == END_FRAME_SIZE) break;
  }
  CHECK(rd.size() == 21);
  for (size_t i = 0; i < 21; ++i) CHECK(rd[i] == sink.frames[i]);
}

// Simulated week: deep-sleep cycles every 15 min, random cold reboots, the
// identity logic and the log together must yield strictly increasing unique
// identities, and paged sync must deliver every record exactly once.
static void testWeekSimulation() {
  const uint32_t cap = LOG_CAPACITY;
  RamStorage st(RecordLog::storageBytes(cap) + RECORD_SIZE);
  std::mt19937 rng(1234);
  uint32_t nvsBoot = 0;
  bool rtcValid = false;
  uint16_t rtcBoot = 0;
  uint32_t rtcNext = 0;
  int coldBoots = 0;
  for (int wake = 0; wake < 672; ++wake) {
    bool cold = wake == 0 || (rng() % 97 == 0);  // occasional brown-out/crash
    if (cold) { rtcValid = false; ++coldBoots; }
    RecordLog log(st, cap);
    CHECK(log.begin());
    Record newest;
    bool has = log.newest(newest);
    IdentityInput in{};
    in.wokeFromDeepSleep = !cold; in.rtcStateValid = rtcValid;
    in.rtcBootId = rtcBoot; in.rtcNextSequence = rtcNext; in.nvsLastBootId = nvsBoot;
    in.logHasRecords = has;
    in.logLastBootId = has ? newest.bootId : 0;
    in.logLastSequence = has ? newest.sequence : 0;
    IdentityResult id = decideIdentity(in);
    CHECK(id.ok);
    if (id.mustPersistBootId) nvsBoot = id.bootId;
    CHECK(log.append(makeRecord(id.bootId, id.nextSequence, 1800000000u + wake * 900u,
                                900 + (wake % 700), 1200, 1950, true)));
    rtcValid = true; rtcBoot = id.bootId; rtcNext = uint32_t(id.nextSequence) + 1;
  }
  RecordLog log(st, cap);
  CHECK(log.begin());
  CHECK(log.count() == 672);
  Record prev, cur;
  CHECK(log.get(0, prev));
  for (uint32_t i = 1; i < log.count(); ++i) {
    CHECK(log.get(i, cur));
    CHECK(compareCursor(prev.bootId, prev.sequence, cur.bootId, cur.sequence) < 0);
    prev = cur;
  }
  CHECK(coldBoots >= 2);
  // Paged sync of the whole week, 100 per page, from no cursor.
  SyncSession s(log);
  bool hasCursor = false;
  uint16_t cb = 0, cs = 0;
  size_t got = 0;
  for (int page = 0; page < 20; ++page) {
    VecSink sink;
    uint8_t cmd[8] = {CMD_SYNC, uint8_t(hasCursor), 0, 0, 0, 0, 0, 0};
    putU16(cmd + 2, cb); putU16(cmd + 4, cs); putU16(cmd + 6, 100);
    s.handle(cmd, 8, sink);
    size_t n = sink.frames.size() - 1;
    CHECK(getU32(sink.frames.back().data() + 4) == crcOfFrames(sink.frames, n));
    got += n;
    if (n) {
      Record r = decodeRecord(sink.frames[n - 1].data() + 2);
      hasCursor = true; cb = r.bootId; cs = r.sequence;
    }
    if (sink.frames.back()[8] == END_OK) break;
  }
  CHECK(got == 672);
}

static void testCsv() {
  char buf[96];
  Record r = makeRecord(3, 17, 1800000000u, 1432, 1774, 1945, true);
  size_t n = csvRow("NBTA-0A1B2C3D", r, buf, sizeof buf);
  CHECK(n > 0);
  CHECK(std::string(buf) == "NBTA-0A1B2C3D,3,17,1800000000,1432,3890,1774,0\r\n");
  char small[10];
  CHECK(csvRow("NBTA-0A1B2C3D", r, small, sizeof small) == 0);
  char id[14];
  formatDeviceId(0x0A1B2C3D, id);
  CHECK(std::string(id) == "NBTA-0A1B2C3D");
}

// Golden vectors consumed by the PWA tests (tests/fixtures/firmware-vectors.json):
// the TypeScript decoder must read exactly what this C++ encoder writes.
static void writeVectors(const char* path) {
  const uint32_t cap = 20;
  RamStorage st(RecordLog::storageBytes(cap) + RECORD_SIZE);
  RecordLog log(st, cap);
  log.begin();
  std::vector<Record> recs = {
      makeRecord(7, 0, 1800000000u, 1432, 1774, 1945, true),
      makeRecord(7, 1, 1800000900u, 2250, 4095, 1950, true),   // over range
      makeRecord(7, 2, 0, 1100, 1360, 1780, true),             // time unset, battery low
      makeRecord(8, 0, 1800002700u, 1300, 1610, 0, false),     // new boot, no battery
      makeRecord(8, 1, 1800003600u, 1299, 1609, 1900, true),
  };
  for (auto& r : recs) log.append(r);
  SyncSession s(log);
  VecSink sink;
  uint8_t cmd[8] = {CMD_SYNC, 0, 0, 0, 0, 0, 0, 0};
  putU16(cmd + 6, 3);
  s.handle(cmd, 8, sink);
  VecSink sink2;
  cmd[1] = 1; putU16(cmd + 2, 7); putU16(cmd + 4, 2); putU16(cmd + 6, 10);
  s.handle(cmd, 8, sink2);
  uint8_t info[INFO_SIZE];
  encodeInfo(0x0A1B2C3D, 8, INFO_CLOCK_SET, info);
  uint8_t live[LIVE_SIZE];
  encodeLive(recs[4], true, 1800003700u, live);

  FILE* f = std::fopen(path, "w");
  if (!f) { ++g_failed; std::fprintf(stderr, "cannot write %s\n", path); return; }
  std::fprintf(f, "{\n  \"generatedBy\": \"firmware/test_host/test_core.cpp\",\n");
  std::fprintf(f, "  \"deviceId\": \"NBTA-0A1B2C3D\",\n");
  std::fprintf(f, "  \"records\": [\n");
  for (size_t i = 0; i < recs.size(); ++i) {
    const Record& r = recs[i];
    std::fprintf(f,
                 "    {\"bootId\": %u, \"sequence\": %u, \"timeSec\": %lu, \"sensorMv\": %u, "
                 "\"batteryMv\": %u, \"raw\": %u, \"flags\": %u}%s\n",
                 r.bootId, r.sequence, (unsigned long)r.timeSec, r.sensorMv, r.batteryMv,
                 r.rawAdc & RAW_MASK, r.rawAdc >> 12, i + 1 < recs.size() ? "," : "");
  }
  std::fprintf(f, "  ],\n");
  auto dump = [&](const char* name, const std::vector<std::vector<uint8_t>>& fr, bool comma) {
    std::fprintf(f, "  \"%s\": [", name);
    for (size_t i = 0; i < fr.size(); ++i)
      std::fprintf(f, "\"%s\"%s", hex(fr[i].data(), fr[i].size()).c_str(), i + 1 < fr.size() ? ", " : "");
    std::fprintf(f, "]%s\n", comma ? "," : "");
  };
  dump("page1", sink.frames, true);
  dump("page2", sink2.frames, true);
  std::fprintf(f, "  \"info\": \"%s\",\n", hex(info, INFO_SIZE).c_str());
  std::fprintf(f, "  \"live\": \"%s\",\n", hex(live, LIVE_SIZE).c_str());
  std::string csv = CSV_HEADER;
  char row[96];
  for (auto& r : recs) { csvRow("NBTA-0A1B2C3D", r, row, sizeof row); csv += row; }
  std::string esc;
  for (char c : csv) { if (c == '\r') esc += "\\r"; else if (c == '\n') esc += "\\n"; else esc += c; }
  std::fprintf(f, "  \"csv\": \"%s\"\n}\n", esc.c_str());
  std::fclose(f);
}


static void testSchedule() {
  const uint64_t I = SAMPLE_INTERVAL_US;
  SampleDecision d = decideSample(true, 5, 0);
  CHECK(d.sample && d.nextSampleUs == 5 + I);
  d = decideSample(false, 5 + I - 1000000, 5 + I);            // 1 s early: still the slot
  CHECK(d.sample && d.nextSampleUs == 5 + 2 * I);
  d = decideSample(false, 5 + I / 2, 5 + I);                  // button wake mid-interval
  CHECK(!d.sample && d.nextSampleUs == 5 + I);
  d = decideSample(false, 5 + 5 * I + 7, 5 + I);              // device was busy for hours
  CHECK(d.sample && d.nextSampleUs == 5 + 6 * I + 7);         // no burst of catch-up samples
  CHECK(sleepUntilUs(100, 100 + I / 3) == I / 3);
  CHECK(sleepUntilUs(100, 50) == 1000000ull);
  CHECK(sleepUntilUs(0, 10 * I) == I);
  // 96 timer wakes per day, each 250 ms awake: exactly 96 samples, drift-free slots.
  uint64_t now = 0, next = 0; int samples = 0;
  d = decideSample(true, now, next); next = d.nextSampleUs; ++samples;
  for (int i = 0; i < 96 * 30; ++i) {
    now += 250000; now += sleepUntilUs(now, next);
    d = decideSample(false, now, next);
    if (d.sample) ++samples;
    next = d.nextSampleUs;
  }
  CHECK(samples == 96 * 30 + 1);
  CHECK(samplingAllowed(3400) && !samplingAllowed(3399) && samplingAllowed(0));
}

static void testRadioWindow() {
  RadioWindow w(BLE_WINDOW_MS, BLE_EXTEND_MS, BLE_CAP_MS);
  CHECK(w.expired(0));
  w.open(1000);
  CHECK(!w.expired(60999) && w.expired(61000));
  w.activity(50000);                                          // command at 49 s
  CHECK(!w.expired(109999) && w.expired(110000));
  for (uint32_t t = 100000; t < 400000; t += 10000) w.activity(t);
  CHECK(!w.expired(300999) && w.expired(301000));             // hard cap 300 s after open
  w.open(0xFFFFFFFFu - 1000);                                  // millis() wrap
  CHECK(!w.expired(0xFFFFFFFFu) && !w.expired(10000) && w.expired(60000));
}

// RAM model of the board's chunk files: writing the first slot of a chunk
// recreates (truncates) that chunk, exactly like opening the file with "w".
class ChunkRam : public Storage {
 public:
  ChunkRam(uint32_t chunkRecords, uint32_t chunks) : cr(chunkRecords), data(chunks) {}
  uint32_t cr;
  std::vector<std::vector<uint8_t>> data;
  uint8_t hdr[64];
  int truncations = 0;
  bool read(uint32_t off, uint8_t* b, size_t len) override {
    if (off < 64) { if (off + len > 64) return false; std::memcpy(b, hdr + off, len); return true; }
    uint32_t slot = (off - 64) / RECORD_SIZE, c = slot / cr, in = (slot % cr) * RECORD_SIZE;
    if (c >= data.size() || in + len > data[c].size()) return false;   // never written / truncated
    std::memcpy(b, data[c].data() + in, len);
    return true;
  }
  bool write(uint32_t off, const uint8_t* b, size_t len) override {
    if (off < 64) { std::memcpy(hdr + off, b, len); return true; }
    uint32_t slot = (off - 64) / RECORD_SIZE, c = slot / cr, in = (slot % cr) * RECORD_SIZE;
    if (c >= data.size()) return false;
    if (in == 0) { data[c].clear(); ++truncations; }
    if (in > data[c].size()) return false;                              // would leave a hole
    if (data[c].size() < in + len) data[c].resize(in + len);
    std::memcpy(data[c].data() + in, b, len);
    return true;
  }
  bool flush() override { return true; }
};

static void testChunkedLog() {
  const uint32_t CR = 8, CAP = 40;               // 5 chunks valid + 1 spare chunk
  ChunkRam st(CR, CAP / CR + 1);
  std::memset(st.hdr, 0xFF, sizeof st.hdr);
  RecordLog log(st, CAP, CR);
  CHECK(log.begin());
  for (uint16_t s = 0; s < 500; ++s) {
    CHECK(log.append(rec(3, s)));
    // Every record the header counts must be readable after every append,
    // including right after a chunk was recreated.
    uint32_t n = log.count();
    CHECK(n == (s + 1u < CAP ? s + 1u : CAP));
    for (uint32_t i = 0; i < n; ++i) {
      Record r;
      CHECK(log.get(i, r));
      CHECK(r.sequence == uint16_t(s + 1 - n + i));
    }
  }
  CHECK(st.truncations == 500 / CR + 1);
  // Reload from storage: same view.
  RecordLog again(st, CAP, CR);
  CHECK(again.begin() && again.count() == CAP);
  Record r; CHECK(again.newest(r) && r.sequence == 499);
  // A log formatted with another spare size is not silently misread.
  RecordLog other(st, CAP, CR * 2);
  CHECK(other.begin() && other.count() == 0);
}

int main(int argc, char** argv) {
  testCrcAndCodec();
  testMeasurement();
  testIdentity();
  testButton();
  testLogBasics();
  testLogPowerLoss();
  testSyncSession();
  testWeekSimulation();
  testCsv();
  testSchedule();
  testRadioWindow();
  testChunkedLog();
  if (argc > 1) writeVectors(argv[1]);
  std::printf("firmware core host tests: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed ? 1 : 0;
}
