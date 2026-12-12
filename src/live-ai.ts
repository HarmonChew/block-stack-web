// Live AI: Fallgorithm's record agents playing in the browser, not a recording.
//
// The worker (src/ai-worker.ts) plays the game a piece at a time and sends each piece's
// controller masks; the page replays them on its own engine, like a recorded bot, so
// drawing and rules are the same code as every other mode. The worker stays one piece
// ahead of what is on screen. Settings changed mid-game apply from the next piece the AI
// decides, so the piece in flight keeps its taps and reaction frame.
import { type AiInfo, type AiSettings, type Brain, type Depth, RECORD, STATUS, reactionFrames,
         tapInterval } from "./ai.ts";
import type { BotFeed } from "./match.ts";

export const TAP_RATES = [6, 7.5, 10, 12, 15, 20, 30]; // Hz: the NES intervals 10, 8, 6, 5, 4, 3, 2 frames
export const REACTIONS = Array.from({ length: 15 }, (_, i) => i * 50); // ms, 0-700
export const DEPTHS: { depth: Depth; name: string; about: string }[] = [
  { depth: 1, name: "FAST", about: "Value of each placement; the preview at the reaction frame." },
  { depth: 2, name: "REAL-TIME", about: "Looks one or two unknown pieces ahead from level 18." },
  { depth: 3, name: "RECORD", about: "The record agents' search: three unknown pieces from level 29." },
];
export type BrainChoice = "auto" | Brain;
export const BRAINS: { id: BrainChoice; name: string }[] = [
  { id: "auto", name: "AUTO" }, { id: "v36", name: "V36" }, { id: "d3v18", name: "D3V18" },
];
export const LINE_CAPS = [430, 0]; // 0 is endless

/** What the player picks; turned into the AI's settings by `resolve`. */
export interface LiveChoice {
  tapHz: number;
  reactionMs: number;
  depth: Depth;
  brain: BrainChoice;
}

export const RECORD_CHOICE: Record<Brain, LiveChoice> = {
  v36: { tapHz: 20, reactionMs: 300, depth: 3, brain: "auto" },
  d3v18: { tapHz: 30, reactionMs: 300, depth: 3, brain: "auto" },
};

/** Auto picks the network set trained nearest the tap rate: v36 (20 Hz) up to 22 Hz. */
export const autoBrain = (tapHz: number): Brain => (tapHz > 22 ? "d3v18" : "v36");

export function resolve(choice: LiveChoice, lineCap: number): AiSettings {
  return {
    interval: tapInterval(choice.tapHz),
    reaction: reactionFrames(choice.reactionMs),
    depth: choice.depth,
    brain: choice.brain === "auto" ? autoBrain(choice.tapHz) : choice.brain,
    lineCap,
  };
}

/** True when the settings are a record agent's own benchmark format. */
export function isRecordFormat(s: AiSettings, level: number): boolean {
  const record = RECORD[s.brain];
  return level === 18 && s.interval === record.interval && s.reaction === record.reaction &&
    s.depth === record.depth && s.lineCap === record.lineCap;
}

/** A growing input buffer the match replays; the bot waits at its end. */
class LiveFeed implements BotFeed {
  private data = new Uint8Array(1 << 14);
  length = 0;
  done = false;

  at(frame: number): number {
    return this.data[frame];
  }

  push(masks: Uint8Array): void {
    if (this.length + masks.length > this.data.length) {
      const grown = new Uint8Array(Math.max(this.data.length * 2, this.length + masks.length));
      grown.set(this.data.subarray(0, this.length));
      this.data = grown;
    }
    this.data.set(masks, this.length);
    this.length += masks.length;
  }
}

interface Chunk {
  start: number; // first frame
  info: AiInfo;
  ms: number;
}

let worker: Worker | null = null;
let nextId = 1;

function getWorker(): Worker {
  worker ??= new Worker(new URL("./ai-worker.ts", import.meta.url), { type: "module" });
  return worker;
}

export class LiveSession {
  readonly feed = new LiveFeed();
  readonly level: number;
  readonly seed: number;
  /** Why the AI stopped (STATUS), once it has. */
  status: number = STATUS.playing;
  error = "";
  /** Threads the AI searches with (known once it is ready). */
  threads = 1;
  /** Called while the networks download and the engine starts. */
  onProgress: (loaded: number, total: number, stage: "download" | "engine") => void = () => undefined;
  /** The settings last sent, waiting for the next piece the AI decides. */
  staged: AiSettings;
  private readonly id = nextId++;
  private readonly chunks: Chunk[] = [];
  private requested = false;
  private ready: Promise<void>;
  private closed = false;

  constructor(level: number, seed: number, settings: AiSettings) {
    this.level = level;
    this.seed = seed;
    this.staged = settings;
    const w = getWorker();
    this.ready = new Promise((resolveReady, reject) => {
      const onMessage = (event: MessageEvent) => {
        const message = event.data;
        if (message.id !== this.id || this.closed) return;
        if (message.type === "progress") this.onProgress(message.loaded, message.total, message.stage);
        else if (message.type === "ready") {
          this.threads = message.threads ?? 1;
          resolveReady();
        }
        else if (message.type === "chunk") this.receive(message);
        else if (message.type === "error") {
          this.error = message.message;
          this.status = STATUS.failed;
          this.feed.done = true;
          reject(new Error(message.message));
        }
      };
      w.addEventListener("message", onMessage);
      this.detach = () => w.removeEventListener("message", onMessage);
    });
    w.postMessage({ type: "start", id: this.id, base: import.meta.env.BASE_URL, level, seed, settings });
  }

  private detach: () => void = () => undefined;

  /** Resolves once the networks are loaded and the first piece can be asked for. */
  start(): Promise<void> {
    return this.ready.then(() => this.pump(0));
  }

  /** Stages new settings; they apply from the next piece the AI decides. */
  configure(settings: AiSettings): void {
    this.staged = settings;
    getWorker().postMessage({ type: "settings", settings });
  }

  /** Asks for the next piece once playback (at `frame`) has entered the last one received. */
  pump(frame: number): void {
    if (this.requested || this.feed.done || this.closed) return;
    const last = this.chunks.at(-1);
    if (last && frame < last.start) return;
    this.requested = true;
    getWorker().postMessage({ type: "more", id: this.id });
  }

  /** The chunk on screen at `frame`: the settings it was decided with and its think time. */
  playing(frame: number): Chunk | null {
    for (let i = this.chunks.length - 1; i >= 0; i--) if (this.chunks[i].start <= frame) return this.chunks[i];
    return null;
  }

  /** True when the staged settings differ from those of the piece on screen. */
  pending(frame: number): boolean {
    const on = this.playing(frame)?.info;
    if (!on) return false;
    const s = this.staged;
    return on.interval !== s.interval || on.reaction !== s.reaction || on.depth !== s.depth ||
      on.brain !== s.brain || on.lineCap !== s.lineCap;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    getWorker().postMessage({ type: "stop" });
  }

  private receive(message: { masks: Uint8Array; ms: number; info: AiInfo; status: number }): void {
    this.requested = false;
    if (message.masks.length) {
      this.chunks.push({ start: this.feed.length, info: message.info, ms: message.ms });
      if (this.chunks.length > 64) this.chunks.splice(0, this.chunks.length - 64);
      this.feed.push(message.masks);
    }
    this.status = message.status;
    if (message.status !== STATUS.playing || !message.masks.length) this.feed.done = true;
  }
}

