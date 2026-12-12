// Fallgorithm's live AI (WebAssembly, built by wasm/build-ai.sh) as a small TS API.
// Used by the Live AI worker (src/ai-worker.ts) and by the parity tools under Node.
import { FPS } from "./engine.ts";

export interface AiModule {
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  HEAPU32: Uint32Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _ai_create(startLevel: number, seed: number): number;
  _ai_destroy(ctx: number): void;
  _ai_load_net(ctx: number, slot: number, data: number, size: number): number;
  _ai_configure(ctx: number, interval: number, reaction: number, depth: number, nets: number, lineCap: number): number;
  _ai_step(ctx: number): number;
  _ai_chunk(ctx: number): number;
  _ai_status(ctx: number): number;
  _ai_info(ctx: number, out: number): void;
  _ai_score(ctx: number): number;
  _ai_hash(ctx: number, out: number): void;
  _ai_frames(ctx: number): number;
  _ai_threads(ctx: number, threads: number): number;
}

/** The network files, in ai_load_net's slot order. */
export const NET_FILES = ["v36-early.bin", "v36-mid.bin", "d3v18-early.bin", "d3v18-mid.bin", "late.bin"];

export type Depth = 1 | 2 | 3;
export type Brain = "v36" | "d3v18";

export interface AiSettings {
  interval: number; // frames between presses of a kind
  reaction: number; // frames before the preview is used; 0 is instant
  depth: Depth;
  brain: Brain;
  lineCap: number; // 0 is endless
}

/** The record agents' own formats. */
export const RECORD: Record<Brain, AiSettings> = {
  v36: { interval: 3, reaction: 18, depth: 3, brain: "v36", lineCap: 430 },
  d3v18: { interval: 2, reaction: 18, depth: 3, brain: "d3v18", lineCap: 430 },
};

/** limits.Limits: a tap rate's interval in frames (a tap needs a release frame, so >= 2). */
export const tapInterval = (hz: number) => Math.max(2, Math.round(FPS / hz));
/** limits.Limits: a reaction time's frames. */
export const reactionFrames = (ms: number) => Math.round((ms * FPS) / 1000);

export const STATUS = { playing: 0, gameOver: 1, lineCap: 2, frameLimit: 3, failed: -1 } as const;

export interface AiInfo {
  interval: number;
  reaction: number;
  depth: number;
  brain: Brain;
  lineCap: number;
  pieces: number;
  decisions: number;
  drought: number;
  lines: number;
  level: number;
}

/** Threads for the search here: one without cross-origin isolation (no SharedArrayBuffer),
 * else the cores less one for the page, up to 8. The threaded build's pthread pool
 * (wasm/build-ai.sh) is sized by the same rule. */
export function aiThreads(): number {
  if (!(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) return 1;
  const cores = globalThis.navigator?.hardwareConcurrency ?? 2;
  return Math.max(1, Math.min(cores - 1, 8));
}

const loading = new Map<boolean, Promise<AiModule>>();

/** The one-thread build, or the threaded one (src/engine/ai-mt.js). */
export function loadAi(threaded = false): Promise<AiModule> {
  let module = loading.get(threaded);
  if (!module) {
    // The threaded build starts its threads as workers running its own file. Vite's
    // rewrite of that self-reference points at a file it never emits, so pass the URL.
    module = threaded
      ? import("./engine/ai-mt.js").then(({ default: create }) =>
          create({ mainScriptUrlOrBlob: new URL("./engine/ai-mt.js", import.meta.url).href }) as Promise<AiModule>)
      : import("./engine/ai.mjs").then(({ default: create }) => create() as Promise<AiModule>);
    loading.set(threaded, module);
  }
  return module;
}

export class LiveAi {
  private readonly mod: AiModule;
  private readonly handle: number;
  private readonly scratch: number;

  /** `threads` above 1 needs the threaded build. */
  constructor(mod: AiModule, startLevel: number, seed: number, nets: Uint8Array[], threads = 1) {
    this.mod = mod;
    this.handle = mod._ai_create(startLevel, seed);
    if (!this.handle) throw new Error(`bad game: level ${startLevel}, seed ${seed}`);
    if (threads > 1 && !mod._ai_threads(this.handle, threads)) throw new Error(`bad thread count ${threads}`);
    this.scratch = mod._malloc(64);
    nets.forEach((bytes, slot) => {
      const pointer = mod._malloc(bytes.length);
      mod.HEAPU8.set(bytes, pointer);
      const ok = mod._ai_load_net(this.handle, slot, pointer, bytes.length);
      mod._free(pointer);
      if (!ok) throw new Error(`${NET_FILES[slot]} is not a value network`);
    });
  }

  /** Stages settings for the next piece the AI decides. */
  configure(s: AiSettings): void {
    const ok = this.mod._ai_configure(this.handle, s.interval, s.reaction, s.depth,
                                      s.brain === "v36" ? 0 : 1, s.lineCap);
    if (!ok) throw new Error(`bad settings ${JSON.stringify(s)}`);
  }

  /** Plays up to the next spawn; returns the frames' masks (empty once play stopped). */
  step(): Uint8Array {
    const count = this.mod._ai_step(this.handle);
    const at = this.mod._ai_chunk(this.handle);
    return this.mod.HEAPU8.slice(at, at + count);
  }

  get status(): number {
    return this.mod._ai_status(this.handle);
  }

  info(): AiInfo {
    this.mod._ai_info(this.handle, this.scratch);
    const v = this.mod.HEAP32.subarray(this.scratch >> 2, (this.scratch >> 2) + 10);
    return { interval: v[0], reaction: v[1], depth: v[2], brain: v[3] === 0 ? "v36" : "d3v18",
             lineCap: v[4], pieces: v[5], decisions: v[6], drought: v[7], lines: v[8], level: v[9] };
  }

  get score(): number {
    return this.mod._ai_score(this.handle);
  }

  get frames(): number {
    return this.mod._ai_frames(this.handle);
  }

  /** 16 hex digits, as fallgorithm writes state hashes. */
  get hash(): string {
    this.mod._ai_hash(this.handle, this.scratch);
    const words = this.mod.HEAPU32.subarray(this.scratch >> 2, (this.scratch >> 2) + 2);
    return words[1].toString(16).padStart(8, "0") + words[0].toString(16).padStart(8, "0");
  }

  destroy(): void {
    this.mod._free(this.scratch);
    this.mod._ai_destroy(this.handle);
  }
}
