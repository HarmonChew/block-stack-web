// Fallgorithm's record agents, live in the browser: plain C functions for WebAssembly.
//
// One context holds a game on the vendored engine (engine/) and fallgorithm's search with
// its value networks (ai/, see ai/VENDORED.md). The page asks for one piece at a time:
// ai_step plays every frame up to the next piece's spawn and returns those frames'
// controller masks, which the page replays on its own engine (src/engine/arena.mjs) to
// draw them. Settings staged with ai_configure take effect at the next spawn, never
// mid-piece, so a piece in flight keeps the tap timers and reaction frame it began with.
//
// The agent (LiveAgent) is fallgorithm's native/agent.hpp BasicAgent without the
// self-play exploration, playing NetSearcher directly. The record games played it inside
// HybridSearcher with the rollout policy switched off (switch level never reached), so
// every decision went to NetSearcher exactly as here. At the record settings a game is
// the native game, input for input: tests/ai-parity.test.ts checks stored record games.

#include "blocks/game.hpp"
#include "netsearch.hpp"

#include <emscripten/emscripten.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

using namespace fallgorithm;

namespace {

// native/agent.hpp's visible_columns: the twenty visible rows only.
Columns visible_columns(const blocks::State& state) {
    Columns columns{};
    for (int row = 0; row < height; ++row) {
        for (int column = 0; column < width; ++column) {
            if (state.board[row * width + column]) {
                columns[column] |= 1u << (row + hidden_rows);
            }
        }
    }
    return columns;
}

// Network slots, loaded by ai_load_net.
enum Slot { v36_early, v36_mid, d3v18_early, d3v18_mid, shared_late, slot_count };
enum NetSet { net_v36 = 0, net_d3v18 = 1 };
// Search depth: 1 = fast (020's search: value at the commit, current + preview at the
// adjust), 2 = 026/027's deep commit and adjust, 3 = the record agents' search (035's
// third unknown piece from level 29).
enum Depth { depth_fast = 1, depth_realtime = 2, depth_record = 3 };

constexpr int benchmark_line_cap = 430;
constexpr int mid_from_lines = 230;   // experiment030.MID_FROM
constexpr int late_from_lines = 320;  // experiment029.LATE_FROM
// Endless play: the networks were trained toward a 430-line cap ("lines left" is an
// input). Past 320 lines the search's cap rolls forward so the late network keeps seeing
// the 110 lines left it was trained on.
constexpr int endless_window = benchmark_line_cap - late_from_lines;

struct Settings {
    int interval = 2;   // frames between presses of a kind (limits.Limits.tap_interval)
    int reaction = 18;  // frames before the preview is used (limits.Limits.reaction_frames)
    int depth = depth_record;
    int nets = net_d3v18;
    int line_cap = benchmark_line_cap;  // 0: endless
};

NetSearcher make_searcher(const ValueNetwork* nets, const Settings& settings, int lines) {
    const bool v36 = settings.nets == net_v36;
    const int cap = settings.line_cap > 0
                        ? settings.line_cap
                        : std::max(benchmark_line_cap, lines + endless_window);
    NetSearcher searcher(&nets[v36 ? v36_early : d3v18_early], cap);
    if (settings.depth >= depth_realtime) {
        // 035's search_for_036 (v36) and 041's d3v18 search: the same numbers.
        searcher.set_deep(18, 8, 28);
        searcher.set_deep2(18, 4);
    }
    if (settings.depth >= depth_record) {
        searcher.set_deep3(29, 1000, 2, 2, 2);
    }
    searcher.set_late_net(&nets[shared_late], late_from_lines);
    searcher.set_mid_net(&nets[v36 ? v36_mid : d3v18_mid], mid_from_lines);
    return searcher;
}

// native/agent.hpp's BasicAgent::act and decide, exploration removed, with the tap
// interval, reaction time and searcher replaceable between pieces.
class LiveAgent {
public:
    LiveAgent(const NetSearcher& searcher, int interval, int reaction)
        : searcher_(searcher), interval_(interval), reaction_(reaction) {}

    void replace(const NetSearcher& searcher, int interval, int reaction) {
        searcher_ = searcher;
        interval_ = interval;
        reaction_ = reaction;
    }

    // True when the next act() starts a new piece (its commit decision).
    bool at_spawn(const blocks::Game& game) const {
        const blocks::State& state = game.state();
        return state.phase == blocks::Phase::Active && !game.terminal() &&
               static_cast<long long>(state.piece_count) != piece_count_;
    }

    bool act(const blocks::Game& game, std::uint8_t& mask) {
        const blocks::State& state = game.state();
        mask = 0;
        if (state.phase != blocks::Phase::Active || game.terminal()) {
            return true;
        }
        const bool current_is_i = state.current == blocks::Piece::I;
        const bool preview_is_i = state.next == blocks::Piece::I;
        if (static_cast<long long>(state.piece_count) != piece_count_) {
            piece_count_ = state.piece_count;
            frame_ = 0;
            shift_wait_ = rotate_wait_ = 0;
            have_target_ = false;
            pieces += 1;
            drought_before_ = drought_;
            if (reaction_ == 0) {
                drought_ = current_is_i || preview_is_i ? 0 : drought_before_ + 1;
                if (!decide(game, true)) {
                    return false;
                }
            } else {
                drought_ = current_is_i ? 0 : drought_before_ + 1;
                if (!decide(game, false)) {
                    return false;
                }
            }
        } else if (reaction_ > 0 && frame_ == reaction_) {
            adjusts += 1;
            drought_ = current_is_i || preview_is_i ? 0 : drought_before_ + 1;
            if (!decide(game, true)) {
                return false;
            }
        }
        const int index = frame_ - base_;
        mask = index < static_cast<int>(masks_.size()) ? masks_[index] : 0;
        shift_wait_ = mask & (press_left | press_right) ? interval_ - 1 : std::max(0, shift_wait_ - 1);
        rotate_wait_ = mask & (press_cw | press_ccw) ? interval_ - 1 : std::max(0, rotate_wait_ - 1);
        frame_ += 1;
        return true;
    }

    int pieces = 0, adjusts = 0, switches = 0, decisions = 0;
    int drought() const { return drought_; }

private:
    bool decide(const blocks::Game& game, bool preview_known) {
        const blocks::State& state = game.state();
        const Position position{
            visible_columns(state),
            static_cast<int>(state.current),
            preview_known ? static_cast<int>(state.next) : -1,
            Flight{state.orientation, state.x, state.y, state.gravity_counter,
                   state.first_delay_remaining, shift_wait_, rotate_wait_},
            drought_,
            state.level,
            state.lines,
            game.config().start_level,
            game.config().ruleset == blocks::RulesetId::ClassicNtscDoubleKillscreen,
            interval_};
        decisions += 1;
        if (!searcher_.search(position, choice_)) {
            return false;
        }
        if (have_target_ && (!choice_.found || choice_.orientation != target_orientation_ ||
                             choice_.x != target_x_)) {
            switches += 1;
        }
        have_target_ = choice_.found;
        target_orientation_ = choice_.orientation;
        target_x_ = choice_.x;
        masks_ = choice_.found ? choice_.masks : std::vector<std::uint8_t>{};
        base_ = frame_;
        return true;
    }

    NetSearcher searcher_;
    Choice choice_;
    int interval_, reaction_;
    long long piece_count_ = -1;
    int frame_ = 0, base_ = 0, shift_wait_ = 0, rotate_wait_ = 0;
    int drought_ = 0, drought_before_ = 0;
    bool have_target_ = false;
    int target_orientation_ = 0, target_x_ = 0;
    std::vector<std::uint8_t> masks_;
};

// Test B: a pool of threads, each with its own searcher copied from the agent's. The
// calling thread works too. Helpers are recopied after the agent's searcher changes.
class ThreadPool : public SearchPool {
public:
    explicit ThreadPool(int threads) : threads_(threads) {
        for (int id = 1; id < threads_; ++id) {
            workers_.emplace_back([this, id] { loop(id); });
        }
    }
    ~ThreadPool() override {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stopping_ = true;
            generation_ += 1;
        }
        wake_.notify_all();
        for (auto& worker : workers_) worker.join();
    }
    void reset() { stale_ = true; }

    void run(const NetSearcher& master, int n,
             const std::function<void(NetSearcher&, int)>& task) override {
        if (stale_) {
            helpers_.clear();
            for (int id = 0; id < threads_; ++id) {
                helpers_.push_back(master);
                helpers_.back().set_pool(nullptr);
            }
            stale_ = false;
        }
        for (auto& helper : helpers_) helper.follow(master);
        {
            std::lock_guard<std::mutex> lock(mutex_);
            task_ = &task;
            count_.store(n);
            next_.store(0);
            done_ = 0;
            generation_ += 1;
        }
        wake_.notify_all();
        work(0);
        std::unique_lock<std::mutex> lock(mutex_);
        finished_.wait(lock, [this] { return done_ == count_; });
        task_ = nullptr;
    }

private:
    void work(int id) {
        int finished = 0;
        for (int i = next_.fetch_add(1); i < count_; i = next_.fetch_add(1)) {
            (*task_)(helpers_[id], i);
            finished += 1;
        }
        if (finished) {
            std::lock_guard<std::mutex> lock(mutex_);
            done_ += finished;
            if (done_ == count_) finished_.notify_all();
        }
    }
    void loop(int id) {
        long long seen = 0;
        while (true) {
            {
                std::unique_lock<std::mutex> lock(mutex_);
                wake_.wait(lock, [&] { return generation_ != seen; });
                seen = generation_;
                if (stopping_) return;
                if (!task_) continue;
            }
            work(id);
        }
    }

    int threads_;
    std::vector<std::thread> workers_;
    std::vector<NetSearcher> helpers_;
    bool stale_ = true;
    std::mutex mutex_;
    std::condition_variable wake_, finished_;
    const std::function<void(NetSearcher&, int)>* task_ = nullptr;
    std::atomic<int> count_{0};
    int done_ = 0;
    std::atomic<int> next_{0};
    long long generation_ = 0;
    bool stopping_ = false;
};

// ai_step's status.
enum Status : int { playing = 0, game_over = 1, line_cap_reached = 2, frame_limit = 3, failed = -1 };

struct Context {
    explicit Context(const blocks::Config& config)
        : game(config), agent(NetSearcher(&nets[d3v18_early], benchmark_line_cap), 2, 18) {}

    ValueNetwork nets[slot_count];
    bool loaded[slot_count] = {};
    blocks::Game game;
    Settings active, pending;
    bool started = false;
    LiveAgent agent;
    std::vector<std::uint8_t> chunk;
    long long frames = 0;
    int frame_cap = 150'000;
    std::unique_ptr<ThreadPool> pool;  // Test B  // the record games' frame cap (experiment008), capped play only
    int status = playing;
};

bool valid(const Settings& s) {
    return s.interval >= 2 && s.interval <= 60 && s.reaction >= 0 && s.reaction <= 120 &&
           s.depth >= depth_fast && s.depth <= depth_record &&
           (s.nets == net_v36 || s.nets == net_d3v18) && s.line_cap >= 0;
}

// The stop rules of native/agent.hpp's play_game, checked before each frame's input.
int stop_reason(const Context& ctx) {
    const blocks::State& state = ctx.game.state();
    if (ctx.game.terminal()) {
        return game_over;
    }
    if (ctx.active.line_cap > 0 && state.lines >= ctx.active.line_cap) {
        return line_cap_reached;
    }
    if (ctx.active.line_cap > 0 && ctx.frames >= ctx.frame_cap) {
        return frame_limit;
    }
    return playing;
}

}  // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE Context* ai_create(int start_level, int seed) {
    if (start_level < 0 || start_level > 19 || seed < 0 || seed > 0xffff) {
        return nullptr;
    }
    blocks::Config config;
    config.ruleset = blocks::RulesetId::ClassicNtscDoubleKillscreen;
    config.mode = blocks::Mode::Endless;
    config.start_level = start_level;
    config.seed = static_cast<std::uint16_t>(seed);
    return new Context(config);
}

EMSCRIPTEN_KEEPALIVE void ai_destroy(Context* ctx) { delete ctx; }

// Test B: search with ``threads`` threads (1: none) from the next piece. Returns 1.
EMSCRIPTEN_KEEPALIVE int ai_threads(Context* ctx, int threads) {
    if (!ctx || threads < 1 || threads > 16) return 0;
    ctx->pool = threads > 1 ? std::make_unique<ThreadPool>(threads) : nullptr;
    return 1;
}

// Loads one network (fallgorithm's export bytes) into a slot. Returns 1, or 0 if the
// bytes are not a value network.
EMSCRIPTEN_KEEPALIVE int ai_load_net(Context* ctx, int slot, const unsigned char* data, int size) {
    if (!ctx || slot < 0 || slot >= slot_count || size < 0) {
        return 0;
    }
    ctx->loaded[slot] = ctx->nets[slot].load(data, static_cast<std::size_t>(size));
    return ctx->loaded[slot] ? 1 : 0;
}

// Stages settings for the next spawn (or the first piece). Returns 1, or 0 if invalid.
// line_cap 0 is endless.
EMSCRIPTEN_KEEPALIVE int ai_configure(Context* ctx, int interval, int reaction, int depth,
                                      int nets, int line_cap) {
    const Settings settings{interval, reaction, depth, nets, line_cap};
    if (!ctx || !valid(settings)) {
        return 0;
    }
    ctx->pending = settings;
    if (!ctx->started) {
        ctx->active = settings;  // the stop rules apply from the first frame
    }
    return 1;
}

// Plays every frame up to the next spawn (the first call: up to the first piece) and
// returns how many frames it played; ai_chunk holds their masks. ai_status says why play
// stopped, if it did.
EMSCRIPTEN_KEEPALIVE int ai_step(Context* ctx) {
    if (!ctx) {
        return 0;
    }
    ctx->chunk.clear();
    if (ctx->status != playing) {
        return 0;
    }
    for (int slot = 0; slot < slot_count; ++slot) {
        if (!ctx->loaded[slot]) {
            ctx->status = failed;
            return 0;
        }
    }
    bool decided = false;
    while (true) {
        ctx->status = stop_reason(*ctx);
        if (ctx->status != playing) {
            break;
        }
        if (ctx->agent.at_spawn(ctx->game)) {
            // The next piece starts the next chunk, and the frames before the first piece
            // are a chunk of their own.
            if (decided || (!ctx->started && !ctx->chunk.empty())) {
                break;
            }
            // The piece about to be decided plays with the staged settings.
            ctx->active = ctx->pending;
            NetSearcher searcher = make_searcher(ctx->nets, ctx->active, ctx->game.state().lines);
            if (ctx->pool) {
                searcher.set_pool(ctx->pool.get());
                ctx->pool->reset();
            }
            ctx->agent.replace(searcher, ctx->active.interval, ctx->active.reaction);
            ctx->started = true;
            decided = true;
            ctx->status = stop_reason(*ctx);
            if (ctx->status != playing) {
                break;
            }
        }
        std::uint8_t mask = 0;
        if (!ctx->agent.act(ctx->game, mask)) {
            ctx->status = failed;
            break;
        }
        ctx->game.tick(mask);
        ctx->chunk.push_back(mask);
        ctx->frames += 1;
    }
    return static_cast<int>(ctx->chunk.size());
}

EMSCRIPTEN_KEEPALIVE const std::uint8_t* ai_chunk(const Context* ctx) {
    return ctx ? ctx->chunk.data() : nullptr;
}

EMSCRIPTEN_KEEPALIVE int ai_status(const Context* ctx) { return ctx ? ctx->status : failed; }

// What the last ai_step played with and where the game stands, for the page's readout:
// [interval, reaction, depth, nets, line_cap, pieces, decisions, drought, lines, level].
EMSCRIPTEN_KEEPALIVE void ai_info(const Context* ctx, std::int32_t* out) {
    if (!ctx) {
        return;
    }
    const blocks::State& state = ctx->game.state();
    const std::int32_t values[] = {ctx->active.interval, ctx->active.reaction,
                                   ctx->active.depth,    ctx->active.nets,
                                   ctx->active.line_cap, ctx->agent.pieces,
                                   ctx->agent.decisions, ctx->agent.drought(),
                                   static_cast<std::int32_t>(state.lines),
                                   static_cast<std::int32_t>(state.level)};
    std::copy(std::begin(values), std::end(values), out);
}

// The game's final numbers, for the parity test: score (f64), then the state hash.
EMSCRIPTEN_KEEPALIVE double ai_score(const Context* ctx) {
    return ctx ? static_cast<double>(ctx->game.state().score) : 0.0;
}

EMSCRIPTEN_KEEPALIVE void ai_hash(const Context* ctx, std::uint32_t* out) {
    if (!ctx) {
        return;
    }
    const std::uint64_t hash = ctx->game.state_hash();
    out[0] = static_cast<std::uint32_t>(hash);
    out[1] = static_cast<std::uint32_t>(hash >> 32);
}

EMSCRIPTEN_KEEPALIVE double ai_frames(const Context* ctx) {
    return ctx ? static_cast<double>(ctx->frames) : 0.0;
}

}  // extern "C"
