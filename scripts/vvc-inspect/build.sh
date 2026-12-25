#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
git clone --depth 1 --branch v3.0.0 https://github.com/fraunhoferhhi/vvdec.git "$root/src"
test "$(git -C "$root/src" rev-parse HEAD)" = 31d0e257a1e21a0044ed19c7f7ce3f1e6609c4ca
git -C "$root/src" apply "$here/vvdec.patch"
cp "$here/trace.inc" "$root/src/source/Lib/DecoderLib/"
cmake -S "$root/src" -B "$root/build" -DCMAKE_BUILD_TYPE=Release -DVVDEC_ENABLE_LINK_TIME_OPT=OFF
cmake --build "$root/build" --target vvdecapp -j 4
mkdir -p "$here/../../.run"
cp "$root/src/bin/release-static/vvdecapp" "$here/../../.run/vvdec-inspect"
