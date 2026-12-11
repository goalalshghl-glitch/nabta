# Re-running the Wokwi compile and simulation

Wokwi compiles Arduino sketches with the ESP32 Arduino core in the cloud.
It is a compile + partial simulation check, not a PlatformIO build and not a
hardware test.

## Files
| Wokwi file | Take it from |
|---|---|
| `sketch.ino` | `firmware/src/main.cpp` (copy the content as is) |
| `nabta_core.h` | `firmware/src/nabta_core.h` |
| `nabta_core.cpp` | `firmware/src/nabta_core.cpp` |
| `diagram.json` | this folder (board `board-xiao-esp32-c3`, nothing wired) |
| `libraries.txt` | this folder (`NimBLE-Arduino`, latest from the Arduino registry) |

## Steps
1. Open https://wokwi.com/projects/new/esp32-c3 (no account needed).
2. Replace `sketch.ino` and `diagram.json`, add the two core files (tab menu ▾ → New file…).
3. Library Manager → + → NimBLE-Arduino.
4. Press ▶. The first message is the build result; then the serial output.
The project was not saved to a Wokwi account (no sign-in), so there is no
shareable link; these files reproduce it.

See `logs/wokwi-0.4.1.txt` for what was observed and what it does and does not prove.
