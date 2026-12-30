#define XDEC32_SH(SH_ARR, KIND_EXPR, W_EXPR, GRID_EXPR, ROW_EXPR, COLS_EXPR, J_EXPR, DST_EXPR) { \
    uint _k = (KIND_EXPR); \
    U32 _w = (W_EXPR); \
    U32 _g = (GRID_EXPR); \
    uint _row = (ROW_EXPR); \
    uint _cols = (COLS_EXPR); \
    uint _j = (J_EXPR); \
    uint _dst = (DST_EXPR); \
    if (_k == 3u) { \
        uint sb = _j >> 3; \
        uint s = _j & 7u; \
        uint base = _row * ((_cols >> 8) * 36u) + sb * 36u; \
        vec2 dm = unpackHalf2x16(_w.v[base]); \
        uint scv; \
        uint mn; \
        if (s < 4u) { \
            scv = q4k_byte(_w, base + 1u, s) & 63u; \
            mn = q4k_byte(_w, base + 1u, s + 4u) & 63u; \
        } else { \
            scv = (q4k_byte(_w, base + 1u, s + 4u) & 0xFu) | ((q4k_byte(_w, base + 1u, s - 4u) >> 6u) << 4u); \
            mn = (q4k_byte(_w, base + 1u, s + 4u) >> 4u) | ((q4k_byte(_w, base + 1u, s) >> 6u) << 4u); \
        } \
        float d = dm.x * float(scv); \
        float m = dm.y * float(mn); \
        uint qb = base + 4u + 8u * (s >> 1); \
        uint shift = 4u * (s & 1u); \
        [[unroll]] for (uint k = 0u; k < 8u; k++) { \
            uint q = _w.v[qb + k] >> shift; \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                SH_ARR[_dst + 4u * k + e] = float16_t(d * float((q >> (8u * e)) & 0xFu) - m); \
            } \
        } \
    } else if (_k == 4u) { \
        uint ib = _j & 7u; \
        uint blk = _row * ((_cols >> 8) * 66u) + (_j >> 3) * 66u; \
        float d = unpackHalf2x16(rh(_w, blk)).x; \
        uint q = blk + 2u + 8u * ib; \
        uint idx = rw(_w, q); \
        uint ss = rw(_w, q + 4u); \
        float db = d * (0.5 + float(ss >> 28)) * 0.25; \
        [[unroll]] for (uint l = 0u; l < 4u; l++) { \
            uint gi = 2u * ((idx >> (8u * l)) & 255u); \
            uint lo = _g.v[gi]; \
            uint hi = _g.v[gi + 1u]; \
            uint sg = ks((ss >> (7u * l)) & 127u); \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                float g0 = db * float((lo >> (8u * e)) & 0xFFu); \
                float g1 = db * float((hi >> (8u * e)) & 0xFFu); \
                SH_ARR[_dst + 8u * l + e] = float16_t((sg & (1u << e)) != 0u ? -g0 : g0); \
                SH_ARR[_dst + 8u * l + 4u + e] = float16_t((sg & (16u << e)) != 0u ? -g1 : g1); \
            } \
        } \
    } else if (_k == 5u) { \
        uint ib = _j & 7u; \
        uint blk = _row * ((_cols >> 8) * 74u) + (_j >> 3) * 74u; \
        float d = unpackHalf2x16(rh(_w, blk)).x; \
        uint q01 = rw(_w, blk + 2u + 8u * ib); \
        uint q23 = rw(_w, blk + 6u + 8u * ib); \
        uint sc = rb(_w, blk + 66u + ib); \
        float db0 = d * (0.5 + float(sc & 15u)) * 0.25; \
        float db1 = d * (0.5 + float(sc >> 4)) * 0.25; \
        [[unroll]] for (uint l = 0u; l < 4u; l++) { \
            uint qv = ((l < 2u ? q01 : q23) >> (16u * (l & 1u))) & 0xFFFFu; \
            uint gi = G2XS + 2u * (qv & 511u); \
            uint lo = _g.v[gi]; \
            uint hi = _g.v[gi + 1u]; \
            uint sg = ks(qv >> 9); \
            float db = l < 2u ? db0 : db1; \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                float g0 = db * float((lo >> (8u * e)) & 0xFFu); \
                float g1 = db * float((hi >> (8u * e)) & 0xFFu); \
                SH_ARR[_dst + 8u * l + e] = float16_t((sg & (1u << e)) != 0u ? -g0 : g0); \
                SH_ARR[_dst + 8u * l + 4u + e] = float16_t((sg & (16u << e)) != 0u ? -g1 : g1); \
            } \
        } \
    } else if (_k == 6u) { \
        uint ib = _j & 7u; \
        uint blk = _row * ((_cols >> 8) * 82u) + (_j >> 3) * 82u; \
        float d = unpackHalf2x16(rh(_w, blk)).x; \
        uint qs4 = rw(_w, blk + 2u + 4u * ib); \
        uint sg4 = rw(_w, blk + 34u + 4u * ib); \
        uint h = rb(_w, blk + 66u + ib); \
        uint sc = rb(_w, blk + 74u + ib); \
        float db0 = d * (0.5 + float(sc & 15u)) * 0.25; \
        float db1 = d * (0.5 + float(sc >> 4)) * 0.25; \
        [[unroll]] for (uint l = 0u; l < 4u; l++) { \
            uint gi = G2S + 2u * (((qs4 >> (8u * l)) & 255u) | ((h << (8u - 2u * l)) & 0x300u)); \
            uint lo = _g.v[gi]; \
            uint hi = _g.v[gi + 1u]; \
            uint sg = (sg4 >> (8u * l)) & 255u; \
            float db = l < 2u ? db0 : db1; \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                float g0 = db * float((lo >> (8u * e)) & 0xFFu); \
                float g1 = db * float((hi >> (8u * e)) & 0xFFu); \
                SH_ARR[_dst + 8u * l + e] = float16_t((sg & (1u << e)) != 0u ? -g0 : g0); \
                SH_ARR[_dst + 8u * l + 4u + e] = float16_t((sg & (16u << e)) != 0u ? -g1 : g1); \
            } \
        } \
    } else if (_k == 7u) { \
        uint ib = _j & 7u; \
        uint blk = _row * ((_cols >> 8) * 98u) + (_j >> 3) * 98u; \
        float d = unpackHalf2x16(rh(_w, blk)).x; \
        uint qa = rw(_w, blk + 2u + 8u * ib); \
        uint qb = rw(_w, blk + 6u + 8u * ib); \
        uint aux = rw(_w, blk + 66u + 4u * ib); \
        float db = d * (0.5 + float(aux >> 28)) * 0.5; \
        [[unroll]] for (uint l = 0u; l < 4u; l++) { \
            uint qq = l < 2u ? qa : qb; \
            uint sh = 16u * (l & 1u); \
            uint lo = _g.v[G3XXS + ((qq >> sh) & 255u)]; \
            uint hi = _g.v[G3XXS + ((qq >> (sh + 8u)) & 255u)]; \
            uint sg = ks((aux >> (7u * l)) & 127u); \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                float g0 = db * float((lo >> (8u * e)) & 0xFFu); \
                float g1 = db * float((hi >> (8u * e)) & 0xFFu); \
                SH_ARR[_dst + 8u * l + e] = float16_t((sg & (1u << e)) != 0u ? -g0 : g0); \
                SH_ARR[_dst + 8u * l + 4u + e] = float16_t((sg & (16u << e)) != 0u ? -g1 : g1); \
            } \
        } \
    } else if (_k == 8u) { \
        uint ib = _j & 7u; \
        uint blk = _row * ((_cols >> 8) * 110u) + (_j >> 3) * 110u; \
        float d = unpackHalf2x16(rh(_w, blk)).x; \
        uint qa = rw(_w, blk + 2u + 8u * ib); \
        uint qb = rw(_w, blk + 6u + 8u * ib); \
        uint h = rb(_w, blk + 66u + ib); \
        uint sg4 = rw(_w, blk + 74u + 4u * ib); \
        uint sc = rb(_w, blk + 106u + ib / 2u); \
        float db = d * float(1u + 2u * ((ib & 1u) == 0u ? (sc & 15u) : (sc >> 4))); \
        [[unroll]] for (uint l = 0u; l < 4u; l++) { \
            uint qq = l < 2u ? qa : qb; \
            uint sh = 16u * (l & 1u); \
            uint lo = _g.v[G3S + (((qq >> sh) & 255u) | ((h << (8u - 2u * l)) & 256u))]; \
            uint hi = _g.v[G3S + (((qq >> (sh + 8u)) & 255u) | ((h << (7u - 2u * l)) & 256u))]; \
            uint sg = (sg4 >> (8u * l)) & 255u; \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                float g0 = db * float((lo >> (8u * e)) & 0xFFu); \
                float g1 = db * float((hi >> (8u * e)) & 0xFFu); \
                SH_ARR[_dst + 8u * l + e] = float16_t((sg & (1u << e)) != 0u ? -g0 : g0); \
                SH_ARR[_dst + 8u * l + 4u + e] = float16_t((sg & (16u << e)) != 0u ? -g1 : g1); \
            } \
        } \
    } else if (_k == 9u) { \
        uint ib = _j & 7u; \
        uint blk = _row * ((_cols >> 8) * 136u) + (_j >> 3) * 136u; \
        float d = unpackHalf2x16(rh(_w, blk)).x; \
        uint shv = rh(_w, blk + 2u); \
        uint sl = rb(_w, blk + 4u + ib / 2u); \
        uint ls = ((sl >> (4u * (ib & 1u))) & 15u) | (((shv >> (2u * ib)) & 3u) << 4); \
        float db = d * float(int(ls) - 32); \
        [[unroll]] for (uint k = 0u; k < 4u; k++) { \
            uint q = rw(_w, blk + 8u + 16u * ib + 4u * k); \
            [[unroll]] for (uint e = 0u; e < 4u; e++) { \
                uint n0 = (q >> (8u * e)) & 15u; \
                uint n1 = (q >> (8u * e + 4u)) & 15u; \
                SH_ARR[_dst + 4u * k + e] = float16_t(db * s8(_g.v[GKV + (n0 >> 2)], n0 & 3u)); \
                SH_ARR[_dst + 16u + 4u * k + e] = float16_t(db * s8(_g.v[GKV + (n1 >> 2)], n1 & 3u)); \
            } \
        } \
    } else { \
        float v8[8]; \
        [[unroll]] for (uint part = 0u; part < 4u; part++) { \
            dec8x(_w, _g, _k, _cols, _row, _j * 32u, part, v8); \
            [[unroll]] for (uint e = 0u; e < 8u; e++) SH_ARR[_dst + part * 8u + e] = to_f16(v8[e]); \
        } \
    } \
}

void unpack8s_w(uint lo, uint hi, uint s, float db, uint base, inout float wv[32]) {
    [[unroll]] for (uint e = 0u; e < 4u; e++) {
        float g0 = db * float((lo >> (8u * e)) & 0xFFu);
        float g1 = db * float((hi >> (8u * e)) & 0xFFu);
        wv[base + e] = (s & (1u << e)) != 0u ? -g0 : g0;
        wv[base + 4u + e] = (s & (16u << e)) != 0u ? -g1 : g1;
    }
}

void xdec32(uint kind, U32 w, U32 grid, uint row, uint cols, uint j, out float wv[32]) {
    if (kind == 3u) {
        uint sb = j >> 3;
        uint s = j & 7u;
        uint base = row * ((cols >> 8) * 36u) + sb * 36u;
        vec2 dm = unpackHalf2x16(w.v[base]);
        uint scv;
        uint mn;
        if (s < 4u) {
            scv = q4k_byte(w, base + 1u, s) & 63u;
            mn = q4k_byte(w, base + 1u, s + 4u) & 63u;
        } else {
            scv = (q4k_byte(w, base + 1u, s + 4u) & 0xFu) | ((q4k_byte(w, base + 1u, s - 4u) >> 6u) << 4u);
            mn = (q4k_byte(w, base + 1u, s + 4u) >> 4u) | ((q4k_byte(w, base + 1u, s) >> 6u) << 4u);
        }
        float d = dm.x * float(scv);
        float m = dm.y * float(mn);
        uint qb = base + 4u + 8u * (s >> 1);
        uint shift = 4u * (s & 1u);
        [[unroll]] for (uint k = 0u; k < 8u; k++) {
            uint q = w.v[qb + k] >> shift;
            [[unroll]] for (uint e = 0u; e < 4u; e++) {
                wv[4u * k + e] = d * float((q >> (8u * e)) & 0xFu) - m;
            }
        }
        return;
    }
    uint ib = j & 7u;
    if (kind == 4u) {
        uint blk = row * ((cols >> 8) * 66u) + (j >> 3) * 66u;
        float d = unpackHalf2x16(rh(w, blk)).x;
        uint q = blk + 2u + 8u * ib;
        uint idx = rw(w, q);
        uint ss = rw(w, q + 4u);
        float db = d * (0.5 + float(ss >> 28)) * 0.25;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint gi = 2u * ((idx >> (8u * l)) & 255u);
            unpack8s_w(grid.v[gi], grid.v[gi + 1u], ks((ss >> (7u * l)) & 127u), db, 8u * l, wv);
        }
        return;
    }
    if (kind == 5u) {
        uint blk = row * ((cols >> 8) * 74u) + (j >> 3) * 74u;
        float d = unpackHalf2x16(rh(w, blk)).x;
        uint q01 = rw(w, blk + 2u + 8u * ib);
        uint q23 = rw(w, blk + 6u + 8u * ib);
        uint sc = rb(w, blk + 66u + ib);
        float db0 = d * (0.5 + float(sc & 15u)) * 0.25;
        float db1 = d * (0.5 + float(sc >> 4)) * 0.25;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qv = ((l < 2u ? q01 : q23) >> (16u * (l & 1u))) & 0xFFFFu;
            uint gi = G2XS + 2u * (qv & 511u);
            unpack8s_w(grid.v[gi], grid.v[gi + 1u], ks(qv >> 9), l < 2u ? db0 : db1, 8u * l, wv);
        }
        return;
    }
    if (kind == 6u) {
        uint blk = row * ((cols >> 8) * 82u) + (j >> 3) * 82u;
        float d = unpackHalf2x16(rh(w, blk)).x;
        uint qs4 = rw(w, blk + 2u + 4u * ib);
        uint sg4 = rw(w, blk + 34u + 4u * ib);
        uint h = rb(w, blk + 66u + ib);
        uint sc = rb(w, blk + 74u + ib);
        float db0 = d * (0.5 + float(sc & 15u)) * 0.25;
        float db1 = d * (0.5 + float(sc >> 4)) * 0.25;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint gi = G2S + 2u * (((qs4 >> (8u * l)) & 255u) | ((h << (8u - 2u * l)) & 0x300u));
            unpack8s_w(grid.v[gi], grid.v[gi + 1u], (sg4 >> (8u * l)) & 255u, l < 2u ? db0 : db1, 8u * l, wv);
        }
        return;
    }
    if (kind == 7u) {
        uint blk = row * ((cols >> 8) * 98u) + (j >> 3) * 98u;
        float d = unpackHalf2x16(rh(w, blk)).x;
        uint qa = rw(w, blk + 2u + 8u * ib);
        uint qb = rw(w, blk + 6u + 8u * ib);
        uint aux = rw(w, blk + 66u + 4u * ib);
        float db = d * (0.5 + float(aux >> 28)) * 0.5;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qq = l < 2u ? qa : qb;
            uint sh = 16u * (l & 1u);
            uint lo = grid.v[G3XXS + ((qq >> sh) & 255u)];
            uint hi = grid.v[G3XXS + ((qq >> (sh + 8u)) & 255u)];
            unpack8s_w(lo, hi, ks((aux >> (7u * l)) & 127u), db, 8u * l, wv);
        }
        return;
    }
    if (kind == 8u) {
        uint blk = row * ((cols >> 8) * 110u) + (j >> 3) * 110u;
        float d = unpackHalf2x16(rh(w, blk)).x;
        uint qa = rw(w, blk + 2u + 8u * ib);
        uint qb = rw(w, blk + 6u + 8u * ib);
        uint h = rb(w, blk + 66u + ib);
        uint sg4 = rw(w, blk + 74u + 4u * ib);
        uint sc = rb(w, blk + 106u + ib / 2u);
        float db = d * float(1u + 2u * ((ib & 1u) == 0u ? (sc & 15u) : (sc >> 4)));
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qq = l < 2u ? qa : qb;
            uint sh = 16u * (l & 1u);
            uint lo = grid.v[G3S + (((qq >> sh) & 255u) | ((h << (8u - 2u * l)) & 256u))];
            uint hi = grid.v[G3S + (((qq >> (sh + 8u)) & 255u) | ((h << (7u - 2u * l)) & 256u))];
            unpack8s_w(lo, hi, (sg4 >> (8u * l)) & 255u, db, 8u * l, wv);
        }
        return;
    }
    if (kind == 9u) {
        uint blk = row * ((cols >> 8) * 136u) + (j >> 3) * 136u;
        float d = unpackHalf2x16(rh(w, blk)).x;
        uint shv = rh(w, blk + 2u);
        uint sl = rb(w, blk + 4u + ib / 2u);
        uint ls = ((sl >> (4u * (ib & 1u))) & 15u) | (((shv >> (2u * ib)) & 3u) << 4);
        float db = d * float(int(ls) - 32);
        [[unroll]] for (uint k = 0u; k < 4u; k++) {
            uint q = rw(w, blk + 8u + 16u * ib + 4u * k);
            [[unroll]] for (uint e = 0u; e < 4u; e++) {
                uint n0 = (q >> (8u * e)) & 15u;
                uint n1 = (q >> (8u * e + 4u)) & 15u;
                wv[4u * k + e] = db * s8(grid.v[GKV + (n0 >> 2)], n0 & 3u);
                wv[16u + 4u * k + e] = db * s8(grid.v[GKV + (n1 >> 2)], n1 & 3u);
            }
        }
        return;
    }
    float v8[8];
    [[unroll]] for (uint part = 0u; part < 4u; part++) {
        dec8x(w, grid, kind, cols, row, j * 32u, part, v8);
        [[unroll]] for (uint e = 0u; e < 8u; e++) wv[part * 8u + e] = v8[e];
    }
}
