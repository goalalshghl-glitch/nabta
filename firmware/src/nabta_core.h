// NABTA firmware core — hardware-independent logic.
// Compiles both for the ESP32-C3 (PlatformIO/Arduino) and on a PC for the
// host simulation tests in firmware/test_host. Nothing here touches pins,
// radios or flash directly; the board layer in main.cpp supplies them.
#pragma once
#include <stddef.h>
#include <stdint.h>

namespace nabta {

// ---------------------------------------------------------------- constants
constexpr uint8_t PROTOCOL_MAJOR = 1;
constexpr uint8_t PROTOCOL_MINOR = 1;
constexpr uint8_t FW_MAJOR = 0, FW_MINOR = 4, FW_PATCH = 1;

constexpr uint32_t SAMPLE_INTERVAL_SEC = 900;      // 15 minutes (approved)
constexpr size_t RECORD_SIZE = 14;                 // approved: 14 bytes / reading
constexpr size_t FRAME_SIZE = 16;                  // 2-byte frame no. + record
constexpr uint16_t END_FRAME_MARK = 0xFFFF;
constexpr size_t END_FRAME_SIZE = 13;
constexpr uint16_t MAX_RECORDS_PER_SYNC = 1000;    // > one week (672)
constexpr uint32_t LOG_CAPACITY = 35040;           // one year of 15-min samples

// ADC limits (annex section 3): reading at the ADC pin, after the divider.
constexpr uint16_t SENSOR_PIN_INVALID_MV = 2200;   // >= this: invalid reading
// Battery divider 220k/220k -> battery-side mV = pin mV * 2.
constexpr uint32_t BATTERY_DIV_NUM = 440, BATTERY_DIV_DEN = 220;
// Battery policy (annex section 4).
constexpr uint16_t BATTERY_NO_RADIO_MV = 3400;     // below: sample only, no BLE/Wi-Fi
constexpr uint16_t BATTERY_WARN_MV = 3600;         // below: low-battery flag

// rawAdc field: bits 0..11 = raw ADC average, bits 12..15 = flags.
constexpr uint16_t FLAG_SENSOR_OVER_RANGE = 1u << 12;
constexpr uint16_t FLAG_BATTERY_LOW       = 1u << 13;
constexpr uint16_t FLAG_TIME_UNSET        = 1u << 14;
constexpr uint16_t RAW_MASK = 0x0FFF;

// ------------------------------------------------------------------ record
struct Record {
  uint16_t bootId = 0;
  uint16_t sequence = 0;
  uint32_t timeSec = 0;     // Unix seconds, 0 = device clock not set
  uint16_t sensorMv = 0;    // ADC-pin millivolts (after 150k/220k divider)
  uint16_t batteryMv = 0;   // battery-side millivolts, 0 = unavailable
  uint16_t rawAdc = 0;      // raw ADC average + flag bits
};

void putU16(uint8_t* p, uint16_t v);
void putU32(uint8_t* p, uint32_t v);
uint16_t getU16(const uint8_t* p);
uint32_t getU32(const uint8_t* p);

void encodeRecord(const Record& r, uint8_t out[RECORD_SIZE]);
Record decodeRecord(const uint8_t in[RECORD_SIZE]);
uint32_t crc32Update(uint32_t crc, const uint8_t* data, size_t len); // start with 0
int compareCursor(uint16_t bootA, uint16_t seqA, uint16_t bootB, uint16_t seqB);

// ------------------------------------------------------------- measurement
uint16_t batteryMvFromPin(uint16_t pinMv);
Record makeRecord(uint16_t bootId, uint16_t sequence, uint32_t timeSec,
                  uint16_t sensorPinMv, uint16_t rawAdcAvg, uint16_t batteryPinMv,
                  bool batteryMeasured);

enum class RadioPolicy { Allowed, BlockedLowBattery };
RadioPolicy radioPolicy(uint16_t batteryMv);

// ----------------------------------------------------------------- identity
// Each deep-sleep wake is a CPU reset, so the record identity must survive it.
// bootId changes only on a cold start (power-on, brown-out, crash, flashing)
// or when the 16-bit sequence would wrap.
struct IdentityInput {
  bool wokeFromDeepSleep;   // esp_sleep_get_wakeup_cause() != UNDEFINED
  bool rtcStateValid;       // RTC_DATA_ATTR magic matched
  uint16_t rtcBootId;
  uint32_t rtcNextSequence;  // may be 65536 after the last 16-bit value
  uint32_t nvsLastBootId;   // persisted counter (NVS)
  bool logHasRecords;
  uint16_t logLastBootId;   // newest record in flash log
  uint16_t logLastSequence;
};
struct IdentityResult {
  bool ok;                  // false: counter exhausted, device must stop logging
  uint16_t bootId;
  uint16_t nextSequence;
  bool mustPersistBootId;   // write bootId to NVS before the first record
};
IdentityResult decideIdentity(const IdentityInput& in);

// ----------------------------------------------------------------- schedule
// Times are microseconds on a monotonic clock that survives deep sleep (the
// board derives it from the RTC timer, minus every clock correction).
constexpr uint64_t SAMPLE_INTERVAL_US = uint64_t(SAMPLE_INTERVAL_SEC) * 1000000ull;
constexpr uint64_t SAMPLE_EARLY_TOLERANCE_US = 2000000ull;  // wake jitter
struct SampleDecision {
  bool sample;
  uint64_t nextSampleUs;
};
// Cold start: sample now. Timer wake at (or just before) the slot: sample and
// move the slot on by one interval; slots missed while the device was busy are
// skipped, never caught up in a burst. Button wake between slots: no sample,
// the schedule is unchanged.
SampleDecision decideSample(bool coldStart, uint64_t nowUs, uint64_t nextSampleUs);
// Deep-sleep length until the next slot, clamped to [1 s, one interval].
uint64_t sleepUntilUs(uint64_t nowUs, uint64_t nextSampleUs);

// Annex section 4: below 3.4 V the device stops sampling and the radio stays
// off; it sleeps with the button as the only wake source until recharged.
bool samplingAllowed(uint16_t batteryMv);

// Radio window: opens for `baseMs`, each phone command extends it to
// `extendMs` after that command, never beyond `capMs` from the start.
class RadioWindow {
 public:
  RadioWindow(uint32_t baseMs, uint32_t extendMs, uint32_t capMs)
      : base_(baseMs), extend_(extendMs), cap_(capMs) {}
  void open(uint32_t nowMs) { start_ = nowMs; deadline_ = nowMs + base_; open_ = true; }
  void activity(uint32_t nowMs);
  bool expired(uint32_t nowMs) const { return !open_ || int32_t(nowMs - deadline_) >= 0; }
  void close() { open_ = false; }
 private:
  uint32_t base_, extend_, cap_;
  uint32_t start_ = 0, deadline_ = 0;
  bool open_ = false;
};
constexpr uint32_t BLE_WINDOW_MS = 60000;    // approved: 60 s after a short press
constexpr uint32_t BLE_EXTEND_MS = 60000;
constexpr uint32_t BLE_CAP_MS = 300000;
constexpr uint32_t WIFI_WINDOW_MS = 120000;  // approved: 2 minutes after a long press

// ------------------------------------------------------------------- button
enum class Press { None, Short, Long };
constexpr uint32_t SHORT_PRESS_MIN_MS = 50;
constexpr uint32_t SHORT_PRESS_MAX_MS = 2000;
constexpr uint32_t LONG_PRESS_MIN_MS = 5000;       // approved: about 5 s
Press classifyPress(uint32_t heldMs);

// -------------------------------------------------------------- record log
// Storage abstraction: a fixed-size byte region (a LittleFS file on the
// board, RAM in the host tests). Returns false on I/O failure.
class Storage {
 public:
  virtual ~Storage() = default;
  virtual bool read(uint32_t offset, uint8_t* buf, size_t len) = 0;
  virtual bool write(uint32_t offset, const uint8_t* buf, size_t len) = 0;
  virtual bool flush() = 0;
};

// Ring log of 14-byte records with two alternating headers (A/B), each with
// a generation counter and CRC. A record is written to its slot first and the
// header second, so a power cut can lose at most the record being written,
// never corrupt older ones. Records are never deleted by an ACK; they are
// only overwritten when the log is full (oldest first).
// Storage layout: headers at offsets 0 and 32, record slot i at
// DATA_OFFSET + i*14. Data writes always move forward slot by slot, which
// the board maps onto append-only chunk files (no mid-file LittleFS writes).
class RecordLog {
 public:
  static constexpr uint32_t HEADER_SIZE = 32;
  static constexpr uint32_t DATA_OFFSET = 2 * HEADER_SIZE;
  // spareSlots: physical slots beyond capacity that are never counted as valid.
  // The board uses one whole storage chunk as spare, so the chunk being
  // rewritten never holds a record that the header still counts.
  RecordLog(Storage& s, uint32_t capacity, uint32_t spareSlots = 1)
      : st_(s), cap_(capacity), spare_(spareSlots ? spareSlots : 1) {}
  bool begin();                         // load or format
  bool append(const Record& r);
  uint32_t count() const;
  uint32_t totalWritten() const { return total_; }
  bool get(uint32_t indexFromOldest, Record& out) const;
  bool newest(Record& out) const;
  bool oldest(Record& out) const;
  // Index of the first record strictly after the cursor (count() if none).
  uint32_t firstAfter(uint16_t bootId, uint16_t seq) const;
  bool setAck(uint16_t bootId, uint16_t seq);   // informational only
  bool hasAck() const { return hasAck_; }
  uint16_t ackBoot() const { return ackBoot_; }
  uint16_t ackSeq() const { return ackSeq_; }
  uint32_t capacity() const { return cap_; }
  uint32_t physicalSlots() const { return cap_ + spare_; }
  static uint32_t storageBytes(uint32_t capacity, uint32_t spareSlots = 1) {
    return DATA_OFFSET + (capacity + (spareSlots ? spareSlots : 1)) * RECORD_SIZE;
  }

 private:
  bool writeHeader();
  Storage& st_;
  uint32_t cap_;
  uint32_t spare_;
  uint32_t total_ = 0;
  uint32_t gen_ = 0;
  bool hasAck_ = false;
  uint16_t ackBoot_ = 0, ackSeq_ = 0;
};

// ------------------------------------------------------------ BLE protocol
// Control characteristic commands (each write <= 20 bytes).
enum : uint8_t {
  CMD_SYNC = 0x01,        // [01][hasCursor u8][afterBoot u16][afterSeq u16][max u16]  = 8 bytes
  CMD_ACK = 0x02,         // [02][boot u16][seq u16]                                  = 5 bytes
  CMD_SET_TIME = 0x03,    // [03][unix seconds u32]                                   = 5 bytes
  CMD_SELECT_READ = 0x04, // same layout as SYNC; then read Data char frame by frame  = 8 bytes
  CMD_KEEPALIVE = 0x05,   // [05]                                                     = 1 byte
};
enum : uint8_t { END_OK = 0, END_MORE = 1, END_BAD_COMMAND = 2, END_STORAGE_ERROR = 3 };

void encodeFrame(uint16_t frameNo, const Record& r, uint8_t out[FRAME_SIZE]);
// [FFFF][count u16][crc32 u32][status u8][oldestBoot u16][oldestSeq u16]
void encodeEndFrame(uint16_t count, uint32_t crc, uint8_t status,
                    uint16_t oldestBoot, uint16_t oldestSeq, uint8_t out[END_FRAME_SIZE]);

// Info characteristic, 16 bytes (fits the default ATT MTU without long reads):
// [proto maj][proto min][fw maj][fw min][fw patch][flags]
// [device id u32][bootId u16][interval sec u16][reserved u16]
// flags: bit0 = clock set, bit1 = battery low, bit2 = log storage error.
constexpr size_t INFO_SIZE = 16;
enum : uint8_t { INFO_CLOCK_SET = 1, INFO_BATTERY_LOW = 2, INFO_STORAGE_ERROR = 4 };
void encodeInfo(uint32_t deviceId32, uint16_t bootId, uint8_t flags, uint8_t out[INFO_SIZE]);
// Live characteristic, 18 bytes: newest record + device time (echo of SET_TIME).
constexpr size_t LIVE_SIZE = 18;
void encodeLive(const Record& newest, bool hasRecord, uint32_t nowSec, uint8_t out[LIVE_SIZE]);

// Sink receives every outgoing notification of a sync transfer, in order.
class FrameSink {
 public:
  virtual ~FrameSink() = default;
  virtual bool send(const uint8_t* data, size_t len) = 0;
};

struct CommandEffects {
  bool timeSet = false;
  uint32_t timeSec = 0;
  bool acked = false;
  bool keepAlive = false;
  bool bad = false;
};

// Stateful session for one BLE connection (sync stream + read fallback).
class SyncSession {
 public:
  explicit SyncSession(RecordLog& log) : log_(log) {}
  // Handles one Control write. For CMD_SYNC it streams all frames to sink.
  CommandEffects handle(const uint8_t* data, size_t len, FrameSink& sink);
  // Read fallback: next frame (16 bytes) or the end frame (13 bytes).
  size_t readNext(uint8_t* out, size_t cap);

 private:
  bool parseRange(const uint8_t* d, size_t len, uint32_t& start, uint16_t& max);
  RecordLog& log_;
  // read-fallback state
  bool readActive_ = false;
  uint32_t readIndex_ = 0, readEnd_ = 0;
  uint16_t readFrame_ = 0;
  uint32_t readCrc_ = 0;
  bool readMore_ = false;
};

// --------------------------------------------------------------------- CSV
// Wi-Fi page export. Same columns the PWA importer expects.
constexpr const char* CSV_HEADER =
    "device_id,boot_id,sequence,time_sec,sensor_pin_mv,battery_mv,raw_adc,flags\r\n";
// Writes one data row into buf (NUL-terminated); returns length or 0 if buf too small.
size_t csvRow(const char* deviceId, const Record& r, char* buf, size_t cap);

void formatDeviceId(uint32_t deviceId32, char out[14]);  // "NBTA-XXXXXXXX"

}  // namespace nabta
