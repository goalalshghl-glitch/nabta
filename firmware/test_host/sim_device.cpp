// The real firmware core (RecordLog + SyncSession) behind a line protocol on
// stdin/stdout, so the PWA's Bluetooth transport can be tested against the
// C++ code itself instead of a TypeScript re-implementation.
//   argv: <records> <capacity> [<hole seq>]
//   stdin lines:  I            -> info value (hex)
//                 W <hex>      -> control write; prints every notification, then "."
//                 S <hex>      -> control write, no notifications expected; prints "."
//                 R            -> read of the data characteristic (hex)
//                 A            -> prints the device's stored ACK "boot seq" (or "none")
//                 C            -> prints the device clock set by SET_TIME
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "../src/nabta_core.h"
using namespace nabta;

class Ram : public Storage {
 public:
  explicit Ram(size_t n) : m(n, 0xFF) {}
  std::vector<uint8_t> m;
  bool read(uint32_t o, uint8_t* b, size_t l) override { if (o + l > m.size()) return false; memcpy(b, &m[o], l); return true; }
  bool write(uint32_t o, const uint8_t* b, size_t l) override { if (o + l > m.size()) return false; memcpy(&m[o], b, l); return true; }
  bool flush() override { return true; }
};
static void hexOut(const uint8_t* d, size_t n) { for (size_t i = 0; i < n; ++i) printf("%02x", d[i]); printf("\n"); }
class Out : public FrameSink { public: bool send(const uint8_t* d, size_t n) override { hexOut(d, n); return true; } };

int main(int argc, char** argv) {
  uint32_t n = argc > 1 ? atoi(argv[1]) : 672, cap = argc > 2 ? atoi(argv[2]) : LOG_CAPACITY;
  int hole = argc > 3 ? atoi(argv[3]) : -1;
  Ram st(RecordLog::storageBytes(cap));
  RecordLog log(st, cap);
  if (!log.begin()) return 2;
  uint16_t boot = 3, seq = 0;
  for (uint32_t i = 0; i < n; ++i) {
    if (seq == 0xFFFF) { ++boot; seq = 0; }
    if (int(seq) == hole) { ++seq; }
    log.append(makeRecord(boot, seq, 1800000000u + i * 900u, uint16_t(1000 + i % 900), uint16_t(1200 + i % 900), 1950, true));
    ++seq;
  }
  SyncSession s(log);
  uint32_t clock = 0;
  char line[256];
  setvbuf(stdout, nullptr, _IOLBF, 0);
  while (fgets(line, sizeof line, stdin)) {
    std::vector<uint8_t> b;
    for (char* p = line + 1; p[0] && p[1]; ) {
      if (*p == ' ' || *p == '\n') { ++p; continue; }
      unsigned v; sscanf(p, "%2x", &v); b.push_back(uint8_t(v)); p += 2;
    }
    Out out;
    switch (line[0]) {
      case 'I': { uint8_t i[INFO_SIZE]; Record r; log.newest(r); encodeInfo(0x0A1B2C3D, r.bootId, clock ? INFO_CLOCK_SET : 0, i); hexOut(i, sizeof i); break; }
      case 'W': case 'S': { CommandEffects fx = s.handle(b.data(), b.size(), out); if (fx.timeSet) clock = fx.timeSec; printf(".\n"); break; }
      case 'R': { uint8_t f[FRAME_SIZE]; size_t k = s.readNext(f, sizeof f); hexOut(f, k); break; }
      case 'A': if (log.hasAck()) printf("%u %u\n", log.ackBoot(), log.ackSeq()); else printf("none\n"); break;
      case 'C': printf("%u\n", clock); break;
    }
  }
  return 0;
}
