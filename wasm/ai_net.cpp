// fallgorithm's native/net.cpp for WebAssembly: the same network arithmetic, written so
// the browser computes the values the native build does, bit for bit.
//
// fallgorithm builds net.cpp with -march=native -ffp-contract=fast, so on the machine the
// record games were played on every `h += x * row` of the first layer is a fused
// multiply-add (one rounding). WebAssembly has no deterministic fused multiply-add, so
// this file asks for one explicitly: std::fma, which Emscripten's libc (musl) computes
// exactly in software. A row with x == 1 (every board cell, the band and the last piece)
// is a plain add: 1 * w is exact, so fused and unfused agree and the fast path is safe.
// The rest of the network (net_layer2.cpp) is vendored unchanged; it never fuses.
#include "net.hpp"

#ifndef AI_NET_MODE
#define AI_NET_MODE 0  // 0: std::fma, bit for bit with native (the shipped build)
#endif

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstring>

namespace fallgorithm {

bool ValueNetwork::load(const unsigned char* data, std::size_t size, std::int32_t magic,
                        int inputs) {
    std::int32_t header[4];
    if (!data || size < sizeof(header)) {
        return false;
    }
    std::memcpy(header, data, sizeof(header));
    if (header[0] != magic || header[1] != inputs || header[2] < 1 || header[3] < 1) {
        return false;
    }
    hidden = header[2];
    hidden2 = header[3];
    const std::size_t sizes[] = {static_cast<std::size_t>(inputs) * hidden,
                                 static_cast<std::size_t>(hidden),
                                 static_cast<std::size_t>(hidden) * hidden2,
                                 static_cast<std::size_t>(hidden2),
                                 static_cast<std::size_t>(hidden2), 1};
    std::size_t total = 0;
    for (std::size_t part : sizes) {
        total += part;
    }
    if (size != sizeof(header) + total * sizeof(float)) {
        return false;
    }
    const unsigned char* at = data + sizeof(header);
    std::vector<float>* parts[] = {&w1, &b1, &w2, &b2, &w3};
    for (int index = 0; index < 5; ++index) {
        parts[index]->resize(sizes[index]);
        std::memcpy(parts[index]->data(), at, sizes[index] * sizeof(float));
        at += sizes[index] * sizeof(float);
    }
    std::memcpy(&b3, at, sizeof(float));
    w2t.resize(w2.size());
    for (int j = 0; j < hidden2; ++j) {
        for (int k = 0; k < hidden; ++k) {
            w2t[static_cast<std::size_t>(k) * hidden2 + j] = w2[static_cast<std::size_t>(j) * hidden + k];
        }
    }
    return true;
}

namespace {

// h += row (x == 1: exact product, fused or not).
inline void add_row_one(float* h, const float* row, int n) {
    for (int k = 0; k < n; ++k) {
        h[k] += row[k];
    }
}

// h = fma(x, row, h), one rounding, as the native build's vfmadd.
inline void add_row(float* h, const float* row, float x, int n) {
    if (x == 1.0f) {
        add_row_one(h, row, n);
        return;
    }
#if AI_NET_MODE == 1
    // Test A1: the fused product in double (exact: 24 x 24 bits fit in 53), one double
    // rounding of the sum, then one to float. Equal to fma except in rare double-rounding
    // ties.
    const double dx = x;
    for (int k = 0; k < n; ++k) {
        h[k] = static_cast<float>(dx * row[k] + h[k]);
    }
#elif AI_NET_MODE == 2
    // Test A2: unfused float multiply-add (two roundings), vectorized.
    for (int k = 0; k < n; ++k) {
        h[k] += x * row[k];
    }
#else
    for (int k = 0; k < n; ++k) {
        h[k] = std::fma(x, row[k], h[k]);
    }
#endif
}

void start(const ValueNetwork& net, const Columns& columns, std::vector<float>& h) {
    const int n = net.hidden;
    h.assign(net.b1.begin(), net.b1.end());
    for (int column = 0; column < width; ++column) {
        std::uint32_t visible = columns[column] >> hidden_rows;
        while (visible) {
            const int row = std::countr_zero(visible);
            visible &= visible - 1;
            add_row_one(h.data(), &net.w1[static_cast<std::size_t>(row * width + column) * n], n);
        }
    }
}

}  // namespace

double net_forward(const ValueNetwork& net, const Columns& columns, const double* features,
                   int band, int lines_left, int drought, int last) {
    const int n = net.hidden;
    thread_local std::vector<float> h;
    start(net, columns, h);
    int at = net_cells;
    for (int k = 0; k < 18; ++k) {
        if (features[k] != 0.0) {
            add_row(h.data(), &net.w1[static_cast<std::size_t>(at + k) * n],
                    static_cast<float>(features[k]), n);
        }
    }
    at += 18;
    add_row(h.data(), &net.w1[static_cast<std::size_t>(at + band) * n], 1.0f, n);
    at += 4;
    add_row(h.data(), &net.w1[static_cast<std::size_t>(at) * n],
            static_cast<float>(lines_left) / 100.0f, n);
    add_row(h.data(), &net.w1[static_cast<std::size_t>(at + 1) * n], static_cast<float>(drought), n);
    if (last >= 0) {
        add_row(h.data(), &net.w1[static_cast<std::size_t>(at + 2 + last) * n], 1.0f, n);
    }
    return net_finish(net, h.data());
}

}  // namespace fallgorithm
