"""Record the bot games the web app plays against.

Each bot is fallgorithm's C++ reach_plan agent (Experiment 012) with a handicap:
a tap speed, a reaction time and, for the weaker bots, evaluation weights that
care less about holes and Tetrises. The exceptions are the two strongest bots at
level 18, which are fallgorithm's final record agents (three value networks plus
deep search) on their own formats:

- Master (20 Hz / 300 ms): v36, Experiment 036 (1,915,044 on 012's held-out 1,000).
- Fallgorithm (30 Hz / 300 ms): d3v18, Experiment 041 (2,567,392 on the same seeds).

Their networks were trained only on level-18 starts and switch at fixed line
counts, so level-9 games stay on Experiment 012. A game is recorded as its
controller input, one byte per frame, gzipped, so the browser replays it on the
same engine.

Run it with fallgorithm's Python, from a clean copy of fallgorithm at the commit
below with its native library built against the engine in ../engine:

    git -C ~/projects/code/fallgorithm archive 5cb6fb5 | tar -x -C /tmp/fg
    (cd /tmp/fg && BLOCK_STACK_ROOT=<block-stack at 4d46782> \\
        ~/projects/code/fallgorithm/.venv/bin/python scripts/build_native.py)
    PYTHONPATH=/tmp/fg/src ~/projects/code/fallgorithm/.venv/bin/python \\
        tools/make_bots.py --fallgorithm /tmp/fg

A v36 game takes about three minutes of CPU and a d3v18 game about five, so
their 200 games take ~30 minutes on 30 processes; the other 800 take about three.

Then run `npm run verify` to replay every game in the WebAssembly engine.
"""

from __future__ import annotations

import argparse
import gzip
import json
from multiprocessing import Pool
from pathlib import Path
import random
import statistics

from block_stack_ai import native
from block_stack_ai.limits import Limits

FALLGORITHM_COMMIT = "5cb6fb5"
ENGINE_COMMIT = "4d46782"
GAME = {"ruleset": "classic_ntsc_double_killscreen", "mode": "endless", "height": 0}
LINE_CAP = 430
FRAME_CAP = 150_000
LEVELS = (9, 18)
SEED_COUNT = 100

BOTS = [
    {"id": "rookie", "name": "Rookie", "style": "sloppy", "tap_hz": 6, "reaction_ms": 700,
     "blurb": "Slow hands, leaves holes, never plans for Tetrises."},
    {"id": "club", "name": "Club Player", "style": "sloppy", "tap_hz": 10, "reaction_ms": 400,
     "blurb": "Quicker, but still leaves holes and takes whatever lines it can."},
    {"id": "pro", "name": "Pro", "style": "full", "tap_hz": 15, "reaction_ms": 300,
     "blurb": "Fallgorithm's full evaluation at a human 15 taps a second."},
    {"id": "master", "name": "Master", "style": "full", "tap_hz": 20, "reaction_ms": 300,
     "record": {18: "v36"},
     "blurb": "Fallgorithm's 20 Hz record agent (v36) at level 18, Experiment 012 at "
              "level 9. Builds for Tetrises at 20 taps a second."},
    {"id": "fallgorithm", "name": "Fallgorithm", "style": "full", "tap_hz": 30, "reaction_ms": 300,
     "record": {18: "d3v18"},
     "blurb": "Fallgorithm's 30 Hz record agent (d3v18) at level 18, Experiment 012 at "
              "level 9: the BetaTetris benchmark format."},
]

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "bots"


def weights(full: dict[str, float], style: str) -> dict[str, float]:
    """Experiment 012's weights, or the 'sloppy' ones: holes count a tenth, no Tetris plan."""
    if style == "full":
        return full
    sloppy = {name: value * 0.1 if "holes" in name else value for name, value in full.items()}
    sloppy["build_tetrises"] = 0.0
    return sloppy


# record agent -> (format, its experiment for the index)
RECORD_AGENTS = {"v36": ((20, 300), "036 v36"), "d3v18": ((30, 300), "041 d3v18")}


def record_game(agent: str, seed: int) -> dict:
    """A level-18 game of a record agent through the function its record was played with
    (experiment036._game for v36, experiment041._game for d3v18), its networks' sha256s
    checked; refuses a setup that is not the game this site records."""
    from block_stack_ai import experiment031 as e31, experiment033 as e33
    from block_stack_ai import experiment036 as e36, experiment036eval as e36eval
    from block_stack_ai import experiment039 as e39, experiment041 as e41
    frozen = (e33 if agent == "v36" else e31)._frozen()[0]
    tap_hz, reaction_ms = RECORD_AGENTS[agent][0]
    want = {"game": GAME | {"start_level": 18}, "line_cap": LINE_CAP, "frame_cap": FRAME_CAP,
            "formats": [{"tap_hz": tap_hz, "reaction_ms": reaction_ms}]}
    got = {key: frozen[key] for key in want}
    if got != want:
        raise ValueError(f"{agent}'s setup {got} is not this site's {want}")
    if agent == "v36":
        found = e36eval.v36()  # checks the networks against 036's decision
        game = e36._game(seed, found["early"], found["mid"])[0]
    else:
        for path in e41.network_paths("d3v18").values():
            if e41._sha(path) != e41.NETWORK_SHA256[e41._rel(path)]:
                raise ValueError(f"{path} is not its pinned network")
        game = e41._game(seed, "d3v18")
    e39.tap_check("v36" if agent == "v36" else "v39r", game["inputs"])
    return game


def play(job: tuple[dict, int, int, dict[str, float]]) -> dict:
    bot, level, seed, params = job
    agent = bot.get("record", {}).get(level)
    if agent is not None:
        if (bot["tap_hz"], bot["reaction_ms"]) != RECORD_AGENTS[agent][0]:
            raise ValueError(f"{agent} only plays its own format, not {bot['id']}'s")
        game = record_game(agent, seed)
    else:
        game = native.play_game(GAME | {"start_level": level}, seed, line_cap=LINE_CAP,
                                frame_cap=FRAME_CAP,
                                limits=Limits(bot["tap_hz"], bot["reaction_ms"]),
                                params=native.params(params))
    path = OUT / str(level) / bot["id"] / f"{seed}.bin"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(game["inputs"], compresslevel=9, mtime=0))
    return {"seed": seed, "score": game["score"], "lines": game["lines"],
            "frames": game["frames"], "end": game["stopping_reason"],
            "hash": game["final_state_hash"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--fallgorithm", type=Path, required=True,
                        help=f"clean fallgorithm copy at {FALLGORITHM_COMMIT}")
    parser.add_argument("--jobs", type=int, default=30)
    args = parser.parse_args()
    full = json.loads((args.fallgorithm / "experiments" / "012-native-cem" /
                       "final_params.json").read_text())["resolved"]
    seeds = sorted(random.Random(2026).sample(range(1, 65536), SEED_COUNT))
    index = {"engine": f"block-stack {ENGINE_COMMIT}", "fallgorithm": FALLGORITHM_COMMIT,
             "ruleset": GAME["ruleset"], "levels": list(LEVELS), "seeds": seeds,
             "bots": [], "games": {}}
    with Pool(args.jobs) as pool:
        for bot in BOTS:
            params = weights(full, bot["style"])
            entry = dict(bot, typical={})
            record = entry.pop("record", {})
            entry["agents"] = {str(level): RECORD_AGENTS[record[level]][1] if level in record
                               else "012" for level in LEVELS}
            for level in LEVELS:
                games = pool.map(play, [(bot, level, seed, params) for seed in seeds])
                index["games"][f"{level}/{bot['id']}"] = games
                scores = [game["score"] for game in games]
                lines = [game["lines"] for game in games]
                entry["typical"][str(level)] = {"score": round(statistics.median(scores)),
                                                "lines": round(statistics.median(lines))}
                print(f"{bot['id']:12} level {level}: median score {statistics.median(scores):>9,.0f}"
                      f"  lines {statistics.median(lines):>5.1f}", flush=True)
            index["bots"].append(entry)
    (OUT / "index.json").write_text(json.dumps(index, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
