// The live AI (src/engine/ai.mjs): settings changed mid-game, tap spacing, and agreement
// with the page's engine. The record-settings parity with fallgorithm's native games is
// tools/ai-parity.ts (minutes a game, so not run here).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type AiSettings, LiveAi, NET_FILES, STATUS, loadAi, reactionFrames, tapInterval } from "../src/ai.ts";
import { Game, LEFT, RIGHT, ROTATE_CCW, ROTATE_CW, loadEngine } from "../src/engine.ts";
import { autoBrain, resolve } from "../src/live-ai.ts";

const nets = NET_FILES.map((name) => new Uint8Array(readFileSync(new URL(`../public/ai/${name}`, import.meta.url))));
const fast = (s: Partial<AiSettings> = {}): AiSettings =>
  ({ interval: 2, reaction: 18, depth: 1, brain: "d3v18", lineCap: 430, ...s });

/** No two presses of a kind closer than `interval` frames (experiment033.check_tap_spacing). */
function checkSpacing(masks: Uint8Array, interval: number): void {
  for (const kind of [LEFT | RIGHT, ROTATE_CW | ROTATE_CCW]) {
    let last = -Infinity;
    masks.forEach((mask, frame) => {
      if (!(mask & kind)) return;
      assert.ok(frame - last >= interval, `presses ${frame - last} frames apart at interval ${interval}`);
      last = frame;
    });
  }
}

test("the NES limits: tap intervals and reaction frames", () => {
  assert.deepEqual([6, 7.5, 10, 12, 15, 20, 30].map(tapInterval), [10, 8, 6, 5, 4, 3, 2]);
  assert.equal(tapInterval(60), 2); // a tap needs a release frame
  assert.deepEqual([0, 50, 300, 700].map(reactionFrames), [0, 3, 18, 42]);
  assert.equal(autoBrain(20), "v36");
  assert.equal(autoBrain(30), "d3v18");
  assert.equal(resolve({ tapHz: 20, reactionMs: 300, depth: 3, brain: "auto" }, 430).brain, "v36");
});

test("settings changed mid-game apply from the next piece, and the page's engine agrees", async () => {
  const [mod, engine] = await Promise.all([loadAi(), loadEngine()]);
  const ai = new LiveAi(mod, 18, 4242, nets);
  const game = new Game(engine, 18, 4242);
  ai.configure(fast());
  const plan: [number, Partial<AiSettings>][] = [
    [6, { interval: 6 }], // 30 Hz -> 10 Hz
    [10, { reaction: 0 }], // 300 ms -> instant
    [14, { interval: 3, reaction: 30, brain: "v36" }], // 20 Hz, 500 ms, the 20 Hz networks
    [18, { depth: 2 }],
    [20, { depth: 1, interval: 2, reaction: 18, brain: "d3v18" }],
  ];
  let settings = fast();
  for (let chunk = 0; chunk < 30; chunk++) {
    const change = plan.find(([at]) => at === chunk);
    const before = chunk > 0 ? ai.info() : null;
    if (change) {
      settings = { ...settings, ...change[1] };
      ai.configure(settings);
      // Staging changes nothing until the AI decides its next piece.
      if (before) assert.deepEqual(ai.info(), before);
    }
    const masks = ai.step();
    assert.ok(masks.length > 0, `chunk ${chunk} is empty (status ${ai.status})`);
    const info = ai.info();
    {
      assert.deepEqual([info.interval, info.reaction, info.depth, info.brain],
                       [settings.interval, settings.reaction, settings.depth, settings.brain], `chunk ${chunk}`);
      assert.equal(info.pieces, chunk + 1, "one piece per chunk");
    }
    checkSpacing(masks, info.interval);
    for (const mask of masks) game.tick(mask);
  }
  assert.equal(ai.status, STATUS.playing);
  const view = game.view();
  assert.equal(view.hash, ai.hash);
  assert.equal(view.score, ai.score);
  assert.ok(view.lines > 0);
  game.destroy();
  ai.destroy();
});

test("bad settings and bad networks are refused", async () => {
  const mod = await loadAi();
  const ai = new LiveAi(mod, 18, 1, nets);
  assert.throws(() => ai.configure(fast({ interval: 1 })));
  assert.throws(() => ai.configure(fast({ reaction: -1 })));
  assert.throws(() => ai.configure(fast({ depth: 4 as 3 })));
  ai.destroy();
  assert.throws(() => new LiveAi(mod, 18, 1, [new Uint8Array(16), ...nets.slice(1)]));
  assert.throws(() => new LiveAi(mod, 20, 1, nets));
});

test("a line cap staged mid-game stops play at the next piece", async () => {
  // (A small cap from the start is no test: the networks value a board at the cap as
  // worth nothing, so short of it they stop clearing. The UI offers 430 or endless.)
  const mod = await loadAi();
  const ai = new LiveAi(mod, 18, 777, nets);
  ai.configure(fast({ lineCap: 0 }));
  let frames = 0;
  while (ai.info().lines < 5) frames += ai.step().length;
  ai.configure(fast({ lineCap: 5 }));
  assert.equal(ai.status, STATUS.playing);
  assert.equal(ai.step().length, 0);
  assert.equal(ai.status, STATUS.lineCap);
  assert.equal(ai.frames, frames);
  assert.equal(ai.step().length, 0);
  ai.destroy();
});
