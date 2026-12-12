// Times a Live AI build (Test A/B): plays record games and reports ms per decision by the
// level band of the piece, with each game's score, lines and final hash.
//
//   node tools/ai-bench.ts BUILD.mjs BRAIN THREADS SEED [SEED ...]
//
// Prints one JSON line per game.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { LiveAi, NET_FILES, RECORD, STATUS, type AiModule, type Brain } from "../src/ai.ts";

const [build, brain, threadsArg, ...seeds] = process.argv.slice(2);
const threads = Number(threadsArg);
const factory = (await import(pathToFileURL(resolve(build)).href)).default as () => Promise<AiModule>;
const mod = await factory();
const nets = NET_FILES.map((name) => new Uint8Array(readFileSync(new URL(`../public/ai/${name}`, import.meta.url))));
const bandOf = (level: number) => (level < 19 ? "18" : level < 29 ? "19-28" : level < 39 ? "29-38" : "39+");

for (const seed of seeds.map(Number)) {
  const ai = new LiveAi(mod, 18, seed, nets);
  if (threads > 1) {
    const ok = (mod as unknown as { _ai_threads: (c: number, n: number) => number })
      ._ai_threads((ai as unknown as { handle: number }).handle, threads);
    if (!ok) throw new Error("this build has no ai_threads");
  }
  ai.configure(RECORD[brain as Brain]);
  const bands: Record<string, { ms: number; decisions: number; pieces: number; maxPieceMs: number }> = {};
  let before = ai.info();
  const started = performance.now();
  while (true) {
    const t = performance.now();
    const masks = ai.step();
    const ms = performance.now() - t;
    if (!masks.length) break;
    const after = ai.info();
    const band = bandOf(before.level);
    const b = (bands[band] ??= { ms: 0, decisions: 0, pieces: 0, maxPieceMs: 0 });
    b.ms += ms;
    b.decisions += after.decisions - before.decisions;
    b.pieces += 1;
    b.maxPieceMs = Math.max(b.maxPieceMs, ms);
    before = after;
  }
  const info = ai.info();
  console.log(JSON.stringify({
    build, brain, threads, seed, score: ai.score, lines: info.lines, hash: ai.hash,
    failed: ai.status === STATUS.failed, seconds: (performance.now() - started) / 1000,
    bands: Object.fromEntries(Object.entries(bands).map(([k, v]) => [k, {
      pieces: v.pieces, decisions: v.decisions, msPerDecision: +(v.ms / v.decisions).toFixed(2),
      msPerPiece: +(v.ms / v.pieces).toFixed(2), maxPieceMs: +v.maxPieceMs.toFixed(1),
    }])),
  }));
  ai.destroy();
}
process.exit(0);
