#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
root=.run/vvdec-server
mkdir -p "$root"
if [ ! -d "$root/src" ]; then
  git clone --depth 1 --branch v3.0.0 "${VVDEC_SOURCE:-https://github.com/fraunhoferhhi/vvdec.git}" "$root/src"
fi
test "$(git -C "$root/src" rev-parse HEAD)" = 31d0e257a1e21a0044ed19c7f7ce3f1e6609c4ca
if ! git -C "$root/src" apply --reverse --check "$PWD/scripts/vvc-inspect/vvdec.patch" 2>/dev/null; then
  git -C "$root/src" apply "$PWD/scripts/vvc-inspect/vvdec.patch"
fi
python3 scripts/vvc-inspect/binary.py > "$root/src/source/Lib/DecoderLib/trace.inc"
cmake -S "$root/src" -B "$root/build" -DCMAKE_BUILD_TYPE=Release -DVVDEC_ENABLE_LINK_TIME_OPT=OFF
cmake --build "$root/build" --target vvdec -j4
c++ -std=c++17 -O3 -pthread -I"$root/src/include" -I"$root/build" scripts/vvc-inspect/server.cpp \
  "$root/src/lib/release-static/libvvdec.a" -o "$root/inspect"
