import * as fs from 'node:fs';
import * as path from 'node:path';

export interface GoogleModelQuota {
  id: string;
  name: string;
  rpm: number;
  tpm: number;
  rpd: number;
  freeTier: boolean;
  known: boolean;
  note?: string;
}

export interface GoogleQuotaUsage {
  id: string;
  bucket: string;
  name: string;
  rpmUsed: number;
  rpmLimit: number;
  tpmUsed: number;
  tpmLimit: number;
  rpdUsed: number;
  rpdLimit: number;
  freeTier: boolean;
  known: boolean;
  resetDatePt: string;
  note?: string;
}

export type RateCheckResult =
  | { action: 'allow' }
  | { action: 'wait'; waitMs: number; reason: 'rpm' | 'tpm'; usage: GoogleQuotaUsage }
  | { action: 'block'; reason: 'not_free_tier' | 'rpd_exhausted' | 'tpm_too_large'; message: string; usage: GoogleQuotaUsage; alternatives: string[] };

const MINUTE_MS = 60_000;

/**
 * Default Google AI Studio Free Tier rate limits (RPM / TPM / RPD).
 * Quotas can vary by account and may change over time.
 */
export const GOOGLE_FREE_TIER_MODELS: GoogleModelQuota[] = [
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', rpm: 15, tpm: 250_000, rpd: 500, freeTier: true, known: true, note: 'Recommended default' },
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite', rpm: 15, tpm: 250_000, rpd: 500, freeTier: true, known: true },
  { id: 'gemma-4-31b-it', name: 'Gemma 4 31B', rpm: 30, tpm: 16_000, rpd: 14_400, freeTier: true, known: true, note: '16K TPM limit' },
  { id: 'gemma-4-26b-a4b-it', name: 'Gemma 4 26B', rpm: 30, tpm: 16_000, rpd: 14_400, freeTier: true, known: true, note: '16K TPM limit' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: true },
  { id: 'gemini-helium', name: 'Gemini Helium', rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: true },
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: true },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash', rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: true },
  { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash', rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: true },
  { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', rpm: 10, tpm: 250_000, rpd: 20, freeTier: true, known: true },
  { id: 'gemini-robotics-er-2-preview', name: 'Gemini Robotics ER 2', rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: true },
];

const BY_ID = new Map(GOOGLE_FREE_TIER_MODELS.map((m) => [m.id, m]));

const ZERO_QUOTA_PATTERNS: { re: RegExp; name: string }[] = [
  { re: /^gemini-4-neon/, name: 'Gemini 4 Neon' },
  { re: /^gemini-4-carbon/, name: 'Gemini 4 Carbon' },
  { re: /^gemini-3\.1-pro/, name: 'Gemini 3.1 Pro' },
  { re: /^gemini-2\.5-pro/, name: 'Gemini 2.5 Pro' },
  { re: /^gemini-2(\.0)?-flash-lite/, name: 'Gemini 2 Flash Lite' },
  { re: /^gemini-2(\.0)?-flash/, name: 'Gemini 2 Flash' },
  { re: /^computer-use/, name: 'Computer Use Preview' },
  { re: /^deep-research/, name: 'Deep Research Pro Preview' },
  { re: /image/, name: 'Image model' },
  { re: /^gemini-omni/, name: 'Gemini Omni 1.2 Flash' },
  { re: /^lyria/, name: 'Lyria' },
  { re: /^veo/, name: 'Veo' },
  { re: /^imagen/, name: 'Imagen' },
  { re: /^genie/, name: 'Genie 4' },
  { re: /^nano-banana/, name: 'Nano Banana' },
];

function canonicalId(modelId: string): string {
  return modelId.trim().toLowerCase().replace(/^models\//, '');
}

export function lookupGoogleQuota(modelId: string): GoogleModelQuota {
  const id = canonicalId(modelId);
  const exact = BY_ID.get(id);
  if (exact) return exact;

  for (const pat of ZERO_QUOTA_PATTERNS) {
    if (pat.re.test(id)) {
      return { id, name: pat.name, rpm: 0, tpm: 0, rpd: 0, freeTier: false, known: true, note: 'Not available on Free Tier (0/0)' };
    }
  }

  // Ordered specific rules before broad patterns
  if (id.startsWith('gemini-3.5-flash-lite')) return BY_ID.get('gemini-3.5-flash-lite')!;
  if (id.startsWith('gemini-3.1-flash-lite') && !id.includes('image') && !id.includes('tts')) return BY_ID.get('gemini-3.1-flash-lite')!;
  if (id.startsWith('gemma-4-31b')) return BY_ID.get('gemma-4-31b-it')!;
  if (id.startsWith('gemma-4-26b')) return BY_ID.get('gemma-4-26b-a4b-it')!;
  if (id.startsWith('gemini-4-hydrogen')) return BY_ID.get('gemini-4-hydrogen')!;
  if (id.startsWith('gemini-helium') || id.startsWith('gemini-4-helium')) return BY_ID.get('gemini-helium')!;
  if (id.startsWith('gemini-3.8-flash') && !id.includes('tts') && !id.includes('live') && !id.includes('transcribe')) return BY_ID.get('gemini-3.8-flash')!;
  if (id.startsWith('gemini-3.6-flash')) return BY_ID.get('gemini-3.6-flash')!;
  if (id.startsWith('gemini-3-flash') && !id.includes('live')) return BY_ID.get('gemini-3-flash-preview')!;
  if (id.startsWith('gemini-2.5-flash-lite')) return BY_ID.get('gemini-2.5-flash-lite')!;
  if (id.startsWith('gemini-robotics-er-2')) return BY_ID.get('gemini-robotics-er-2-preview')!;

  return { id, name: modelId.trim(), rpm: 5, tpm: 250_000, rpd: 20, freeTier: true, known: false, note: 'Conservative fallback (5/250K/20)' };
}

export function sortGoogleModels(models: string[]): string[] {
  const rank = new Map(GOOGLE_FREE_TIER_MODELS.map((m, idx) => [m.id, idx]));
  return Array.from(new Set(models.map((m) => m.trim().replace(/^models\//, '')).filter(Boolean))).sort((a, b) => {
    const qa = lookupGoogleQuota(a);
    const qb = lookupGoogleQuota(b);
    if (qa.freeTier !== qb.freeTier) return qa.freeTier ? -1 : 1;
    const ra = rank.get(qa.id) ?? (qa.known ? 50 : 100);
    const rb = rank.get(qb.id) ?? (qb.known ? 50 : 100);
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

export function pacificDateKey(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
}

export function msUntilPacificMidnight(now = Date.now()): number {
  const today = pacificDateKey(now);
  let lo = now;
  let hi = now + 26 * 3_600_000;
  // Binary search for the next minute where PT date changes
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (pacificDateKey(mid) === today) lo = mid;
    else hi = mid;
  }
  return Math.max(60_000, hi - now);
}

function formatDurationShort(ms: number): string {
  const totalMin = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function estimateInputTokens(messages: unknown[]): number {
  let tokens = 120; // system / tool schema framing overhead
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as { content?: unknown; tool_calls?: unknown };
    if (typeof msg.content === 'string') {
      tokens += Math.ceil(msg.content.length / 4);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as { type?: string; text?: string };
        if (p.type === 'text' && typeof p.text === 'string') {
          tokens += Math.ceil(p.text.length / 4);
        } else if (p.type === 'image_url') {
          tokens += 258;
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      tokens += Math.ceil(JSON.stringify(msg.tool_calls).length / 4);
    }
  }
  return tokens;
}

interface TpmEntry {
  ts: number;
  tokens: number;
}

export class GoogleRateLimiter {
  private rpmHits = new Map<string, number[]>();
  private tpmHits = new Map<string, TpmEntry[]>();
  private rpdDate = '';
  private rpdCounts = new Map<string, number>();
  private loaded = false;
  private now: () => number;

  constructor(private storageFile?: () => string | null, nowFn?: () => number) {
    this.now = nowFn ?? (() => Date.now());
  }

  private ensureLoaded(): void {
    const today = pacificDateKey(this.now());
    if (!this.loaded) {
      this.loaded = true;
      const file = this.storageFile?.();
      if (file) {
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { date?: string; counts?: Record<string, number> };
          if (parsed && parsed.date === today && parsed.counts && typeof parsed.counts === 'object') {
            this.rpdDate = today;
            for (const [k, v] of Object.entries(parsed.counts)) {
              if (typeof v === 'number' && Number.isFinite(v) && v >= 0) this.rpdCounts.set(k, Math.floor(v));
            }
            return;
          }
        } catch {
        }
      }
      this.rpdDate = today;
      this.rpdCounts.clear();
      return;
    }
    if (this.rpdDate !== today) {
      this.rpdDate = today;
      this.rpdCounts.clear();
      this.save();
    }
  }

  private save(): void {
    const file = this.storageFile?.();
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const counts: Record<string, number> = {};
      for (const [k, v] of this.rpdCounts.entries()) {
        if (v > 0) counts[k] = v;
      }
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ date: this.rpdDate, counts }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
    }
  }

  private prune(bucket: string, now: number): { rpm: number[]; tpm: TpmEntry[] } {
    const cutoff = now - MINUTE_MS;
    const rpm = (this.rpmHits.get(bucket) ?? []).filter((ts) => ts > cutoff);
    const tpm = (this.tpmHits.get(bucket) ?? []).filter((e) => e.ts > cutoff);
    this.rpmHits.set(bucket, rpm);
    this.tpmHits.set(bucket, tpm);
    return { rpm, tpm };
  }

  usage(modelId: string): GoogleQuotaUsage {
    this.ensureLoaded();
    const now = this.now();
    const q = lookupGoogleQuota(modelId);
    const { rpm, tpm } = this.prune(q.id, now);
    const tpmUsed = tpm.reduce((sum, e) => sum + e.tokens, 0);
    return {
      id: modelId.trim().replace(/^models\//, ''),
      bucket: q.id,
      name: q.name,
      rpmUsed: rpm.length,
      rpmLimit: q.rpm,
      tpmUsed,
      tpmLimit: q.tpm,
      rpdUsed: this.rpdCounts.get(q.id) ?? 0,
      rpdLimit: q.rpd,
      freeTier: q.freeTier,
      known: q.known,
      resetDatePt: this.rpdDate,
      note: q.note,
    };
  }

  snapshot(modelIds: string[]): GoogleQuotaUsage[] {
    const seen = new Set<string>();
    const out: GoogleQuotaUsage[] = [];
    for (const raw of modelIds) {
      const id = raw.trim().replace(/^models\//, '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(this.usage(id));
    }
    return out;
  }

  private suggestAlternatives(excludeBucket: string, estInputTokens: number): string[] {
    const out: string[] = [];
    for (const m of GOOGLE_FREE_TIER_MODELS) {
      if (m.id === excludeBucket) continue;
      if (estInputTokens > m.tpm) continue;
      const used = this.rpdCounts.get(m.id) ?? 0;
      const left = m.rpd - used;
      if (left <= 0) continue;
      out.push(`${m.id} (${left}/${m.rpd} left)`);
      if (out.length >= 3) break;
    }
    return out;
  }

  checkBeforeRequest(modelId: string, estInputTokens: number): RateCheckResult {
    const u = this.usage(modelId);
    if (!u.freeTier || u.rpmLimit <= 0 || u.rpdLimit <= 0) {
      const alts = this.suggestAlternatives(u.bucket, estInputTokens);
      const hint = alts.length ? ` Try: ${alts.join(', ')}.` : '';
      return {
        action: 'block',
        reason: 'not_free_tier',
        message: `${u.name} (${u.id}) has a 0/0 Free Tier limit on your Gemini API project.${hint}`,
        usage: u,
        alternatives: alts,
      };
    }

    if (u.rpdUsed >= u.rpdLimit) {
      const alts = this.suggestAlternatives(u.bucket, estInputTokens);
      const resetIn = formatDurationShort(msUntilPacificMidnight(this.now()));
      const hint = alts.length ? ` Switch to: ${alts.join(', ')}.` : '';
      return {
        action: 'block',
        reason: 'rpd_exhausted',
        message: `Daily Free Tier quota reached for ${u.name} (${u.rpdUsed}/${u.rpdLimit} RPD; resets in ~${resetIn} at midnight PT).${hint}`,
        usage: u,
        alternatives: alts,
      };
    }

    if (estInputTokens > u.tpmLimit) {
      const alts = this.suggestAlternatives(u.bucket, estInputTokens);
      const hint = alts.length ? ` Try a larger-TPM model: ${alts.join(', ')}.` : '';
      return {
        action: 'block',
        reason: 'tpm_too_large',
        message: `Estimated prompt (~${estInputTokens.toLocaleString()} tokens) exceeds ${u.name}'s ${u.tpmLimit.toLocaleString()} TPM limit.${hint}`,
        usage: u,
        alternatives: alts,
      };
    }

    const now = this.now();
    const { rpm, tpm } = this.prune(u.bucket, now);

    if (rpm.length >= u.rpmLimit) {
      const oldest = rpm[0];
      const waitMs = Math.max(500, oldest + MINUTE_MS - now + 250);
      return { action: 'wait', waitMs, reason: 'rpm', usage: u };
    }

    const tpmUsed = tpm.reduce((sum, e) => sum + e.tokens, 0);
    if (tpmUsed + estInputTokens > u.tpmLimit && tpm.length > 0) {
      // Wait until enough entries expire to fit estInputTokens
      let freed = 0;
      let waitUntil = now + MINUTE_MS;
      for (const e of tpm) {
        freed += e.tokens;
        waitUntil = e.ts + MINUTE_MS;
        if (tpmUsed - freed + estInputTokens <= u.tpmLimit) break;
      }
      const waitMs = Math.max(500, waitUntil - now + 250);
      return { action: 'wait', waitMs, reason: 'tpm', usage: u };
    }

    return { action: 'allow' };
  }

  recordStart(modelId: string, estInputTokens: number, countRpd = true): { bucket: string; entry: TpmEntry } {
    this.ensureLoaded();
    const now = this.now();
    const q = lookupGoogleQuota(modelId);
    const { rpm, tpm } = this.prune(q.id, now);
    rpm.push(now);
    const entry: TpmEntry = { ts: now, tokens: Math.max(1, estInputTokens) };
    tpm.push(entry);
    if (countRpd) {
      this.rpdCounts.set(q.id, (this.rpdCounts.get(q.id) ?? 0) + 1);
      this.save();
    }
    return { bucket: q.id, entry };
  }

  reconcileTokens(entry: TpmEntry, actualPromptTokens: number): void {
    if (actualPromptTokens > 0) entry.tokens = actualPromptTokens;
  }

  markDailyExhausted(modelId: string): void {
    this.ensureLoaded();
    const q = lookupGoogleQuota(modelId);
    if (q.rpd > 0) {
      this.rpdCounts.set(q.id, Math.max(this.rpdCounts.get(q.id) ?? 0, q.rpd));
      this.save();
    }
  }

  markMinuteSaturated(modelId: string): void {
    this.ensureLoaded();
    const now = this.now();
    const q = lookupGoogleQuota(modelId);
    if (q.rpm <= 0) return;
    const { rpm } = this.prune(q.id, now);
    while (rpm.length < q.rpm) rpm.push(now);
  }

  reset(modelId?: string): void {
    this.ensureLoaded();
    if (modelId) {
      const q = lookupGoogleQuota(modelId);
      this.rpmHits.delete(q.id);
      this.tpmHits.delete(q.id);
      this.rpdCounts.delete(q.id);
    } else {
      this.rpmHits.clear();
      this.tpmHits.clear();
      this.rpdCounts.clear();
    }
    this.save();
  }
}
