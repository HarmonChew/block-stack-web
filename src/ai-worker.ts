// The Live AI worker: runs Fallgorithm's search (src/engine/ai.mjs) off the main thread,
// one piece per request, so the page keeps drawing at 60 fps while it thinks.
//
// in:  {type: "start", id, base, level, seed, settings} -> {type: "ready", id, threads}
//                                                        progress: {type: "progress", id, loaded, total, stage}
//      {type: "settings", settings}  (staged for the next piece the AI decides)
//      {type: "more", id}            -> {type: "chunk", id, masks, ms, info, status}
//      {type: "stop"}
//      any failure                   -> {type: "error", id, message}
import { type AiSettings, LiveAi, NET_FILES, aiThreads, loadAi } from "./ai.ts";

// Split the search over worker threads where the page allows it (cross-origin isolated).
const threads = aiThreads();

let nets: Promise<Uint8Array[]> | null = null;
let ai: LiveAi | null = null;
let current = 0;

// Download progress for the start screen's bar, shared by every game that waits on it.
const NET_BYTES = 369684; // one network file, for servers that send no Content-Length
const got = NET_FILES.map(() => 0);
const size = NET_FILES.map(() => NET_BYTES);
let lastSent = -1;

function progress(stage: "download" | "engine", force = false): void {
  const loaded = got.reduce((a, b) => a + b, 0);
  const total = size.reduce((a, b) => a + b, 0);
  // About 50 updates over the download is plenty for a 20-cell bar.
  if (!force && loaded < total && loaded - lastSent < total / 50) return;
  lastSent = loaded;
  postMessage({ type: "progress", id: current, loaded: Math.min(loaded, total), total, stage });
}

async function fetchNets(base: string): Promise<Uint8Array[]> {
  got.fill(0);
  lastSent = -1;
  return Promise.all(NET_FILES.map(async (name, i) => {
    const response = await fetch(`${base}ai/${name}`);
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    const length = Number(response.headers.get("Content-Length"));
    if (length > 0) size[i] = length;
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      got[i] = bytes.length;
      progress("download");
      return bytes;
    }
    const parts: Uint8Array[] = [];
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got[i] += value.length;
      progress("download");
    }
    const bytes = new Uint8Array(got[i]);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.length; }
    size[i] = got[i];
    return bytes;
  }));
}

type Message =
  | { type: "start"; id: number; base: string; level: number; seed: number; settings: AiSettings }
  | { type: "settings"; settings: AiSettings }
  | { type: "more"; id: number }
  | { type: "stop" };

self.onmessage = async (event: MessageEvent<Message>) => {
  const message = event.data;
  const id = "id" in message ? message.id : current;
  try {
    if (message.type === "start") {
      current = message.id;
      ai?.destroy();
      ai = null;
      nets ??= fetchNets(message.base);
      progress("download", true); // already downloaded: the bar starts full
      const loaded = await nets;
      progress("engine", true);
      const mod = await loadAi(threads > 1);
      if (message.id !== current) return; // a newer game started meanwhile
      ai = new LiveAi(mod, message.level, message.seed, loaded, threads);
      ai.configure(message.settings);
      postMessage({ type: "ready", id, threads });
    } else if (message.type === "settings") {
      ai?.configure(message.settings);
    } else if (message.type === "more") {
      if (!ai || message.id !== current) return;
      const started = performance.now();
      const masks = ai.step();
      const ms = performance.now() - started;
      postMessage({ type: "chunk", id, masks, ms, info: ai.info(), status: ai.status }, { transfer: [masks.buffer] });
    } else if (message.type === "stop") {
      current++;
      ai?.destroy();
      ai = null;
    }
  } catch (error) {
    if (message.type === "start") nets = null; // retry the download next time
    postMessage({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
  }
};
