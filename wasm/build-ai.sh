#!/usr/bin/env sh
# Builds Fallgorithm's live AI (wasm/ai.cpp, the engine in engine/, the search in ai/) as
# ES modules with the wasm inlined, loaded only by the Live AI worker:
#   src/engine/ai.mjs     one thread (pages without cross-origin isolation)
#   src/engine/ai-mt.js   the same search split over worker threads (needs SharedArrayBuffer)
# Both use the fast first layer (AI_NET_MODE=2, fallgorithm experiment 059): an unfused
# float multiply-add the compiler vectorizes, about 2x faster than the bit-exact std::fma.
# It matched native fallgorithm's record games move for move in every game checked (14),
# but is not guaranteed to. The threads never change a move: the parts are combined in
# order. No fast math, no contraction otherwise.
set -eu
cd "$(dirname "$0")/.."
EMSDK_IMAGE=emscripten/emsdk:4.0.15
mkdir -p src/engine
# Test builds: AI_FLAGS sets the flags (-DAI_NET_MODE=0 is bit-exact) and AI_OUT the output.
# The pthread pool is started with the module: the threads Live AI uses, minus the caller.
POOL='Math.max(0,Math.min((globalThis.navigator?.hardwareConcurrency??2)-2,7))'
build() {
    out=$2
    # shellcheck disable=SC2086
    set -- em++ -std=c++20 -O3 -msimd128 -fno-fast-math -ffp-contract=off -Wall -Wextra $1 \
        -Iengine/include -Iai engine/src/game.cpp engine/src/pieces.cpp engine/src/rng.cpp \
        engine/src/rules.cpp ai/net_layer2.cpp wasm/ai_net.cpp wasm/ai.cpp \
        -sMODULARIZE -sEXPORT_ES6 -sSINGLE_FILE -sENVIRONMENT=web,worker,node \
        -sFILESYSTEM=0 -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=32MB \
        -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,HEAPU32 \
        -Wno-pthreads-mem-growth -o "$2"
    if command -v em++ >/dev/null 2>&1; then
        "$@"
    else
        docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/src" -w /src "$EMSDK_IMAGE" "$@"
    fi
    echo "built $out"
}
if [ -n "${AI_OUT:-}" ]; then
    build "${AI_FLAGS:-}" "$AI_OUT"
else
    build "-DAI_NET_MODE=2" src/engine/ai.mjs
    build "-DAI_NET_MODE=2 -pthread -sPTHREAD_POOL_SIZE=$POOL" src/engine/ai-mt.js
fi
