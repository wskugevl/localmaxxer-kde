// INT8 hardware dot-product (dotPacked4x8EXT) dequant helpers for specialized MoE shaders.
// Requires tile.glsl (U32, rw, rh, rb, ks, q4k_byte, G2XS, G2S, G3XXS, G3S)
// and GL_EXT_integer_dot_product.

uint sign4_neg(uint w, uint s4) {
    // Every byte in IQ2/IQ3 grids is in [1, 62] (never 0, never >= 128),
    // so per-byte two's-complement negation (b ^ 0xFF) + 1 never carries across bytes.
    uint ones = ((s4 & 0xFu) * 0x00204081u) & 0x01010101u;
    uint mask = ones * 0xFFu;
    return (w ^ mask) + ones;
}

int dot8s_i8(uint lo, uint hi, uint s, uint xq0, uint xq1) {
    return dotPacked4x8EXT(int(sign4_neg(lo, s)), int(xq0))
         + dotPacked4x8EXT(int(sign4_neg(hi, s >> 4)), int(xq1));
}

float xsub_i8(uint kind, U32 w, U32 grid, uint row, uint cols, uint j, uint xq[8], float xd, float xsum) {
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
        uint qb = base + 4u + 8u * (s >> 1);
        uint shift = 4u * (s & 1u);
        int idot = 0;
        [[unroll]] for (uint k = 0u; k < 8u; k++) {
            uint qw = (w.v[qb + k] >> shift) & 0x0F0F0F0Fu;
            idot += dotPacked4x8EXT(int(qw), int(xq[k]));
        }
        return dm.x * float(scv) * (xd * float(idot)) - dm.y * float(mn) * xsum;
    }
    uint bsz = iq_bsz(kind);
    uint blk = row * ((cols >> 8) * bsz) + (j >> 3) * bsz;
    uint ib = j & 7u;
    float d = unpackHalf2x16(rh(w, blk)).x;
    if (kind == 4u) {
        uint q = blk + 2u + 8u * ib;
        uint idx = rw(w, q);
        uint ss = rw(w, q + 4u);
        int sum = 0;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint gi = 2u * ((idx >> (8u * l)) & 255u);
            sum += dot8s_i8(grid.v[gi], grid.v[gi + 1u], ks((ss >> (7u * l)) & 127u), xq[2u * l], xq[2u * l + 1u]);
        }
        return xd * float(sum) * d * (0.5 + float(ss >> 28)) * 0.25;
    } else if (kind == 5u) {
        uint q01 = rw(w, blk + 2u + 8u * ib);
        uint q23 = rw(w, blk + 6u + 8u * ib);
        uint sc = rb(w, blk + 66u + ib);
        int s0 = 0;
        int s1 = 0;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qv = ((l < 2u ? q01 : q23) >> (16u * (l & 1u))) & 0xFFFFu;
            uint gi = G2XS + 2u * (qv & 511u);
            int r = dot8s_i8(grid.v[gi], grid.v[gi + 1u], ks(qv >> 9), xq[2u * l], xq[2u * l + 1u]);
            if (l < 2u) s0 += r; else s1 += r;
        }
        return xd * d * 0.25 * ((0.5 + float(sc & 15u)) * float(s0) + (0.5 + float(sc >> 4)) * float(s1));
    } else if (kind == 6u) {
        uint qs4 = rw(w, blk + 2u + 4u * ib);
        uint sg4 = rw(w, blk + 34u + 4u * ib);
        uint h = rb(w, blk + 66u + ib);
        uint sc = rb(w, blk + 74u + ib);
        int s0 = 0;
        int s1 = 0;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint gi = G2S + 2u * (((qs4 >> (8u * l)) & 255u) | ((h << (8u - 2u * l)) & 0x300u));
            int r = dot8s_i8(grid.v[gi], grid.v[gi + 1u], (sg4 >> (8u * l)) & 255u, xq[2u * l], xq[2u * l + 1u]);
            if (l < 2u) s0 += r; else s1 += r;
        }
        return xd * d * 0.25 * ((0.5 + float(sc & 15u)) * float(s0) + (0.5 + float(sc >> 4)) * float(s1));
    } else if (kind == 7u) {
        uint qa = rw(w, blk + 2u + 8u * ib);
        uint qb = rw(w, blk + 6u + 8u * ib);
        uint aux = rw(w, blk + 66u + 4u * ib);
        int sum = 0;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qq = l < 2u ? qa : qb;
            uint sh = 16u * (l & 1u);
            uint lo = grid.v[G3XXS + ((qq >> sh) & 255u)];
            uint hi = grid.v[G3XXS + ((qq >> (sh + 8u)) & 255u)];
            sum += dot8s_i8(lo, hi, ks((aux >> (7u * l)) & 127u), xq[2u * l], xq[2u * l + 1u]);
        }
        return xd * float(sum) * d * (0.5 + float(aux >> 28)) * 0.5;
    } else {
        // kind == 8u (IQ3_S)
        uint qa = rw(w, blk + 2u + 8u * ib);
        uint qb = rw(w, blk + 6u + 8u * ib);
        uint h = rb(w, blk + 66u + ib);
        uint sg4 = rw(w, blk + 74u + 4u * ib);
        uint sc = rb(w, blk + 106u + ib / 2u);
        int sum = 0;
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qq = l < 2u ? qa : qb;
            uint sh = 16u * (l & 1u);
            uint lo = grid.v[G3S + (((qq >> sh) & 255u) | ((h << (8u - 2u * l)) & 256u))];
            uint hi = grid.v[G3S + (((qq >> (sh + 8u)) & 255u) | ((h << (7u - 2u * l)) & 256u))];
            sum += dot8s_i8(lo, hi, (sg4 >> (8u * l)) & 255u, xq[2u * l], xq[2u * l + 1u]);
        }
        return xd * float(sum) * d * float(1u + 2u * ((ib & 1u) == 0u ? (sc & 15u) : (sc >> 4)));
    }
}

void xdec32_i8(uint kind, U32 w, U32 grid, uint row, uint cols, uint j, out uint wq[8], out float sc0, out float sc1, out float mn) {
    mn = 0.0;
    if (kind == 3u) {
        uint sb = j >> 3;
        uint s = j & 7u;
        uint base = row * ((cols >> 8) * 36u) + sb * 36u;
        vec2 dm = unpackHalf2x16(w.v[base]);
        uint scv;
        uint mnv;
        if (s < 4u) {
            scv = q4k_byte(w, base + 1u, s) & 63u;
            mnv = q4k_byte(w, base + 1u, s + 4u) & 63u;
        } else {
            scv = (q4k_byte(w, base + 1u, s + 4u) & 0xFu) | ((q4k_byte(w, base + 1u, s - 4u) >> 6u) << 4u);
            mnv = (q4k_byte(w, base + 1u, s + 4u) >> 4u) | ((q4k_byte(w, base + 1u, s) >> 6u) << 4u);
        }
        uint qb = base + 4u + 8u * (s >> 1);
        uint shift = 4u * (s & 1u);
        [[unroll]] for (uint k = 0u; k < 8u; k++) {
            wq[k] = (w.v[qb + k] >> shift) & 0x0F0F0F0Fu;
        }
        sc0 = dm.x * float(scv);
        sc1 = sc0;
        mn = dm.y * float(mnv);
        return;
    }
    uint bsz = iq_bsz(kind);
    uint blk = row * ((cols >> 8) * bsz) + (j >> 3) * bsz;
    uint ib = j & 7u;
    float d = unpackHalf2x16(rh(w, blk)).x;
    if (kind == 4u) {
        uint q = blk + 2u + 8u * ib;
        uint idx = rw(w, q);
        uint ss = rw(w, q + 4u);
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint gi = 2u * ((idx >> (8u * l)) & 255u);
            uint sg = ks((ss >> (7u * l)) & 127u);
            wq[2u * l] = sign4_neg(grid.v[gi], sg);
            wq[2u * l + 1u] = sign4_neg(grid.v[gi + 1u], sg >> 4);
        }
        sc0 = d * (0.5 + float(ss >> 28)) * 0.25;
        sc1 = sc0;
    } else if (kind == 5u) {
        uint q01 = rw(w, blk + 2u + 8u * ib);
        uint q23 = rw(w, blk + 6u + 8u * ib);
        uint sc = rb(w, blk + 66u + ib);
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qv = ((l < 2u ? q01 : q23) >> (16u * (l & 1u))) & 0xFFFFu;
            uint gi = G2XS + 2u * (qv & 511u);
            uint sg = ks(qv >> 9);
            wq[2u * l] = sign4_neg(grid.v[gi], sg);
            wq[2u * l + 1u] = sign4_neg(grid.v[gi + 1u], sg >> 4);
        }
        sc0 = d * 0.25 * (0.5 + float(sc & 15u));
        sc1 = d * 0.25 * (0.5 + float(sc >> 4));
    } else if (kind == 6u) {
        uint qs4 = rw(w, blk + 2u + 4u * ib);
        uint sg4 = rw(w, blk + 34u + 4u * ib);
        uint h = rb(w, blk + 66u + ib);
        uint sc = rb(w, blk + 74u + ib);
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint gi = G2S + 2u * (((qs4 >> (8u * l)) & 255u) | ((h << (8u - 2u * l)) & 0x300u));
            uint sg = (sg4 >> (8u * l)) & 255u;
            wq[2u * l] = sign4_neg(grid.v[gi], sg);
            wq[2u * l + 1u] = sign4_neg(grid.v[gi + 1u], sg >> 4);
        }
        sc0 = d * 0.25 * (0.5 + float(sc & 15u));
        sc1 = d * 0.25 * (0.5 + float(sc >> 4));
    } else if (kind == 7u) {
        uint qa = rw(w, blk + 2u + 8u * ib);
        uint qb = rw(w, blk + 6u + 8u * ib);
        uint aux = rw(w, blk + 66u + 4u * ib);
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qq = l < 2u ? qa : qb;
            uint sh = 16u * (l & 1u);
            uint lo = grid.v[G3XXS + ((qq >> sh) & 255u)];
            uint hi = grid.v[G3XXS + ((qq >> (sh + 8u)) & 255u)];
            uint sg = ks((aux >> (7u * l)) & 127u);
            wq[2u * l] = sign4_neg(lo, sg);
            wq[2u * l + 1u] = sign4_neg(hi, sg >> 4);
        }
        sc0 = d * (0.5 + float(aux >> 28)) * 0.5;
        sc1 = sc0;
    } else {
        uint qa = rw(w, blk + 2u + 8u * ib);
        uint qb = rw(w, blk + 6u + 8u * ib);
        uint h = rb(w, blk + 66u + ib);
        uint sg4 = rw(w, blk + 74u + 4u * ib);
        uint sc = rb(w, blk + 106u + ib / 2u);
        [[unroll]] for (uint l = 0u; l < 4u; l++) {
            uint qq = l < 2u ? qa : qb;
            uint sh = 16u * (l & 1u);
            uint lo = grid.v[G3S + (((qq >> sh) & 255u) | ((h << (8u - 2u * l)) & 256u))];
            uint hi = grid.v[G3S + (((qq >> (sh + 8u)) & 255u) | ((h << (7u - 2u * l)) & 256u))];
            uint sg = (sg4 >> (8u * l)) & 255u;
            wq[2u * l] = sign4_neg(lo, sg);
            wq[2u * l + 1u] = sign4_neg(hi, sg >> 4);
        }
        sc0 = d * float(1u + 2u * ((ib & 1u) == 0u ? (sc & 15u) : (sc >> 4)));
        sc1 = sc0;
    }
}
