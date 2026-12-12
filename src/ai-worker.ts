// The Live AI worker: runs Fallgorithm's search (src/engine/ai.mjs) off the main thread,
// one piece per request, so the page keeps drawing at 60 fps while it thinks.
//
// in:  {type: "start", id, base, level, seed, settings} -> {type: "ready", id, threads}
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

async function fetchNets(base: string): Promise<Uint8Array[]> {
  return Promise.all(NET_FILES.map(async (name) => {
    const response = await fetch(`${base}ai/${name}`);
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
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
      const [mod, loaded] = await Promise.all([loadAi(threads > 1), nets ??= fetchNets(message.base)]);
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
