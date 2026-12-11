// NABTA firmware 0.4.1 — board layer for the Seeed XIAO ESP32C3.
// All decisions (record format, identity, log, sync protocol, schedule,
// button, radio windows, battery policy) live in nabta_core.* and are covered
// by firmware/test_host. This file only connects them to pins, ADC, flash,
// NimBLE, Wi-Fi and deep sleep.
//
// STATUS: written against the Arduino-ESP32 and NimBLE-Arduino 2.x APIs but
// NOT compiled for the board in this workspace (the PlatformIO registry is not
// reachable here) and NOT run on hardware. First step after unpacking:
// `pio run` on a PC, then the bench tests A1–A9 / B1–B8 of report 6.
//
// Wiring (report 6, version 3 drawing + closing annex section 3):
//   GPIO3  (A1)  sensor AOUT through 150k, with 220k + 100nF to GND at the pin
//   GPIO4  (A2)  battery midpoint of 220k/220k + 100nF
//   GPIO5  (D3)  button to GND, external 100k pull-up to 3V3 (wakes from deep sleep)
//   GPIO10 (D10) AO3401A gate, external 100k pull-up to 3V3:
//                OUTPUT LOW = sensor on; INPUT (high-Z) = sensor off.
//                Never a pull-down, never gpio_hold on GPIO10 (report 6).

#include <Arduino.h>
#include <LittleFS.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#if __has_include(<esp_mac.h>)
#include <esp_mac.h>  // Arduino-ESP32 3.x
#endif
#include <esp_system.h>
#include <esp_sleep.h>
#include <sys/time.h>

#include "nabta_core.h"

using namespace nabta;

// ------------------------------------------------------------------ pins
static constexpr uint8_t PIN_SENSOR_ADC = 3;
static constexpr uint8_t PIN_BATTERY_ADC = 4;
static constexpr uint8_t PIN_BUTTON = 5;
static constexpr uint8_t PIN_SENSOR_SWITCH = 10;

static constexpr uint16_t ADC_SAMPLES = 16;        // annex section 3
static constexpr uint32_t SENSOR_SETTLE_MS = 150;  // A2 / S7 confirm on the bench
static constexpr uint32_t CHUNK_RECORDS = 480;     // 5 days per file; 35040 = 73 chunks
static constexpr uint32_t BUTTON_STUCK_MS = 10000;

// --------------------------------------------------- state kept in deep sleep
// RTC memory survives deep sleep (each wake is a CPU reset on the ESP32-C3)
// but not a power cut, brown-out or flashing; then the identity logic opens a
// new bootId above NVS and the flash log.
struct RtcState {
  uint32_t magic;
  uint16_t bootId;
  uint32_t nextSequence;
  int64_t clockShiftUs;    // sum of clock corrections, removed to get a monotonic clock
  uint64_t nextSampleUs;   // on that monotonic clock
  bool clockSet;
  uint32_t wakes;          // counters for the 72 h power test (A9)
  uint32_t awakeMsTotal;
  uint32_t failedAppends;
};
static constexpr uint32_t RTC_MAGIC = 0x4E425431;  // "NBT1"
RTC_DATA_ATTR static RtcState rtc;

static Preferences prefs;
static uint32_t deviceId32 = 0;
static char deviceIdText[14];
static char ssid[16];
static bool storageOk = false;
static bool loggingOk = false;
static uint16_t lastBatteryMv = 0;
static uint16_t lastBatteryPinMv = 0;
static uint32_t wakeStartMs = 0;

// ------------------------------------------------------------------ clock
static int64_t wallUs() {
  struct timeval tv;
  gettimeofday(&tv, nullptr);
  return int64_t(tv.tv_sec) * 1000000 + tv.tv_usec;
}
static uint64_t monoUs() { return uint64_t(wallUs() - rtc.clockShiftUs); }
static uint32_t nowSec() { return rtc.clockSet ? uint32_t(wallUs() / 1000000) : 0; }
static void setClock(uint32_t unixSec) {
  int64_t before = wallUs();
  struct timeval tv = {time_t(unixSec), 0};
  settimeofday(&tv, nullptr);
  rtc.clockShiftUs += int64_t(unixSec) * 1000000 - before;  // keeps monoUs() continuous
  rtc.clockSet = true;
}

// -------------------------------------------------------------- measurement
static void sensorPower(bool on) {
  if (on) {
    pinMode(PIN_SENSOR_SWITCH, OUTPUT);
    digitalWrite(PIN_SENSOR_SWITCH, LOW);
  } else {
    pinMode(PIN_SENSOR_SWITCH, INPUT);  // high-Z: the external 100k keeps the gate at 3V3
  }
}

static uint16_t readPinMv(uint8_t pin, uint16_t* rawAvg) {
  uint32_t mv = 0, raw = 0;
  for (uint16_t i = 0; i < ADC_SAMPLES; ++i) {
    mv += analogReadMilliVolts(pin);  // eFuse-calibrated
    raw += analogRead(pin);
  }
  if (rawAvg) *rawAvg = uint16_t(raw / ADC_SAMPLES);
  return uint16_t(mv / ADC_SAMPLES);
}

static void measureBattery() {
  lastBatteryPinMv = readPinMv(PIN_BATTERY_ADC, nullptr);
  lastBatteryMv = batteryMvFromPin(lastBatteryPinMv);
}

// ------------------------------------------------------------- flash storage
// Headers at offsets 0 and 32 -> two tiny files (rewritten whole, atomic in
// LittleFS). Record slot i -> /c<i/480>.bin, written strictly in order, so a
// chunk is only ever appended to or recreated at its first slot. This avoids
// LittleFS mid-file writes, which copy every block after the change.
class ChunkFileStorage : public Storage {
 public:
  bool read(uint32_t off, uint8_t* buf, size_t len) override {
    if (off < RecordLog::DATA_OFFSET) return readWhole(headerName(off), buf, len);
    uint32_t slot = (off - RecordLog::DATA_OFFSET) / RECORD_SIZE;
    uint32_t in = (slot % CHUNK_RECORDS) * RECORD_SIZE;
    if (!openRead(slot / CHUNK_RECORDS)) return false;
    if (in + len > rf_.size() || !rf_.seek(in)) return false;
    return rf_.read(buf, len) == len;
  }
  bool write(uint32_t off, const uint8_t* buf, size_t len) override {
    if (off < RecordLog::DATA_OFFSET) {
      File f = LittleFS.open(headerName(off), "w");
      bool ok = f && f.write(buf, len) == len;
      f.close();
      return ok;
    }
    uint32_t slot = (off - RecordLog::DATA_OFFSET) / RECORD_SIZE;
    uint32_t chunk = slot / CHUNK_RECORDS, in = (slot % CHUNK_RECORDS) * RECORD_SIZE;
    closeRead();
    char name[16];
    chunkName(chunk, name);
    File f;
    if (in == 0) {
      f = LittleFS.open(name, "w");                       // recreate: oldest chunk, all outside the window
    } else {
      f = LittleFS.open(name, LittleFS.exists(name) ? "r+" : "w");
      if (!f || f.size() < in || !f.seek(in)) { f.close(); return false; }  // never leave a hole
    }
    bool ok = f && f.write(buf, len) == len;
    f.close();                                            // commit
    return ok;
  }
  bool flush() override { return true; }                 // every write is committed on close
  void closeRead() { if (rf_) rf_.close(); rfChunk_ = UINT32_MAX; }

 private:
  static const char* headerName(uint32_t off) { return off < RecordLog::HEADER_SIZE ? "/hA.bin" : "/hB.bin"; }
  static void chunkName(uint32_t c, char out[16]) { snprintf(out, 16, "/c%03lu.bin", (unsigned long)c); }
  static bool readWhole(const char* name, uint8_t* buf, size_t len) {
    File f = LittleFS.open(name, "r");
    bool ok = f && f.size() == len && f.read(buf, len) == len;
    f.close();
    return ok;
  }
  bool openRead(uint32_t chunk) {
    if (rf_ && rfChunk_ == chunk) return true;
    closeRead();
    char name[16];
    chunkName(chunk, name);
    if (!LittleFS.exists(name)) return false;
    rf_ = LittleFS.open(name, "r");
    rfChunk_ = chunk;
    return bool(rf_);
  }
  File rf_;
  uint32_t rfChunk_ = UINT32_MAX;
};

static ChunkFileStorage storage;
static RecordLog logbook(storage, LOG_CAPACITY, CHUNK_RECORDS);
static SemaphoreHandle_t logMutex;

struct LogLock {
  LogLock() { xSemaphoreTake(logMutex, portMAX_DELAY); }
  ~LogLock() { storage.closeRead(); xSemaphoreGive(logMutex); }
};

// Never formats an existing filesystem because of a transient mount failure:
// it formats only if this board has never had one (flag in NVS).
static bool mountStorage() {
  if (LittleFS.begin(false)) return true;
  if (prefs.getBool("fsReady", false)) return false;  // had data: refuse to wipe it
  if (!LittleFS.format() || !LittleFS.begin(false)) return false;
  return prefs.putBool("fsReady", true);
}

// ----------------------------------------------------------------- identity
static bool setupIdentity(bool wokeFromDeepSleep) {
  IdentityInput in{};
  in.wokeFromDeepSleep = wokeFromDeepSleep;
  in.rtcStateValid = rtc.magic == RTC_MAGIC;
  in.rtcBootId = rtc.bootId;
  in.rtcNextSequence = rtc.nextSequence;
  in.nvsLastBootId = prefs.getUInt("bootId", 0);
  Record newest;
  {
    LogLock lock;
    in.logHasRecords = logbook.newest(newest);
  }
  in.logLastBootId = newest.bootId;
  in.logLastSequence = newest.sequence;
  IdentityResult id = decideIdentity(in);
  if (!id.ok) return false;
  if (id.mustPersistBootId && prefs.putUInt("bootId", id.bootId) == 0) return false;  // fail closed
  bool cold = !in.rtcStateValid || !wokeFromDeepSleep;
  if (cold) {
    rtc = RtcState{};
    rtc.magic = RTC_MAGIC;
  }
  rtc.bootId = id.bootId;
  rtc.nextSequence = id.nextSequence;
  return true;
}

static void takeSample() {
  if (!loggingOk || rtc.nextSequence > 0xFFFF) return;  // nothing could be stored
  uint16_t raw = 0;
  sensorPower(true);
  delay(SENSOR_SETTLE_MS);
  uint16_t sensorPinMv = readPinMv(PIN_SENSOR_ADC, &raw);
  sensorPower(false);
  // Battery measured once per wake, before the sensor and the radio draw current.
  Record r = makeRecord(rtc.bootId, uint16_t(rtc.nextSequence), nowSec(), sensorPinMv, raw,
                        lastBatteryPinMv, true);
  bool ok;
  {
    LogLock lock;
    ok = logbook.append(r);
  }
  if (ok) {
    ++rtc.nextSequence;          // only after the record is stored: no holes in the log
  } else {
    ++rtc.failedAppends;         // same sequence is retried at the next slot
  }
  Serial.printf("sample boot=%u seq=%u sensorPin=%umV raw=%u bat=%umV ok=%d\n", r.bootId, r.sequence,
                r.sensorMv, raw, r.batteryMv, ok);
}

static uint8_t infoFlags() {
  uint8_t f = 0;
  if (rtc.clockSet) f |= INFO_CLOCK_SET;
  if (lastBatteryMv && lastBatteryMv < BATTERY_WARN_MV) f |= INFO_BATTERY_LOW;
  if (!storageOk || !loggingOk || rtc.failedAppends) f |= INFO_STORAGE_ERROR;
  return f;
}

// ---------------------------------------------------------------------- BLE
static const char* SVC_UUID = "7d2a0001-6b7c-4f2a-9d3e-1a2b3c4d5e6f";
static const char* INFO_UUID = "7d2a0002-6b7c-4f2a-9d3e-1a2b3c4d5e6f";
static const char* CTRL_UUID = "7d2a0003-6b7c-4f2a-9d3e-1a2b3c4d5e6f";
static const char* DATA_UUID = "7d2a0004-6b7c-4f2a-9d3e-1a2b3c4d5e6f";
static const char* LIVE_UUID = "7d2a0005-6b7c-4f2a-9d3e-1a2b3c4d5e6f";

static NimBLECharacteristic* dataChr = nullptr;
static SyncSession* session = nullptr;
static RadioWindow bleWindow(BLE_WINDOW_MS, BLE_EXTEND_MS, BLE_CAP_MS);
static volatile bool connected = false;
// Control writes are queued and handled in loop(): streaming up to 1000
// notifications from inside the NimBLE host callback would block the very
// task that transmits them.
static QueueHandle_t commandQueue;
struct Command { uint8_t len; uint8_t data[20]; };

// Sends one notification, waiting while the NimBLE buffers are full.
class NotifySink : public FrameSink {
 public:
  bool send(const uint8_t* d, size_t n) override {
    uint32_t t0 = millis();
    while (connected) {
      if (dataChr->notify(d, n)) return true;
      if (millis() - t0 > 3000) return false;
      delay(4);
    }
    return false;
  }
};

class ServerCb : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer*, NimBLEConnInfo&) override { connected = true; bleWindow.activity(millis()); }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int) override {
    connected = false;
    NimBLEDevice::startAdvertising();  // the window stays open until it expires
  }
};

class InfoCb : public NimBLECharacteristicCallbacks {
  void onRead(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    uint8_t b[INFO_SIZE];
    encodeInfo(deviceId32, rtc.bootId, infoFlags(), b);
    c->setValue(b, sizeof b);
    bleWindow.activity(millis());
  }
};

class LiveCb : public NimBLECharacteristicCallbacks {
  void onRead(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    Record r;
    bool has;
    {
      LogLock lock;
      has = logbook.newest(r);
    }
    uint8_t b[LIVE_SIZE];
    encodeLive(r, has, nowSec(), b);
    c->setValue(b, sizeof b);
  }
};

class DataCb : public NimBLECharacteristicCallbacks {
  // Read-only fallback (report 6): the phone reads the next frame each time.
  void onRead(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    uint8_t b[FRAME_SIZE];
    size_t n;
    {
      LogLock lock;
      n = session->readNext(b, sizeof b);
    }
    c->setValue(b, n);
    bleWindow.activity(millis());
  }
};

class ControlCb : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    NimBLEAttValue v = c->getValue();
    Command cmd{};
    cmd.len = uint8_t(v.size() > sizeof cmd.data ? sizeof cmd.data : v.size());
    memcpy(cmd.data, v.data(), cmd.len);
    xQueueSend(commandQueue, &cmd, 0);
    bleWindow.activity(millis());
  }
};

static void runBleWindow() {
  commandQueue = xQueueCreate(8, sizeof(Command));
  session = new SyncSession(logbook);
  char name[16];
  snprintf(name, sizeof name, "NABTA-%04lX", (unsigned long)(deviceId32 & 0xFFFF));
  NimBLEDevice::init(name);
  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCb());
  NimBLEService* svc = server->createService(SVC_UUID);
  svc->createCharacteristic(INFO_UUID, NIMBLE_PROPERTY::READ)->setCallbacks(new InfoCb());
  svc->createCharacteristic(CTRL_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR)
      ->setCallbacks(new ControlCb());
  dataChr = svc->createCharacteristic(DATA_UUID, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY);
  dataChr->setCallbacks(new DataCb());
  svc->createCharacteristic(LIVE_UUID, NIMBLE_PROPERTY::READ)->setCallbacks(new LiveCb());
  svc->start();
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->addServiceUUID(SVC_UUID);  // Chrome's requestDevice filter needs it in the advertisement
  adv->setName(name);
  adv->enableScanResponse(true);
  adv->start();
  bleWindow.open(millis());
  Serial.printf("BLE window open: %s\n", name);

  NotifySink sink;
  Command cmd;
  while (!bleWindow.expired(millis())) {
    if (xQueueReceive(commandQueue, &cmd, pdMS_TO_TICKS(50)) != pdTRUE) continue;
    CommandEffects fx;
    {
      LogLock lock;
      fx = session->handle(cmd.data, cmd.len, sink);
    }
    if (fx.timeSet) setClock(fx.timeSec);
    bleWindow.activity(millis());
  }
  NimBLEDevice::deinit(true);
  delete session;
  session = nullptr;
  Serial.println("BLE window closed");
}

// -------------------------------------------------------------------- Wi-Fi
static void runWifiWindow() {
  WebServer web(80);
  WiFi.mode(WIFI_AP);
  WiFi.softAP(ssid);  // open, local only, closes after 120 s (report 6)
  web.on("/", [&web]() {
    Record r;
    bool has;
    {
      LogLock lock;
      has = logbook.newest(r);
    }
    String html =
        "<!doctype html><html lang=ar dir=rtl><meta charset=utf-8>"
        "<meta name=viewport content='width=device-width'><title>NABTA</title>"
        "<body style='font-family:sans-serif;padding:1em'><h1>نبتة ";
    html += deviceIdText;
    html += "</h1>";
    if (has) {
      html += "<p>آخر قراءة: جهد الحساس عند المدخل " + String(r.sensorMv) + " mV، البطارية " +
              String(r.batteryMv) + " mV، رقم " + String(r.bootId) + "/" + String(r.sequence) + "</p>";
    } else {
      html += "<p>لا توجد قراءات بعد.</p>";
    }
    html += "<p><a href='/nabta.csv' download='nabta.csv' style='font-size:1.3em'>تنزيل السجل nabta.csv</a></p>"
            "<p>بعد التنزيل: ارجع لاتصالك المعتاد، وافتح موقع نبتة، واستورد الملف من الإعدادات.</p>"
            "<p style='color:#666'>عدّاد: استيقاظ " + String(rtc.wakes) + "، زمن تشغيل " +
            String(rtc.awakeMsTotal) + " ms، تعذر حفظ " + String(rtc.failedAppends) + "</p></body></html>";
    web.sendHeader("Cache-Control", "no-store");
    web.send(200, "text/html; charset=utf-8", html);
  });
  web.on("/nabta.csv", [&web]() {
    web.sendHeader("Cache-Control", "no-store");
    web.sendHeader("Content-Disposition", "attachment; filename=\"nabta.csv\"");
    web.setContentLength(CONTENT_LENGTH_UNKNOWN);
    web.send(200, "text/csv; charset=utf-8", CSV_HEADER);
    String chunk;
    char row[96];
    uint32_t n;
    {
      LogLock lock;
      n = logbook.count();
    }
    for (uint32_t i = 0; i < n; ++i) {
      Record r;
      bool ok;
      {
        LogLock lock;
        ok = logbook.get(i, r);
      }
      if (!ok) break;  // the phone's importer reports a short file; nothing is invented
      size_t len = csvRow(deviceIdText, r, row, sizeof row);
      chunk.concat(row, len);
      if (chunk.length() > 1400) { web.sendContent(chunk); chunk = ""; }
    }
    if (chunk.length()) web.sendContent(chunk);
    web.sendContent("");  // end of chunked response
  });
  web.begin();
  Serial.printf("Wi-Fi AP open: %s at %s\n", ssid, WiFi.softAPIP().toString().c_str());
  uint32_t t0 = millis();
  while (millis() - t0 < WIFI_WINDOW_MS) {
    web.handleClient();
    delay(2);
  }
  web.stop();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_OFF);
  Serial.println("Wi-Fi window closed");
}

// -------------------------------------------------------------------- sleep
static void waitButtonReleased(uint32_t maxMs) {
  uint32_t t0 = millis();
  while (digitalRead(PIN_BUTTON) == LOW && millis() - t0 < maxMs) delay(10);
}

static void sleepNow(bool timerWake) {
  sensorPower(false);
  storage.closeRead();
  LittleFS.end();
  bool buttonFree = digitalRead(PIN_BUTTON) == HIGH;  // a stuck button must not keep the board awake
  if (buttonFree) esp_deep_sleep_enable_gpio_wakeup(1ULL << PIN_BUTTON, ESP_GPIO_WAKEUP_GPIO_LOW);
  uint64_t now = monoUs();
  if (timerWake || !buttonFree) esp_sleep_enable_timer_wakeup(sleepUntilUs(now, rtc.nextSampleUs));
  rtc.awakeMsTotal += millis() - wakeStartMs;
  Serial.flush();
  esp_deep_sleep_start();
}

// -------------------------------------------------------- bench test mode
#ifdef NABTA_TEST_MODE
// Report 6, review 3: fixed states for current measurement (A1, A2) and the
// sensor settling trace (S7). Build with -D NABTA_TEST_MODE. Never ship.
static void benchTestMode() {
  for (;;) {
    Serial.println("TEST: sensor ON for 30 s, ADC trace every 10 ms for 300 ms");
    sensorPower(true);
    for (int i = 0; i <= 30; ++i) { Serial.printf("t=%dms pin=%umV\n", i * 10, analogReadMilliVolts(PIN_SENSOR_ADC)); delay(10); }
    delay(29700);
    sensorPower(false);
    Serial.println("TEST: idle awake 30 s (sensor off)");
    delay(30000);
    Serial.println("TEST: deep sleep 60 s (measure A1 now)");
    Serial.flush();
    esp_sleep_enable_timer_wakeup(60ull * 1000000);
    esp_deep_sleep_start();
  }
}
#endif

// -------------------------------------------------------------------- main
void setup() {
  wakeStartMs = millis();
  sensorPower(false);
  pinMode(PIN_BUTTON, INPUT);  // external 100k pull-up
  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_SENSOR_ADC, ADC_11db);   // = ADC_ATTEN_DB_12, 0..2500 mV (annex 3)
  analogSetPinAttenuation(PIN_BATTERY_ADC, ADC_11db);
  logMutex = xSemaphoreCreateMutex();

#ifdef NABTA_TEST_MODE
  benchTestMode();
#endif

  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  bool fromDeepSleep = cause != ESP_SLEEP_WAKEUP_UNDEFINED;
  bool coldStart = !fromDeepSleep || rtc.magic != RTC_MAGIC;

  // Button first: the press that woke the board may already be over by the
  // time storage is mounted. A press released before this point was short.
  Press press = Press::None;
  if (cause == ESP_SLEEP_WAKEUP_GPIO) {
    uint32_t t0 = millis();
    waitButtonReleased(LONG_PRESS_MIN_MS + 100);
    uint32_t held = millis() - t0 + 50;  // + boot time before setup() (bench: A6)
    press = classifyPress(held < SHORT_PRESS_MIN_MS ? SHORT_PRESS_MIN_MS : held);
  }

  uint8_t mac[6];
  esp_efuse_mac_get_default(mac);
  deviceId32 = (uint32_t(mac[2]) << 24) | (uint32_t(mac[3]) << 16) | (uint32_t(mac[4]) << 8) | mac[5];
  formatDeviceId(deviceId32, deviceIdText);
  snprintf(ssid, sizeof ssid, "NABTA-%04lX", (unsigned long)(deviceId32 & 0xFFFF));

  prefs.begin("nabta", false);
  storageOk = mountStorage();
  if (storageOk) {
    LogLock lock;
    storageOk = logbook.begin();
  }
  loggingOk = storageOk && setupIdentity(fromDeepSleep);
  if (rtc.magic != RTC_MAGIC) {  // keep the schedule alive even without a log
    rtc = RtcState{};
    rtc.magic = RTC_MAGIC;
  }
  ++rtc.wakes;

  // Battery before the sensor and the radio load it.
  measureBattery();
  Serial.printf("NABTA %s fw %u.%u.%u wake=%d press=%d boot=%u nextSeq=%lu bat=%umV storage=%d log=%d\n",
                deviceIdText, FW_MAJOR, FW_MINOR, FW_PATCH, int(cause), int(press), rtc.bootId,
                (unsigned long)rtc.nextSequence, lastBatteryMv, storageOk, loggingOk);

  if (!samplingAllowed(lastBatteryMv)) {
    // Annex section 4: below 3.4 V no sampling and no radio; the button is the
    // only wake source (a stuck button falls back to one check per interval).
    Serial.println("battery below 3.4 V: sleeping until the button is pressed");
    rtc.nextSampleUs = monoUs() + SAMPLE_INTERVAL_US;
    waitButtonReleased(BUTTON_STUCK_MS);
    sleepNow(false);
  }

  SampleDecision d = decideSample(coldStart, monoUs(), rtc.nextSampleUs);
  rtc.nextSampleUs = d.nextSampleUs;
  if (d.sample) takeSample();

  bool radio = radioPolicy(lastBatteryMv) == RadioPolicy::Allowed;
  if (radio && press == Press::Short) runBleWindow();
  if (radio && press == Press::Long) {
    waitButtonReleased(BUTTON_STUCK_MS);
    runWifiWindow();
  }
  waitButtonReleased(BUTTON_STUCK_MS);
  sleepNow(true);
}

void loop() {}  // never reached: setup() always ends in deep sleep
