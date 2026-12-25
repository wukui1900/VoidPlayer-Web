#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
git clone --depth 1 --branch v1.0.16 https://github.com/strukturag/libde265.git "$root/src"
test "$(git -C "$root/src" rev-parse HEAD)" = 7ba65889d3d6d8a0d99b5360b028243ba843be3a
git -C "$root/src" apply "$here/sao.patch"
cmake -S "$root/src" -B "$root/build" -DENABLE_SDL=OFF -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build "$root/build" --target dec265 -j 4
mkdir -p "$here/../../.run"
cp "$root/build/dec265/dec265" "$here/../../.run/dec265-sao"
