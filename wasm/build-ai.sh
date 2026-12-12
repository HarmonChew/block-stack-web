#!/usr/bin/env sh
# Builds Fallgorithm's live AI (wasm/ai.cpp, the engine in engine/, the search in ai/) to
# src/engine/ai.mjs, one ES module with the wasm inlined, loaded only by the Live AI
# worker. Same compiler and floating-point rules as wasm/build.sh: no fast math, no
# contraction (wasm/ai_net.cpp fuses exactly where fallgorithm's native build does).
set -eu
cd "$(dirname "$0")/.."
EMSDK_IMAGE=emscripten/emsdk:4.0.15
mkdir -p src/engine
# Test builds: AI_FLAGS adds flags (-DAI_NET_MODE=1, -pthread ...), AI_OUT names the output.
AI_OUT=${AI_OUT:-src/engine/ai.mjs}
# shellcheck disable=SC2086
set -- em++ -std=c++20 -O3 -msimd128 -fno-fast-math -ffp-contract=off -Wall -Wextra ${AI_FLAGS:-} \
    -Iengine/include -Iai engine/src/game.cpp engine/src/pieces.cpp engine/src/rng.cpp \
    engine/src/rules.cpp ai/net_layer2.cpp wasm/ai_net.cpp wasm/ai.cpp \
    -sMODULARIZE -sEXPORT_ES6 -sSINGLE_FILE -sENVIRONMENT=web,worker,node \
    -sFILESYSTEM=0 -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=32MB \
    -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,HEAPU32 \
    -o "$AI_OUT"
if command -v em++ >/dev/null 2>&1; then
    "$@"
else
    docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/src" -w /src "$EMSDK_IMAGE" "$@"
fi
echo "built $AI_OUT"
