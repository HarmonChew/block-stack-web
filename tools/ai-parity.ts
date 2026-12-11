// Plays stored native record games again in the WebAssembly AI, at the record settings,
// and checks each ends exactly as fallgorithm's native build ended it (score, lines and
// final state hash), with the seconds per decision.
//
//   node tools/ai-parity.ts [index ...]     (default: every game in the fixture)
//
// A record game takes minutes, so this is not part of npm test; run the indices in
// separate processes to use more cores.
import { readFileSync } from "node:fs";
import { LiveAi, NET_FILES, RECORD, STATUS, loadAi, type Brain } from "../src/ai.ts";

interface Stored { brain: Brain; seed: number; score: number; lines: number; hash: string }

const fixture = JSON.parse(readFileSync(new URL("../tests/fixtures/record-games.json", import.meta.url), "utf8"));
const games: Stored[] = fixture.games;
const picked = process.argv.length > 2 ? process.argv.slice(2).map(Number) : games.map((_, i) => i);
const nets = NET_FILES.map((name) => new Uint8Array(readFileSync(new URL(`../public/ai/${name}`, import.meta.url))));
const mod = await loadAi();
let failures = 0;
for (const index of picked) {
  const stored = games[index];
  const ai = new LiveAi(mod, 18, stored.seed, nets);
  ai.configure(RECORD[stored.brain]);
  const started = performance.now();
  while (ai.step().length) { /* play to the end */ }
  const seconds = (performance.now() - started) / 1000;
  const info = ai.info();
  const ok = ai.status !== STATUS.failed && ai.score === stored.score && info.lines === stored.lines &&
    ai.hash === stored.hash;
  if (!ok) failures++;
  console.log(`${ok ? "match" : "DIFFER"} ${stored.brain} seed ${stored.seed}: score ${ai.score} ` +
    `(native ${stored.score}), lines ${info.lines} (${stored.lines}), hash ${ai.hash} (${stored.hash}); ` +
    `${seconds.toFixed(0)} s, ${(1000 * seconds / info.decisions).toFixed(1)} ms/decision over ${info.decisions}`);
  ai.destroy();
}
process.exit(failures ? 1 : 0);
