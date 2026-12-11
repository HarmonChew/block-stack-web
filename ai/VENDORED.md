# Vendored search

These files are fallgorithm's `native/` at commit `5cb6fb5`
(github.com/HarmonChew/fallgorithm), unchanged: `board.hpp`, `eval.hpp`,
`reach.hpp`, `search.hpp`, `value.hpp`, `net.hpp`, `netsearch.hpp` and
`net_layer2.cpp`. They are the search and value-network code of the two record
agents, `v36` (20 Hz / 300 ms, Experiment 036) and `d3v18` (30 Hz / 300 ms,
Experiment 041).

Not vendored: `net.cpp`, which fallgorithm compiles with `-march=native
-ffp-contract=fast` (fused multiply-adds in the network's first layer).
`wasm/ai_net.cpp` is the same arithmetic with those fusions written out
(`std::fma`), so WebAssembly computes the native values bit for bit. The agent
loop (`native/agent.hpp`'s `BasicAgent`) is re-written in `wasm/ai.cpp` so its
tap speed, reaction time and search can change between pieces.

The networks in `public/ai/` are fallgorithm's pinned files:

| file | fallgorithm path | sha256 |
|---|---|---|
| `v36-early.bin` | `experiments/036-20hz-full-reteach/stage2/value_sweep2.bin` | `ee9162c2de132cf7574e4181270ae7f49c9e00ea1bfa01eaa4402b27d409d580` |
| `v36-mid.bin` | `experiments/036-20hz-full-reteach/stage3/value_sweep1.bin` | `43dc7d40328e760b43a3e4e0d648d3f498672bd9809c7e6a797d87ea83e4d166` |
| `d3v18-early.bin` | `experiments/032-v18-search-taught/value_sweep9.bin` | `33fc13e7ce19e9e7c0a666fff7fb2571f2df0d540d2a951b900cdb62f9ca36ef` |
| `d3v18-mid.bin` | `experiments/030-v29-search-taught/value_sweep8.bin` | `6d6883a4f2e6db8bc65f98e6fab4ab84b4fb389425bedf3010b35f94eb523239` |
| `late.bin` (both) | `experiments/031-v39-retuned-cap/value_sweep5.bin` | `7c18dacf375b7e9d0541cf03b2d043c7e0d6112b19c20dbcada82271661599f5` |

If you update these files, run `npm run wasm:ai` and `npm run ai-parity`, which
plays stored native record games again and must match each one exactly.
