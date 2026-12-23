#!/bin/sh
# Builds the reader server/models.ts uses for STEP, IGES and BREP files: the browser's importer (occt/wasm),
# natively, statically linked against the OpenCascade that occt/build.sh native puts in occt/work/native.
set -eu

out="${1:-/usr/local/bin/step2mesh}"
here="$(cd "$(dirname "$0")" && pwd)"
occt="${OCCT_NATIVE:-$here/../../occt/work/native}"
importer="$here/../../occt/wasm"

g++ -O2 -s -std=c++17 -include cstdint -I"$occt/include/opencascade" -I"$importer" \
  "$here/step2mesh.cpp" "$importer"/importer*.cpp "$importer"/shape-index.cpp -o "$out" \
  -Wl,--start-group "$occt"/lib/*.a -Wl,--end-group -lpthread -ldl
