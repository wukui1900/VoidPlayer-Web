#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/../.."
src=.run/webvv
if [ ! -d "$src" ]; then
  git clone --depth 1 --branch v3.0.0 https://github.com/fraunhoferhhi/vvdec.git "$src"
  test "$(git -C "$src" rev-parse HEAD)" = 31d0e257a1e21a0044ed19c7f7ce3f1e6609c4ca
  git -C "$src" apply "$PWD/scripts/vvc-inspect/vvdec.patch"
  sed -i '/add_compile_options( -pthread )/d; /-sUSE_PTHREADS/d' "$src/CMakeLists.txt"
fi
python3 scripts/vvc-inspect/binary.py > "$src/source/Lib/DecoderLib/trace.inc"
emcmake cmake -S "$src" -B .run/wbuild -DCMAKE_BUILD_TYPE=Release -DVVDEC_ENABLE_X86_SIMD=OFF -DVVDEC_ENABLE_LINK_TIME_OPT=OFF -DCMAKE_CXX_FLAGS_RELEASE="-O2 -DNDEBUG -Wno-error -fexceptions"
cmake --build .run/wbuild --target vvdec -j4
out=public/vvdec
mkdir -p "$out"
cp "$src/LICENSE.txt" "$out/"
em++ -O2 -fexceptions -I"$src/include" -I.run/wbuild scripts/vvc-inspect/wasm.cpp "$src/lib/release-static/libvvdec.a" -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=33554432 -sMAXIMUM_MEMORY=536870912 -sSTACK_SIZE=4194304 -sEXPORTED_FUNCTIONS=_malloc,_free -sFILESYSTEM=0 -o "$out/decoder.js"
sed -i 's/[[:blank:]]*$//' "$out/decoder.js"
chmod 644 "$out/decoder.wasm" "$out/decoder.js" "$out/LICENSE.txt"
