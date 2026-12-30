export interface RawRgbImage {
  w: number;
  h: number;
  rgb: string;
}

export interface NativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): NativeImageLike;
  toBitmap(): Buffer;
}

export interface NativeImageFactory {
  createFromDataURL(dataURL: string): NativeImageLike;
}

const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;
const DEFAULT_MAX_PIXELS = 768 * 768;
// Keep total decoded RGB across all images <= 9 MiB (~12 MiB base64) so frames stay well below MAX_FRAME (16 MiB).
const MAX_TOTAL_RGB_BYTES = 9 * 1024 * 1024;
const MIN_PIXELS = 64 * 64;

/**
 * Convert Electron/Skia premultiplied BGRA8888 bitmap (Linux/Windows) to packed RGB888,
 * compositing translucent pixels onto a white background.
 */
export function bgraToRgb(bgra: Buffer, width: number, height: number): Buffer {
  const n = width * height;
  if (n <= 0 || bgra.length < n * 4) return Buffer.alloc(0);
  const rgb = Buffer.allocUnsafe(n * 3);
  for (let i = 0, si = 0, di = 0; i < n; i++, si += 4, di += 3) {
    const b = bgra[si];
    const g = bgra[si + 1];
    const r = bgra[si + 2];
    const a = bgra[si + 3];
    if (a === 255) {
      rgb[di] = r;
      rgb[di + 1] = g;
      rgb[di + 2] = b;
    } else {
      const bg = 255 - a;
      rgb[di] = r + bg > 255 ? 255 : r + bg;
      rgb[di + 1] = g + bg > 255 ? 255 : g + bg;
      rgb[di + 2] = b + bg > 255 ? 255 : b + bg;
    }
  }
  return rgb;
}

export function fitImageSize(w: number, h: number, maxPixels: number): { width: number; height: number } {
  if (w <= 0 || h <= 0) return { width: 0, height: 0 };
  if (w * h <= maxPixels) return { width: w, height: h };
  const scale = Math.sqrt(maxPixels / (w * h));
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
  };
}

/**
 * Transform `data:image/...;base64,...` entries in a local `generate` IPC message into
 * `{ w, h, rgb: <base64 RGB888> }` objects consumed by `lmx-engine`.
 * Non-data-URL strings are stripped so local file paths can never be read via IPC.
 */
export function prepareLocalGenerateImages(
  msg: Record<string, unknown>,
  imgFactory: NativeImageFactory,
  envMaxPixels?: number,
): Record<string, unknown> {
  if (!Array.isArray(msg.messages)) return msg;
  let imgCount = 0;
  for (const m of msg.messages) {
    if (m && typeof m === 'object' && Array.isArray((m as { images?: unknown }).images)) {
      for (const im of (m as { images: unknown[] }).images) {
        if (typeof im === 'string' && DATA_IMAGE_RE.test(im)) imgCount += 1;
      }
    }
  }
  if (imgCount === 0) return msg;

  const envPx = typeof envMaxPixels === 'number' && Number.isFinite(envMaxPixels) && envMaxPixels >= MIN_PIXELS
    ? Math.floor(envMaxPixels)
    : DEFAULT_MAX_PIXELS;
  // Allow slight supersampling headroom for engine Catmull-Rom smart_resize when frame budget permits
  const desiredPx = Math.max(DEFAULT_MAX_PIXELS, Math.floor(envPx * 1.15));
  const budgetPx = Math.max(MIN_PIXELS, Math.floor(MAX_TOTAL_RGB_BYTES / (3 * imgCount)));
  const maxPixels = Math.min(desiredPx, budgetPx);

  const messages = msg.messages.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const m = raw as Record<string, unknown>;
    if (!Array.isArray(m.images) || m.images.length === 0) return raw;
    const converted: RawRgbImage[] = [];
    for (const item of m.images) {
      if (typeof item === 'string') {
        if (!DATA_IMAGE_RE.test(item)) continue;
        try {
          let img = imgFactory.createFromDataURL(item);
          if (img.isEmpty()) continue;
          let { width, height } = img.getSize();
          if (width <= 0 || height <= 0) continue;
          const fitted = fitImageSize(width, height, maxPixels);
          if (fitted.width < width || fitted.height < height) {
            img = img.resize({ width: fitted.width, height: fitted.height, quality: 'better' });
            ({ width, height } = img.getSize());
          }
          const bmp = img.toBitmap();
          const rgb = bgraToRgb(bmp, width, height);
          if (rgb.length === width * height * 3) {
            converted.push({ w: width, h: height, rgb: rgb.toString('base64') });
          }
        } catch {
          // Skip malformed data URL
        }
      } else if (item && typeof item === 'object') {
        const o = item as { w?: unknown; h?: unknown; rgb?: unknown };
        if (typeof o.w === 'number' && typeof o.h === 'number' && typeof o.rgb === 'string' && o.w > 0 && o.h > 0) {
          converted.push({ w: Math.floor(o.w), h: Math.floor(o.h), rgb: o.rgb });
        }
      }
    }
    const next: Record<string, unknown> = { ...m };
    if (converted.length > 0) next.images = converted;
    else delete next.images;
    return next;
  });

  return { ...msg, messages };
}
