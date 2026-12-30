use crate::gguf::Gguf;
use crate::gpu::{Gpu, Push, TempBuf};
use crate::os::MappedFile;
use crate::quant::{bf16_to_f32, f16_to_f32};
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Clone, Debug)]
pub struct VisionCfg {
    pub n_layers: usize,
    pub dim: usize,
    pub n_heads: usize,
    pub hd: usize,
    pub ff: usize,
    pub patch_size: usize,
    pub merge: usize,
    pub proj_dim: usize,
    pub eps: f32,
    pub mean: [f32; 3],
    pub std: [f32; 3],
    pub n_per_side: usize,
}

#[derive(Clone)]
pub struct EncodedImage {
    pub emb: Vec<f32>,
    pub nx: usize,
    pub ny: usize,
}

impl EncodedImage {
    pub fn n_tokens(&self) -> usize {
        self.nx * self.ny
    }

    pub fn n_pos(&self) -> usize {
        self.nx.max(self.ny)
    }
}

struct TensorSlice {
    off: usize,
    len: usize,
    ty: u32,
    dims: Vec<u64>,
}

pub struct VisionEncoder {
    #[allow(dead_code)]
    pub path: PathBuf,
    pub cfg: VisionCfg,
    map: MappedFile,
    tensors: HashMap<String, TensorSlice>,
}

pub fn find_mmproj(model_path: &Path) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("LMX_MMPROJ") {
        let pb = PathBuf::from(p.trim());
        if pb.is_file() {
            return Some(pb);
        }
    }
    let dir = if model_path.is_dir() { model_path } else { model_path.parent()? };
    let mut dirs = vec![dir.to_path_buf()];
    if let Some(p) = dir.parent() {
        dirs.push(p.to_path_buf());
    }
    let preferred = ["mmproj-F16.gguf", "mmproj-BF16.gguf", "mmproj-f16.gguf", "mmproj-bf16.gguf"];
    for d in &dirs {
        for name in preferred {
            let cand = d.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    for d in &dirs {
        if let Ok(rd) = std::fs::read_dir(d) {
            let mut found: Vec<PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.file_name()
                            .and_then(|s| s.to_str())
                            .map(|n| n.to_ascii_lowercase().starts_with("mmproj") && n.to_ascii_lowercase().ends_with(".gguf"))
                            .unwrap_or(false)
                })
                .collect();
            found.sort();
            if let Some(p) = found.into_iter().next() {
                return Some(p);
            }
        }
    }
    None
}

fn meta_f32_arr3(g: &Gguf, key: &str, default: [f32; 3]) -> [f32; 3] {
    let Some(arr) = g.get(key).and_then(|v| v.as_arr()) else {
        return default;
    };
    if arr.len() < 3 {
        return default;
    }
    [
        arr[0].as_f64().unwrap_or(default[0] as f64) as f32,
        arr[1].as_f64().unwrap_or(default[1] as f64) as f32,
        arr[2].as_f64().unwrap_or(default[2] as f64) as f32,
    ]
}

impl VisionEncoder {
    pub fn open(path: &Path) -> Result<Self, String> {
        let g = Gguf::open(path)?;
        let proj = g.str("clip.projector_type").unwrap_or("");
        if proj != "qwen3vl_merger" {
            return Err(format!("unsupported mmproj projector_type '{proj}' (expected qwen3vl_merger)"));
        }
        let n_layers = g.u64("clip.vision.block_count").ok_or("mmproj missing clip.vision.block_count")? as usize;
        let dim = g.u64("clip.vision.embedding_length").ok_or("mmproj missing clip.vision.embedding_length")? as usize;
        let n_heads = g.u64("clip.vision.attention.head_count").ok_or("mmproj missing clip.vision.attention.head_count")? as usize;
        let ff = g.u64("clip.vision.feed_forward_length").ok_or("mmproj missing clip.vision.feed_forward_length")? as usize;
        let patch_size = g.u64("clip.vision.patch_size").unwrap_or(16) as usize;
        let merge = g.u64("clip.vision.spatial_merge_size").unwrap_or(2) as usize;
        let proj_dim = g.u64("clip.vision.projection_dim").ok_or("mmproj missing clip.vision.projection_dim")? as usize;
        let eps = g.get("clip.vision.attention.layer_norm_epsilon").and_then(|v| v.as_f64()).unwrap_or(1e-6) as f32;
        let mean = meta_f32_arr3(&g, "clip.vision.image_mean", [0.5, 0.5, 0.5]);
        let std = meta_f32_arr3(&g, "clip.vision.image_std", [0.5, 0.5, 0.5]);
        if dim % n_heads != 0 {
            return Err(format!("mmproj dim {dim} not divisible by n_heads {n_heads}"));
        }
        let hd = dim / n_heads;
        if hd > 128 || hd % 4 != 0 {
            return Err(format!("mmproj unsupported head_dim {hd}"));
        }

        let map = MappedFile::open(path)?;
        let mut tensors = HashMap::with_capacity(g.tensors.len());
        for t in &g.tensors {
            let off = (g.data_offset + t.offset) as usize;
            let len = t.n_bytes as usize;
            if off.checked_add(len).map(|e| e > map.bytes().len()).unwrap_or(true) {
                return Err(format!("mmproj tensor {} out of bounds", t.name));
            }
            tensors.insert(t.name.clone(), TensorSlice { off, len, ty: t.ggml_type, dims: t.dims.clone() });
        }

        let pos_t = tensors.get("v.position_embd.weight").ok_or("mmproj missing v.position_embd.weight")?;
        let n_pos_grid = pos_t.dims.get(1).copied().unwrap_or(0) as usize;
        let n_per_side = (n_pos_grid as f64).sqrt().round() as usize;
        if n_per_side == 0 || n_per_side * n_per_side != n_pos_grid {
            return Err(format!("mmproj v.position_embd.weight grid {n_pos_grid} is not a square"));
        }

        for req in ["v.patch_embd.weight", "v.patch_embd.bias", "v.post_ln.weight", "v.post_ln.bias", "mm.0.weight", "mm.0.bias", "mm.2.weight", "mm.2.bias"] {
            if !tensors.contains_key(req) {
                return Err(format!("mmproj missing tensor {req}"));
            }
        }
        for l in 0..n_layers {
            for suf in ["ln1.weight", "ln1.bias", "attn_qkv.weight", "attn_qkv.bias", "attn_out.weight", "attn_out.bias", "ln2.weight", "ln2.bias", "ffn_up.weight", "ffn_up.bias", "ffn_down.weight", "ffn_down.bias"] {
                let k = format!("v.blk.{l}.{suf}");
                if !tensors.contains_key(&k) {
                    return Err(format!("mmproj missing tensor {k}"));
                }
            }
        }

        Ok(Self {
            path: path.to_path_buf(),
            cfg: VisionCfg { n_layers, dim, n_heads, hd, ff, patch_size, merge, proj_dim, eps, mean, std, n_per_side },
            map,
            tensors,
        })
    }

    fn tensor_bytes(&self, name: &str) -> Result<(&[u8], u32), String> {
        let t = self.tensors.get(name).ok_or_else(|| format!("mmproj missing {name}"))?;
        Ok((&self.map.bytes()[t.off..t.off + t.len], t.ty))
    }

    fn tensor_f32(&self, name: &str) -> Result<Vec<f32>, String> {
        let (bytes, ty) = self.tensor_bytes(name)?;
        match ty {
            0 => Ok(bytes.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()),
            1 => Ok(bytes.chunks_exact(2).map(|c| f16_to_f32(u16::from_le_bytes([c[0], c[1]]))).collect()),
            30 => Ok(bytes.chunks_exact(2).map(|c| bf16_to_f32(u16::from_le_bytes([c[0], c[1]]))).collect()),
            other => Err(format!("mmproj tensor {name} unsupported type {other}")),
        }
    }

    fn tensor_f16_or_bf16(&self, name: &str) -> Result<(Cow<'_, [u8]>, bool), String> {
        let (bytes, ty) = self.tensor_bytes(name)?;
        match ty {
            1 => Ok((Cow::Borrowed(bytes), false)),
            30 => Ok((Cow::Borrowed(bytes), true)),
            0 => {
                // Convert F32 weights to BF16 (exact top 16 bits with round-to-nearest-even) so F32 mmproj also works
                let mut out = Vec::with_capacity(bytes.len() / 2);
                for c in bytes.chunks_exact(4) {
                    let u = u32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                    let rb = u.wrapping_add(0x7FFF + ((u >> 16) & 1));
                    out.extend_from_slice(&((rb >> 16) as u16).to_le_bytes());
                }
                Ok((Cow::Owned(out), true))
            }
            other => Err(format!("mmproj weight {name} unsupported type {other}")),
        }
    }

    /// Encode an RGB8 image on GPU using ephemeral VRAM (~80–105 MB) streamed layer by layer,
    /// freeing all temporary GPU memory immediately on completion so 0 MoE expert slots are lost.
    pub fn encode_rgb_gpu(&self, g: &mut Gpu, rgb: &[u8], w: usize, h: usize) -> Result<EncodedImage, String> {
        if w == 0 || h == 0 || rgb.len() < w * h * 3 {
            return Err(format!("invalid RGB image dimensions {w}x{h} (len={})", rgb.len()));
        }
        let t_start = Instant::now();
        let c = &self.cfg;
        let factor = c.patch_size * c.merge;
        let max_px = std::env::var("LMX_VISION_MAX_PIXELS")
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|&v| v >= factor * factor)
            .unwrap_or(768 * 768);
        let min_px = (4 * factor * factor).min(max_px);
        let (planar, tw, th) = smart_resize_rgb(rgb, w, h, factor, min_px, max_px, c.mean, c.std);
        let t_resize_ms = t_start.elapsed().as_secs_f64() * 1000.0;

        let gw = tw / c.patch_size;
        let gh = th / c.patch_size;
        let pw = gw / c.merge;
        let ph = gh / c.merge;
        let n_pos = gw * gh;
        let n_img = pw * ph;

        // 1. CPU patch embedding (in 2x2 block order) + bilinear position_embd
        let t_patch0 = Instant::now();
        let (inp_f32, pos_i32) = self.build_patch_embeddings(&planar, tw, th, gw, gh, pw, ph)?;
        let t_patch_ms = t_patch0.elapsed().as_secs_f64() * 1000.0;

        // 2. Ensure main GPU stream is idle before allocating ephemeral VRAM
        let t_vit0 = Instant::now();
        g.submit_wait()?;

        let align = |v: u64| (v + 255) & !255;

        // Weight staging layout for 1 ViT layer (fits in ~31 MB) or merger mm.0 (~42.5 MB)
        let qkv_bytes = (3 * c.dim * c.dim * 2) as u64;
        let out_bytes = (c.dim * c.dim * 2) as u64;
        let up_bytes = (c.ff * c.dim * 2) as u64;
        let dn_bytes = (c.dim * c.ff * 2) as u64;
        let vec_d = (c.dim * 4) as u64;
        let vec_3d = (3 * c.dim * 4) as u64;
        let vec_ff = (c.ff * 4) as u64;
        let merge_dim = c.dim * c.merge * c.merge;
        let mm0_bytes = (merge_dim * merge_dim * 2) as u64;
        let mm2_bytes = (c.proj_dim * merge_dim * 2) as u64;

        let off_ln1_w = 0u64;
        let off_ln1_b = align(off_ln1_w + vec_d);
        let off_qkv_w = align(off_ln1_b + vec_d);
        let off_qkv_b = align(off_qkv_w + qkv_bytes);
        let off_out_w = align(off_qkv_b + vec_3d);
        let off_out_b = align(off_out_w + out_bytes);
        let off_ln2_w = align(off_out_b + vec_d);
        let off_ln2_b = align(off_ln2_w + vec_d);
        let off_up_w = align(off_ln2_b + vec_d);
        let off_up_b = align(off_up_w + up_bytes);
        let off_dn_w = align(off_up_b + vec_ff);
        let off_dn_b = align(off_dn_w + dn_bytes);
        let layer_w_total = align(off_dn_b + vec_d);

        let off_m_ln_w = 0u64;
        let off_m_ln_b = align(off_m_ln_w + vec_d);
        let off_m_w = align(off_m_ln_b + vec_d);
        let off_m_b = align(off_m_w + mm0_bytes.max(mm2_bytes));
        let merger_w_total = align(off_m_b + (merge_dim.max(c.proj_dim) * 4) as u64);

        let w_buf_size = layer_w_total.max(merger_w_total);

        // Activation scratch layout
        let x_bytes = (n_pos * c.dim * 4) as u64;
        let scratch_elems = (n_pos * c.ff.max(3 * c.dim)).max(n_img * merge_dim);
        let scratch_bytes = (scratch_elems * 4) as u64;
        let pos_bytes = (n_pos * 2 * 4) as u64;
        let off_x = 0u64;
        let off_cur = align(off_x + x_bytes.max((n_img * c.proj_dim * 4) as u64));
        let off_scr = align(off_cur + x_bytes.max((n_img * c.proj_dim * 4) as u64));
        let off_pos = align(off_scr + scratch_bytes);
        let act_buf_size = align(off_pos + pos_bytes);

        let out_bytes_f32 = (n_img * c.proj_dim * 4) as u64;

        let w_buf = g.alloc_temp(w_buf_size)?;
        let act_buf = match g.alloc_temp(act_buf_size) {
            Ok(b) => b,
            Err(e) => {
                g.free_temp(w_buf);
                return Err(e);
            }
        };
        let rb_buf = match g.alloc_temp_readback(out_bytes_f32) {
            Ok(b) => b,
            Err(e) => {
                g.free_temp(act_buf);
                g.free_temp(w_buf);
                return Err(e);
            }
        };

        let peak_mb = (w_buf_size + act_buf_size) as f64 / (1024.0 * 1024.0);
        let run_res = self.run_vit_on_temp(
            g, &w_buf, &act_buf, &rb_buf,
            &inp_f32, &pos_i32, n_pos, n_img, merge_dim,
            [off_ln1_w, off_ln1_b, off_qkv_w, off_qkv_b, off_out_w, off_out_b, off_ln2_w, off_ln2_b, off_up_w, off_up_b, off_dn_w, off_dn_b],
            [off_m_ln_w, off_m_ln_b, off_m_w, off_m_b],
            [off_x, off_cur, off_scr, off_pos],
            out_bytes_f32,
        );

        // Always free ephemeral VRAM immediately (even on error)
        let _ = g.submit_wait();
        g.free_temp(rb_buf);
        g.free_temp(act_buf);
        g.free_temp(w_buf);

        let emb = run_res?;
        let t_vit_ms = t_vit0.elapsed().as_secs_f64() * 1000.0;
        crate::ipc::log(
            "info",
            format!(
                "vision: encoded {w}x{h} -> {tw}x{th} ({pw}x{ph} = {n_img} tokens) in {:.0} ms (resize {:.0} · patch {:.0} · vit {:.0} · ephemeral {:.1} MB VRAM freed)",
                t_start.elapsed().as_secs_f64() * 1000.0,
                t_resize_ms,
                t_patch_ms,
                t_vit_ms,
                peak_mb
            ),
        );
        Ok(EncodedImage { emb, nx: pw, ny: ph })
    }

    #[allow(clippy::too_many_arguments)]
    fn run_vit_on_temp(
        &self,
        g: &mut Gpu,
        w_buf: &TempBuf,
        act_buf: &TempBuf,
        rb_buf: &TempBuf,
        inp_f32: &[f32],
        pos_i32: &[i32],
        n_pos: usize,
        n_img: usize,
        merge_dim: usize,
        lo: [u64; 12],
        mo: [u64; 4],
        ao: [u64; 4],
        out_bytes_f32: u64,
    ) -> Result<Vec<f32>, String> {
        let c = &self.cfg;
        let x_addr = act_buf.addr + ao[0];
        let cur_addr = act_buf.addr + ao[1];
        let scr_addr = act_buf.addr + ao[2];
        let pos_addr = act_buf.addr + ao[3];

        // Upload initial patch embeddings & 2D RoPE coordinates
        let inp_bytes = unsafe { std::slice::from_raw_parts(inp_f32.as_ptr() as *const u8, inp_f32.len() * 4) };
        let pos_bytes = unsafe { std::slice::from_raw_parts(pos_i32.as_ptr() as *const u8, pos_i32.len() * 4) };
        g.stage_all(&[
            (act_buf.buf, ao[0], vec![inp_bytes]),
            (act_buf.buf, ao[3], vec![pos_bytes]),
        ])?;
        g.flush_stage()?;

        let tile_tok = (n_pos.div_ceil(64)) as u32;
        let scale = 1.0f32 / (c.hd as f32).sqrt();

        // Stream 27 ViT layers one at a time through w_buf
        for l in 0..c.n_layers {
            let ln1_w = self.tensor_f32(&format!("v.blk.{l}.ln1.weight"))?;
            let ln1_b = self.tensor_f32(&format!("v.blk.{l}.ln1.bias"))?;
            let (qkv_w, qkv_bf16) = self.tensor_f16_or_bf16(&format!("v.blk.{l}.attn_qkv.weight"))?;
            let qkv_b = self.tensor_f32(&format!("v.blk.{l}.attn_qkv.bias"))?;
            let (out_w, out_bf16) = self.tensor_f16_or_bf16(&format!("v.blk.{l}.attn_out.weight"))?;
            let out_b = self.tensor_f32(&format!("v.blk.{l}.attn_out.bias"))?;
            let ln2_w = self.tensor_f32(&format!("v.blk.{l}.ln2.weight"))?;
            let ln2_b = self.tensor_f32(&format!("v.blk.{l}.ln2.bias"))?;
            let (up_w, up_bf16) = self.tensor_f16_or_bf16(&format!("v.blk.{l}.ffn_up.weight"))?;
            let up_b = self.tensor_f32(&format!("v.blk.{l}.ffn_up.bias"))?;
            let (dn_w, dn_bf16) = self.tensor_f16_or_bf16(&format!("v.blk.{l}.ffn_down.weight"))?;
            let dn_b = self.tensor_f32(&format!("v.blk.{l}.ffn_down.bias"))?;

            let as_u8 = |v: &[f32]| unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, v.len() * 4) };
            g.stage_all(&[
                (w_buf.buf, lo[0], vec![as_u8(&ln1_w)]),
                (w_buf.buf, lo[1], vec![as_u8(&ln1_b)]),
                (w_buf.buf, lo[2], vec![qkv_w.as_ref()]),
                (w_buf.buf, lo[3], vec![as_u8(&qkv_b)]),
                (w_buf.buf, lo[4], vec![out_w.as_ref()]),
                (w_buf.buf, lo[5], vec![as_u8(&out_b)]),
                (w_buf.buf, lo[6], vec![as_u8(&ln2_w)]),
                (w_buf.buf, lo[7], vec![as_u8(&ln2_b)]),
                (w_buf.buf, lo[8], vec![up_w.as_ref()]),
                (w_buf.buf, lo[9], vec![as_u8(&up_b)]),
                (w_buf.buf, lo[10], vec![dn_w.as_ref()]),
                (w_buf.buf, lo[11], vec![as_u8(&dn_b)]),
            ])?;
            g.barrier();

            // LN1: x -> cur
            let p = Push::new().addr(x_addr).addr(w_buf.addr + lo[0]).addr(w_buf.addr + lo[1]).addr(cur_addr).u32(c.dim as u32).f32(c.eps);
            g.dispatch("vit_ln", &p, n_pos as u32);
            g.barrier();

            // QKV: cur -> scr [n_pos, 3*dim]
            let fl = 1u32 | if qkv_bf16 { 8 } else { 0 };
            let p = Push::new().addr(w_buf.addr + lo[2]).addr(cur_addr).addr(w_buf.addr + lo[3]).addr(scr_addr).u32(c.dim as u32).u32((3 * c.dim) as u32).u32(n_pos as u32).u32(fl);
            g.dispatch2("vit_mm_f16", &p, (3 * c.dim).div_ceil(64) as u32, tile_tok);
            g.barrier();

            // 2D Vision RoPE in-place on Q and K in scr
            let p = Push::new().addr(scr_addr).addr(pos_addr).u32(c.dim as u32).u32(c.hd as u32).f32(10000.0);
            g.dispatch2("vit_rope2d", &p, n_pos as u32, c.n_heads as u32);
            g.barrier();

            // Bidirectional full multi-head attention (tiled BQ=16, BK=32): scr -> cur [n_pos, dim]
            let p = Push::new().addr(scr_addr).addr(cur_addr).u32(n_pos as u32).u32(c.dim as u32).u32(c.hd as u32).f32(scale);
            g.dispatch2("vit_attn", &p, n_pos.div_ceil(16) as u32, c.n_heads as u32);
            g.barrier();

            // Attn out + residual: cur @ out_w + out_b + x -> x
            let fl = 1u32 | 4u32 | if out_bf16 { 8 } else { 0 };
            let p = Push::new().addr(w_buf.addr + lo[4]).addr(cur_addr).addr(w_buf.addr + lo[5]).addr(x_addr).u32(c.dim as u32).u32(c.dim as u32).u32(n_pos as u32).u32(fl);
            g.dispatch2("vit_mm_f16", &p, c.dim.div_ceil(64) as u32, tile_tok);
            g.barrier();

            // LN2: x -> cur
            let p = Push::new().addr(x_addr).addr(w_buf.addr + lo[6]).addr(w_buf.addr + lo[7]).addr(cur_addr).u32(c.dim as u32).f32(c.eps);
            g.dispatch("vit_ln", &p, n_pos as u32);
            g.barrier();

            // FFN up + bias + GELU: cur -> scr [n_pos, ff]
            let fl = 1u32 | 2u32 | if up_bf16 { 8 } else { 0 };
            let p = Push::new().addr(w_buf.addr + lo[8]).addr(cur_addr).addr(w_buf.addr + lo[9]).addr(scr_addr).u32(c.dim as u32).u32(c.ff as u32).u32(n_pos as u32).u32(fl);
            g.dispatch2("vit_mm_f16", &p, c.ff.div_ceil(64) as u32, tile_tok);
            g.barrier();

            // FFN down + bias + residual: scr -> x
            let fl = 1u32 | 4u32 | if dn_bf16 { 8 } else { 0 };
            let p = Push::new().addr(w_buf.addr + lo[10]).addr(scr_addr).addr(w_buf.addr + lo[11]).addr(x_addr).u32(c.ff as u32).u32(c.dim as u32).u32(n_pos as u32).u32(fl);
            g.dispatch2("vit_mm_f16", &p, c.dim.div_ceil(64) as u32, tile_tok);
            g.submit_wait()?;
            g.stage_done();
        }

        // Post-LN + Merger stage 1 (mm.0 + GELU)
        let as_u8 = |v: &[f32]| unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, v.len() * 4) };
        let post_w = self.tensor_f32("v.post_ln.weight")?;
        let post_b = self.tensor_f32("v.post_ln.bias")?;
        let (mm0_w, mm0_bf16) = self.tensor_f16_or_bf16("mm.0.weight")?;
        let mm0_b = self.tensor_f32("mm.0.bias")?;
        g.stage_all(&[
            (w_buf.buf, mo[0], vec![as_u8(&post_w)]),
            (w_buf.buf, mo[1], vec![as_u8(&post_b)]),
            (w_buf.buf, mo[2], vec![mm0_w.as_ref()]),
            (w_buf.buf, mo[3], vec![as_u8(&mm0_b)]),
        ])?;
        g.barrier();

        let p = Push::new().addr(x_addr).addr(w_buf.addr + mo[0]).addr(w_buf.addr + mo[1]).addr(cur_addr).u32(c.dim as u32).f32(c.eps);
        g.dispatch("vit_ln", &p, n_pos as u32);
        g.barrier();

        let tile_img = (n_img.div_ceil(64)) as u32;
        let fl = 1u32 | 2u32 | if mm0_bf16 { 8 } else { 0 };
        let p = Push::new().addr(w_buf.addr + mo[2]).addr(cur_addr).addr(w_buf.addr + mo[3]).addr(scr_addr).u32(merge_dim as u32).u32(merge_dim as u32).u32(n_img as u32).u32(fl);
        g.dispatch2("vit_mm_f16", &p, merge_dim.div_ceil(64) as u32, tile_img);
        g.submit_wait()?;
        g.stage_done();

        // Merger stage 2 (mm.2 -> [n_img, proj_dim]) + readback
        let (mm2_w, mm2_bf16) = self.tensor_f16_or_bf16("mm.2.weight")?;
        let mm2_b = self.tensor_f32("mm.2.bias")?;
        g.stage_all(&[
            (w_buf.buf, mo[2], vec![mm2_w.as_ref()]),
            (w_buf.buf, mo[3], vec![as_u8(&mm2_b)]),
        ])?;
        g.barrier();

        let fl = 1u32 | if mm2_bf16 { 8 } else { 0 };
        let p = Push::new().addr(w_buf.addr + mo[2]).addr(scr_addr).addr(w_buf.addr + mo[3]).addr(cur_addr).u32(merge_dim as u32).u32(c.proj_dim as u32).u32(n_img as u32).u32(fl);
        g.dispatch2("vit_mm_f16", &p, c.proj_dim.div_ceil(64) as u32, tile_img);
        g.barrier();

        g.copy(act_buf.buf, ao[1], rb_buf.buf, 0, out_bytes_f32);
        g.submit_wait()?;
        g.stage_done();

        let emb = unsafe { std::slice::from_raw_parts(rb_buf.ptr as *const f32, n_img * c.proj_dim).to_vec() };
        Ok(emb)
    }

    fn build_patch_embeddings(&self, planar: &[f32], tw: usize, th: usize, gw: usize, gh: usize, pw: usize, ph: usize) -> Result<(Vec<f32>, Vec<i32>), String> {
        let c = &self.cfg;
        let ps = c.patch_size;
        let patch_k = 3 * ps * ps;
        let mut pw0 = self.tensor_f32("v.patch_embd.weight")?;
        if self.tensors.contains_key("v.patch_embd.weight.1") {
            let pw1 = self.tensor_f32("v.patch_embd.weight.1")?;
            for (a, b) in pw0.iter_mut().zip(pw1.iter()) {
                *a += *b;
            }
        }
        let pb = self.tensor_f32("v.patch_embd.bias")?;
        let pos_emb = self.tensor_f32("v.position_embd.weight")?;
        let n_pos = gw * gh;
        let plane = tw * th;

        // Build patch coordinates in 2x2 merge block order
        let mut coords: Vec<(usize, usize)> = Vec::with_capacity(n_pos);
        let mut pos_i32: Vec<i32> = Vec::with_capacity(n_pos * 2);
        for ty in 0..ph {
            for tx in 0..pw {
                for dy in 0..c.merge {
                    for dx in 0..c.merge {
                        let py = ty * c.merge + dy;
                        let px = tx * c.merge + dx;
                        coords.push((py, px));
                        pos_i32.push(py as i32);
                        pos_i32.push(px as i32);
                    }
                }
            }
        }

        let dim = c.dim;
        let n_side = c.n_per_side;
        let mut out = vec![0.0f32; n_pos * dim];
        let out_ptr = out.as_mut_ptr() as usize;

        crate::pool::get().run(n_pos, |idx| {
            let (py, px) = coords[idx];
            // Extract patch vector [3, ps, ps]
            let mut pv = vec![0.0f32; patch_k];
            for ch in 0..3 {
                let cbase = ch * plane;
                for ky in 0..ps {
                    let row = cbase + (py * ps + ky) * tw + px * ps;
                    let dst = (ch * ps + ky) * ps;
                    pv[dst..dst + ps].copy_from_slice(&planar[row..row + ps]);
                }
            }

            // Bilinear align_corners interpolation of v.position_embd.weight [n_side x n_side x dim]
            let fy = if gh > 1 { py as f32 * (n_side - 1) as f32 / (gh - 1) as f32 } else { 0.0 };
            let fx = if gw > 1 { px as f32 * (n_side - 1) as f32 / (gw - 1) as f32 } else { 0.0 };
            let y0 = (fy.floor() as usize).min(n_side - 1);
            let x0 = (fx.floor() as usize).min(n_side - 1);
            let y1 = (y0 + 1).min(n_side - 1);
            let x1 = (x0 + 1).min(n_side - 1);
            let wy = fy - y0 as f32;
            let wx = fx - x0 as f32;
            let w00 = (1.0 - wy) * (1.0 - wx);
            let w01 = (1.0 - wy) * wx;
            let w10 = wy * (1.0 - wx);
            let w11 = wy * wx;
            let p00 = (y0 * n_side + x0) * dim;
            let p01 = (y0 * n_side + x1) * dim;
            let p10 = (y1 * n_side + x0) * dim;
            let p11 = (y1 * n_side + x1) * dim;

            let dst = unsafe { std::slice::from_raw_parts_mut((out_ptr as *mut f32).add(idx * dim), dim) };
            for o in 0..dim {
                let wrow = &pw0[o * patch_k..(o + 1) * patch_k];
                let mut acc = pb[o];
                for k in 0..patch_k {
                    acc += wrow[k] * pv[k];
                }
                let pe = w00 * pos_emb[p00 + o] + w01 * pos_emb[p01 + o] + w10 * pos_emb[p10 + o] + w11 * pos_emb[p11 + o];
                dst[o] = acc + pe;
            }
        });

        Ok((out, pos_i32))
    }
}

pub fn smart_resize_dims(w: usize, h: usize, factor: usize, min_px: usize, max_px: usize) -> (usize, usize) {
    let f = factor as f64;
    let mut th = ((h as f64 / f).round().max(1.0) as usize) * factor;
    let mut tw = ((w as f64 / f).round().max(1.0) as usize) * factor;
    if th * tw > max_px {
        let beta = ((h as f64 * w as f64) / max_px as f64).sqrt();
        th = (((h as f64 / beta) / f).floor().max(1.0) as usize) * factor;
        tw = (((w as f64 / beta) / f).floor().max(1.0) as usize) * factor;
    } else if th * tw < min_px {
        let beta = (min_px as f64 / (h as f64 * w as f64)).sqrt();
        th = (((h as f64 * beta) / f).ceil().max(1.0) as usize) * factor;
        tw = (((w as f64 * beta) / f).ceil().max(1.0) as usize) * factor;
    }
    (tw.max(factor), th.max(factor))
}

fn cubic_weight(x: f32) -> f32 {
    let a = -0.5f32; // Catmull-Rom / Pillow bicubic
    let ax = x.abs();
    if ax <= 1.0 {
        ((a + 2.0) * ax - (a + 3.0)) * ax * ax + 1.0
    } else if ax < 2.0 {
        (((a * ax - 5.0 * a) * ax) + 8.0 * a) * ax - 4.0 * a
    } else {
        0.0
    }
}

pub fn smart_resize_rgb(rgb: &[u8], w: usize, h: usize, factor: usize, min_px: usize, max_px: usize, mean: [f32; 3], std: [f32; 3]) -> (Vec<f32>, usize, usize) {
    let (tw, th) = smart_resize_dims(w, h, factor, min_px, max_px);
    // Precompute horizontal filter taps for each target x
    let sx = w as f32 / tw as f32;
    let supp_x = if sx > 1.0 { 2.0 * sx } else { 2.0 };
    let inv_sx = if sx > 1.0 { 1.0 / sx } else { 1.0 };
    let mut x_taps: Vec<Vec<(usize, f32)>> = Vec::with_capacity(tw);
    for x in 0..tw {
        let cx = (x as f32 + 0.5) * sx - 0.5;
        let x0 = (cx - supp_x).floor() as isize;
        let x1 = (cx + supp_x).ceil() as isize;
        let mut ws = Vec::with_capacity((x1 - x0 + 1).max(1) as usize);
        let mut wsum = 0.0f32;
        for ix in x0..=x1 {
            let wt = cubic_weight((ix as f32 - cx) * inv_sx);
            if wt != 0.0 {
                ws.push((ix.clamp(0, (w - 1) as isize) as usize, wt));
                wsum += wt;
            }
        }
        let inv_w = if wsum != 0.0 { 1.0 / wsum } else { 1.0 };
        for (_, wt) in &mut ws {
            *wt *= inv_w;
        }
        x_taps.push(ws);
    }

    // Parallel row-major horizontal bicubic pass: [h, tw, 3]
    let mut tmp = vec![0.0f32; h * tw * 3];
    let tmp_ptr = tmp.as_mut_ptr() as usize;
    crate::pool::get().run(h, |y| {
        let src_row = &rgb[y * w * 3..(y + 1) * w * 3];
        let dst_row = unsafe { std::slice::from_raw_parts_mut((tmp_ptr as *mut f32).add(y * tw * 3), tw * 3) };
        for (x, ws) in x_taps.iter().enumerate() {
            let mut acc = [0.0f32; 3];
            for &(cix, wt) in ws {
                let b = cix * 3;
                acc[0] += src_row[b] as f32 * wt;
                acc[1] += src_row[b + 1] as f32 * wt;
                acc[2] += src_row[b + 2] as f32 * wt;
            }
            let ob = x * 3;
            dst_row[ob] = acc[0];
            dst_row[ob + 1] = acc[1];
            dst_row[ob + 2] = acc[2];
        }
    });

    // Parallel row-major vertical bicubic pass + normalize into planar [3, th, tw]
    let plane = tw * th;
    let mut out = vec![0.0f32; 3 * plane];
    let out_ptr = out.as_mut_ptr() as usize;
    let sy = h as f32 / th as f32;
    let supp_y = if sy > 1.0 { 2.0 * sy } else { 2.0 };
    let inv_sy = if sy > 1.0 { 1.0 / sy } else { 1.0 };
    crate::pool::get().run(th, |y| {
        let cy = (y as f32 + 0.5) * sy - 0.5;
        let y0 = (cy - supp_y).floor() as isize;
        let y1 = (cy + supp_y).ceil() as isize;
        let mut ws = Vec::with_capacity((y1 - y0 + 1).max(1) as usize);
        let mut wsum = 0.0f32;
        for iy in y0..=y1 {
            let wt = cubic_weight((iy as f32 - cy) * inv_sy);
            if wt != 0.0 {
                ws.push((iy.clamp(0, (h - 1) as isize) as usize, wt));
                wsum += wt;
            }
        }
        let inv_w = if wsum != 0.0 { 1.0 / wsum } else { 1.0 };
        for (_, wt) in &mut ws {
            *wt *= inv_w;
        }
        let r_row = unsafe { std::slice::from_raw_parts_mut((out_ptr as *mut f32).add(y * tw), tw) };
        let g_row = unsafe { std::slice::from_raw_parts_mut((out_ptr as *mut f32).add(plane + y * tw), tw) };
        let b_row = unsafe { std::slice::from_raw_parts_mut((out_ptr as *mut f32).add(2 * plane + y * tw), tw) };
        for x in 0..tw {
            let mut acc = [0.0f32; 3];
            for &(ciy, wt) in &ws {
                let base = (ciy * tw + x) * 3;
                acc[0] += tmp[base] * wt;
                acc[1] += tmp[base + 1] * wt;
                acc[2] += tmp[base + 2] * wt;
            }
            r_row[x] = (acc[0].clamp(0.0, 255.0) / 255.0 - mean[0]) / std[0];
            g_row[x] = (acc[1].clamp(0.0, 255.0) / 255.0 - mean[1]) / std[1];
            b_row[x] = (acc[2].clamp(0.0, 255.0) / 255.0 - mean[2]) / std[2];
        }
    });
    (out, tw, th)
}

pub fn decode_base64(s: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => continue,
            _ => return Err("invalid base64 character".into()),
        };
        buf = (buf << 6) | (v as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Ok(out)
}

/// Load an image file as RGB8 (supports native P6 PPM, or decodes PNG/JPEG/WebP via python3 Pillow/ffmpeg for CLI).
pub fn load_image_file_rgb(path: &Path) -> Result<(Vec<u8>, usize, usize), String> {
    let data = std::fs::read(path).map_err(|e| format!("read image {}: {e}", path.display()))?;
    if data.starts_with(b"P6") {
        return parse_ppm(&data);
    }
    // CLI fallback: decode PNG/JPEG/WebP via ffmpeg (outputs raw RGB24 to stdout) or python3 PIL
    if let Ok(out) = std::process::Command::new("python3")
        .args([
            "-c",
            "import sys; from PIL import Image; im = Image.open(sys.argv[1]).convert('RGB'); sys.stdout.buffer.write(f'P6\\n{im.width} {im.height}\\n255\\n'.encode() + im.tobytes())",
        ])
        .arg(path)
        .output()
    {
        if out.status.success() && out.stdout.starts_with(b"P6") {
            return parse_ppm(&out.stdout);
        }
    }
    Err(format!("cannot decode image {} (pass raw RGB via IPC or PPM/PIL for CLI)", path.display()))
}

fn parse_ppm(data: &[u8]) -> Result<(Vec<u8>, usize, usize), String> {
    let mut i = 2usize;
    let mut nums = [0usize; 3];
    for slot in &mut nums {
        while i < data.len() {
            if data[i] == b'#' {
                while i < data.len() && data[i] != b'\n' {
                    i += 1;
                }
            } else if data[i].is_ascii_whitespace() {
                i += 1;
            } else {
                break;
            }
        }
        let start = i;
        while i < data.len() && data[i].is_ascii_digit() {
            i += 1;
        }
        let s = std::str::from_utf8(&data[start..i]).map_err(|_| "bad PPM header")?;
        *slot = s.parse::<usize>().map_err(|_| "bad PPM integer")?;
    }
    if i >= data.len() || !data[i].is_ascii_whitespace() {
        return Err("bad PPM header terminator".into());
    }
    i += 1;
    let (w, h, maxv) = (nums[0], nums[1], nums[2]);
    if maxv != 255 || w == 0 || h == 0 || data.len() - i < w * h * 3 {
        return Err("invalid PPM pixel payload".into());
    }
    Ok((data[i..i + w * h * 3].to_vec(), w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smart_resize_preserves_multiples_of_32() {
        let (w, h) = smart_resize_dims(1920, 1080, 32, 4 * 32 * 32, 768 * 768);
        assert_eq!(w % 32, 0);
        assert_eq!(h % 32, 0);
        assert!(w * h <= 768 * 768);
        assert!(w > h);
        let (w2, h2) = smart_resize_dims(64, 64, 32, 4 * 32 * 32, 768 * 768);
        assert_eq!(w2 % 32, 0);
        assert_eq!(h2 % 32, 0);
    }

    #[test]
    fn base64_and_ppm_roundtrip() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        let ppm = b"P6\n2 1\n255\n\x01\x02\x03\x04\x05\x06";
        let (rgb, w, h) = parse_ppm(ppm).unwrap();
        assert_eq!((w, h), (2, 1));
        assert_eq!(rgb, vec![1, 2, 3, 4, 5, 6]);
    }
}
