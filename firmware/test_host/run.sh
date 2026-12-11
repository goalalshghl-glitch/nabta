#!/bin/sh
# Builds and runs the firmware-core host tests (PC only, not the board).
set -e
cd "$(dirname "$0")"
mkdir -p ../../tests/fixtures
g++ -std=c++17 -O1 -Wall -Wextra -Werror -fsanitize=address,undefined \
  -o /tmp/nabta_core_test test_core.cpp ../src/nabta_core.cpp
/tmp/nabta_core_test ../../tests/fixtures/firmware-vectors.json
g++ -std=c++17 -O1 -Wall -Wextra -Werror -fsanitize=address,undefined \
  -o /tmp/nabta_sim_device sim_device.cpp ../src/nabta_core.cpp
echo "built /tmp/nabta_sim_device (used by tests/firmwareInterop.test.ts)"
