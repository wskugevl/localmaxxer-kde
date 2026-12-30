layout(buffer_reference, std430, buffer_reference_align = 4) buffer KVP { uint v[]; };

KVP kv_page(U32 tab, uint pos, uint pt) {
    uint pg = pos / pt;
    return KVP(uvec2(tab.v[2u * pg], tab.v[2u * pg + 1u]));
}

uint kv_row(uint pos, uint pt, uint n_kv, uint kvh, uint hw) {
    return ((pos % pt) * n_kv + kvh) * hw;
}

// kvq: 0 = FP16, 1 = Q8_0 (block 32 + FP16 scale), 2 = NVFP4 (FP4 E2M1, block 16 + UE5M3 scale)
uint kv_words(uint hd, uint kvq) {
    if (kvq == 2u) return hd / 8u + hd / 64u;
    if (kvq == 1u) return hd / 4u + hd / 64u;
    return hd / 2u;
}

float kv_scale(KVP r, uint kb, uint hd, uint blk) {
    uint sw = r.v[kb + hd / 4u + (blk >> 1)];
    return unpackHalf2x16(sw >> (16u * (blk & 1u))).x;
}

// Non-negative 8-bit UE5M3 scale (top 8 bits of positive IEEE FP16, clamped <= 0xF7 to exclude Inf/NaN)
uint kv_ue5m3_enc(float s) {
    if (s <= 0.0) return 0u;
    uint h = packHalf2x16(vec2(s, 0.0)) & 0xFFFFu;
    uint c = (h + 0x40u) >> 7u;
    return clamp(c, 1u, 0xF7u);
}

float kv_ue5m3_deq(uint c) {
    return unpackHalf2x16((c & 0xFFu) << 7u).x;
}

// Exact FP4 E2M1 dequantization (branchless ALU, zero scratch/LDS)
float kv_fp4_deq(uint q) {
    uint mag = q & 7u;
    uint e = mag >> 1u;
    uint m = mag & 1u;
    uint bits = (mag == 0u) ? 0u : (mag == 1u ? (126u << 23u) : (((126u + e) << 23u) | (m << 22u)));
    return uintBitsToFloat(bits | ((q & 8u) << 28u));
}

uint kv_fp4_enc(float x) {
    uint s = (x < 0.0) ? 8u : 0u;
    float a = abs(x);
    uint m = (a < 1.75)
        ? ((a < 0.75) ? ((a < 0.25) ? 0u : 1u) : ((a < 1.25) ? 2u : 3u))
        : ((a < 3.50) ? ((a < 2.50) ? 4u : 5u) : ((a < 5.00) ? 6u : 7u));
    return s | m;
}

vec4 kv_fp4_4(uint w, uint shift) {
    return vec4(
        kv_fp4_deq(w >> shift),
        kv_fp4_deq(w >> (shift + 4u)),
        kv_fp4_deq(w >> (shift + 8u)),
        kv_fp4_deq(w >> (shift + 12u))
    );
}

float kv_scale_fp4(KVP r, uint kb, uint hd, uint blk) {
    uint sw = r.v[kb + hd / 8u + (blk >> 2u)];
    return kv_ue5m3_deq(sw >> (8u * (blk & 3u)));
}

float kv_val(KVP r, uint kb, uint d, uint hd, uint kvq) {
    if (kvq == 0u) return unpackHalf2x16(r.v[kb + (d >> 1)] >> (16u * (d & 1u))).x;
    if (kvq == 2u) {
        uint w = r.v[kb + (d >> 3u)];
        return kv_fp4_deq(w >> (4u * (d & 7u))) * kv_scale_fp4(r, kb, hd, d >> 4u);
    }
    uint w = r.v[kb + (d >> 2)];
    return float(int(w << (24u - 8u * (d & 3u))) >> 24) * kv_scale(r, kb, hd, d >> 5);
}

vec4 kv_q4(uint w) {
    return vec4(float(int(w << 24) >> 24), float(int(w << 16) >> 24), float(int(w << 8) >> 24), float(int(w) >> 24));
}
