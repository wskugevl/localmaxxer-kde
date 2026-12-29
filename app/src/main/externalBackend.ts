import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GOOGLE_FREE_TIER_MODELS,
  GoogleQuotaUsage,
  GoogleRateLimiter,
  estimateInputTokens,
  lookupGoogleQuota,
  sortGoogleModels,
} from './googleRateLimits';

export type ExternalProvider = 'self-hosted' | 'google' | 'custom';

export interface ExternalPreset {
  label: string;
  baseUrl: string;
  model: string;
  context: number;
}

export const EXTERNAL_PRESETS: Record<ExternalProvider, ExternalPreset> = {
  'self-hosted': { label: 'Self-hosted', baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen4', context: 65536 },
  google: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.5-flash-lite', context: 1048576 },
  custom: { label: 'External API', baseUrl: '', model: '', context: 65536 },
};

export interface ExternalBackendCfg {
  enabled: boolean;
  provider?: ExternalProvider;
  baseUrl: string;
  model: string;
  availableModels?: string[];
  apiKey?: string;
  vision: boolean;
  pcScreenshot: boolean;
  context: number;
  enforceGoogleLimits?: boolean;
}

export interface ExternalBackendPublicCfg extends Omit<ExternalBackendCfg, 'apiKey'> {
  provider: ExternalProvider;
  providerLabel: string;
  models: string[];
  hasApiKey: boolean;
  apiKeyMask: string;
  hasEnvKey: boolean;
  envKeyName: string | null;
  enforceGoogleLimits: boolean;
  quotas: GoogleQuotaUsage[];
}

export const DEFAULT_EXTERNAL_CFG: ExternalBackendCfg = {
  enabled: false,
  provider: 'self-hosted',
  baseUrl: EXTERNAL_PRESETS['self-hosted'].baseUrl,
  model: EXTERNAL_PRESETS['self-hosted'].model,
  vision: true,
  pcScreenshot: true,
  context: EXTERNAL_PRESETS['self-hosted'].context,
  enforceGoogleLimits: true,
};

function hostnameOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin.toLowerCase();
  } catch {
    return '';
  }
}

function pruneOldScreenshots(messages: OaiMessage[], keepLast = 2): void {
  const refs: { parts: OaiContentPart[]; idx: number }[] = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (let i = 0; i < m.content.length; i++) {
      if (m.content[i].type === 'image_url') refs.push({ parts: m.content, idx: i });
    }
  }
  const drop = refs.length - keepLast;
  for (let i = 0; i < drop; i++) {
    refs[i].parts[refs[i].idx] = { type: 'text', text: '[Earlier screenshot omitted]' };
  }
}

function isLocalHost(host: string): boolean {
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0' || host.endsWith('.local')) return true;
  if (host.startsWith('10.') || host.startsWith('192.168.')) return true;
  const m = /^172\.(\d{1,3})\./.exec(host);
  if (m) {
    const oct = Number(m[1]);
    return oct >= 16 && oct <= 31;
  }
  return false;
}

export function inferProvider(baseUrl: string): ExternalProvider {
  const host = hostnameOf(baseUrl);
  if (host === 'generativelanguage.googleapis.com') return 'google';
  if (isLocalHost(host)) return 'self-hosted';
  return 'custom';
}

export function providerLabel(provider: ExternalProvider, baseUrl?: string): string {
  const p = provider ?? (baseUrl ? inferProvider(baseUrl) : 'custom');
  if (p === 'google') return EXTERNAL_PRESETS.google.label;
  if (p === 'self-hosted') return EXTERNAL_PRESETS['self-hosted'].label;
  return EXTERNAL_PRESETS.custom.label;
}

function resolveEnvKeyName(provider: ExternalProvider, baseUrl: string): string | null {
  if (provider === 'google' || hostnameOf(baseUrl) === 'generativelanguage.googleapis.com') return 'GEMINI_API_KEY';
  return null;
}

function maskApiKey(key: string): string {
  const k = key.trim();
  if (!k) return '';
  if (k.length >= 8) return `${k.slice(0, 4)}••••${k.slice(-4)}`;
  return '••••';
}

function normalizeModelId(id: string): string {
  return id.trim().replace(/^models\//, '');
}

const GOOGLE_NON_CHAT_RE = /(?:embedding|aqa|imagen|veo|tts|whisper|audio-only)/i;

export interface ExternalProbeResult {
  ok: boolean;
  models: string[];
  quotas?: GoogleQuotaUsage[];
  error?: string;
}

export interface ExternalDeps {
  emit: (msg: Record<string, unknown>) => void;
  ensureEngineUnloaded: () => Promise<void>;
  engineRequest: (msg: Record<string, unknown>, types: string[], ms: number) => Promise<Record<string, unknown>>;
  runBrowserTool: (m: {
    id: string;
    call: string;
    name: string;
    args?: Record<string, string>;
    workspace?: string;
  }) => Promise<{ ok: boolean; text: string; title?: string; model?: string; path?: string; added?: number; removed?: number }>;
  defaultWorkspace: () => string;
  quotaFile?: () => string;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface PendingWait {
  resolve: (val: Record<string, unknown>) => void;
}

interface RawToolCall {
  id: string;
  name: string;
  argsJson: string;
  extraContent?: Record<string, unknown>;
}

type OaiContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface OaiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OaiContentPart[] | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: Record<string, unknown> }[];
  tool_call_id?: string;
}

const PC_SYSTEM = `You are PC Maxxer running on Linux / KDE Plasma 6 Wayland. You control the user's computer using the computer tool.
Each turn may include the active window's controls list AND a live screenshot. Prefer clicking controls by id when available, or use exact x,y coordinates from the screenshot/screen size when needed.
For apps, files, folders or URLs, use action="open". For dangerous/irreversible actions (delete, send, buy, sudo, install), call ask first and then repeat with confirmed=true.
When the task is complete, stop calling tools and answer concisely in plain language.`;

const TOOLS_SYSTEM = `You are LocalMaxxer, a concise helpful assistant running on Linux / KDE Plasma 6 Wayland. Answer directly when no tool is needed. Read files before editing.`;

const PC_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'computer',
      description:
        'Control this PC (KDE Plasma 6 Wayland via uinput). action: open(app), close(window), focus(window), click/double_click/right_click(id or x,y), type(text, optional id, enter=true), key(keys like ctrl+s), scroll(amount, optional id or x,y), drag(id/x,y to to_id/to_x,to_y), move(id or x,y), wait(ms), screenshot, look(optional text). Set confirmed=true only after ask.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          id: { type: 'string' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          to_id: { type: 'string' },
          to_x: { type: 'integer' },
          to_y: { type: 'integer' },
          text: { type: 'string' },
          enter: { type: 'boolean' },
          keys: { type: 'string' },
          app: { type: 'string' },
          window: { type: 'string' },
          amount: { type: 'integer' },
          ms: { type: 'integer' },
          confirmed: { type: 'boolean' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask',
      description: 'Ask the user a question and wait for their answer.',
      parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    },
  },
];

const GENERAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a file or list a folder.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Create or overwrite a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Replace exact text in a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' }, all: { type: 'boolean' } }, required: ['path', 'old', 'new'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find',
      description: 'Find files by glob name and/or text inside files.',
      parameters: { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' }, path: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'shell',
      description: 'Run a shell command.',
      parameters: { type: 'object', properties: { command: { type: 'string' }, dir: { type: 'string' } }, required: ['command'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser',
      description: 'Web browser actions: search(query), open(url), read, find(text), click(ref), type(ref,text), scroll(text=up/down), back.',
      parameters: { type: 'object', properties: { action: { type: 'string' }, query: { type: 'string' }, url: { type: 'string' }, ref: { type: 'integer' }, text: { type: 'string' } }, required: ['action'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask',
      description: 'Ask the user and wait for the answer.',
      parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    },
  },
];

const ALLOWED_PC_TOOLS = new Set(['computer', 'ask']);
const ALLOWED_GENERAL_TOOLS = new Set(['read', 'write', 'edit', 'find', 'shell', 'browser', 'ask']);

function expandHome(raw: string): string {
  const t = raw.trim().replace(/^"+|"+$/g, '');
  if (t === '~') return os.homedir();
  if (t.startsWith('~/') || t.startsWith('~\\')) return path.join(os.homedir(), t.slice(2));
  return t;
}

function canonicalOrAncestor(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isInsideWorkspace(workspace: string, rawPath: string | undefined): boolean {
  const ws = canonicalOrAncestor(workspace || process.cwd());
  const expanded = expandHome(rawPath ?? '');
  const target = !expanded ? ws : path.isAbsolute(expanded) ? expanded : path.join(workspace || process.cwd(), expanded);
  const realTarget = canonicalOrAncestor(target);
  const normWs = ws.endsWith(path.sep) ? ws : `${ws}${path.sep}`;
  return realTarget === ws || realTarget.startsWith(normWs);
}

function isAffirmativeAnswer(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  const neg = new Set(['no', 'non', 'nope', 'nah', 'stop', 'cancel', 'annule', 'annuler', 'deny', 'refuse', 'dont', "don't", 'never', 'jamais', 'pas', 'n']);
  const tokens = t.split(/[^a-z0-9'à-ÿ]+/i).filter(Boolean);
  return tokens.length > 0 && !tokens.some((w) => neg.has(w));
}

function scaleShotCoords(args: Record<string, string>, sx: number, sy: number): Record<string, string> {
  if ((sx === 1 && sy === 1) || (args.id && args.id.trim().length > 0)) return args;
  const out = { ...args };
  for (const [k, f] of [['x', sx], ['to_x', sx], ['y', sy], ['to_y', sy]] as const) {
    if (out[k] !== undefined && out[k] !== '') {
      const n = Number(out[k]);
      if (Number.isFinite(n)) out[k] = String(Math.round(n * f));
    }
  }
  return out;
}

function updateShotScale(shot: Record<string, unknown>, cur: { sx: number; sy: number }): { sx: number; sy: number } {
  const w = Number(shot.width);
  const h = Number(shot.height);
  const sw = Number(shot.screen_width);
  const sh = Number(shot.screen_height);
  if (Number.isFinite(w) && w > 0 && Number.isFinite(sw) && sw > 0 && Number.isFinite(h) && h > 0 && Number.isFinite(sh) && sh > 0) {
    return { sx: sw / w, sy: sh / h };
  }
  return cur;
}

function toolKind(name: string): string {
  if (name === 'computer') return 'pc';
  if (name === 'browser') return 'web';
  if (name === 'shell') return 'exec';
  if (name === 'read' || name === 'find') return 'read';
  if (name === 'write' || name === 'edit') return 'edit';
  if (name === 'ask') return 'ask';
  return 'tool';
}

function toolLabel(name: string): string {
  switch (name) {
    case 'computer': return 'Using the PC';
    case 'browser': return 'Browsing the web';
    case 'shell': return 'Running a command';
    case 'read': return 'Reading file';
    case 'write': return 'Writing file';
    case 'edit': return 'Editing file';
    case 'find': return 'Finding files';
    case 'ask': return 'Question';
    default: return name;
  }
}

function needsApproval(name: string, args: Record<string, string>, workspace: string, bypass: boolean, always: Set<string>): boolean {
  const action = (args.action ?? '').trim().toLowerCase();
  if (name === 'browser' && action === 'upload') return true;
  if (bypass || always.has(name)) return false;
  if (name === 'write' || name === 'edit') return true;
  if (name === 'shell') return Boolean((args.command ?? '').trim());
  if (name === 'read' || name === 'find') return !isInsideWorkspace(workspace, args.path);
  if (name === 'browser') return ['click', 'type', 'key', 'select', 'rightclick', 'download'].includes(action);
  return false;
}

function normBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Splits inline `<think>...</think>` blocks from normal text across streaming chunks.
 */
export class ThinkSplitter {
  private inThink = false;
  private buf = '';

  push(chunk: string): { text: string; think: boolean }[] {
    const out: { text: string; think: boolean }[] = [];
    this.buf += chunk;
    const OPEN = '<think>';
    const CLOSE = '</think>';
    while (this.buf.length > 0) {
      const tag = this.inThink ? CLOSE : OPEN;
      const idx = this.buf.indexOf(tag);
      if (idx !== -1) {
        if (idx > 0) out.push({ text: this.buf.slice(0, idx), think: this.inThink });
        this.buf = this.buf.slice(idx + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      // Keep possible partial tag suffix buffered
      let hold = 0;
      const maxLen = Math.min(tag.length - 1, this.buf.length);
      for (let len = maxLen; len > 0; len--) {
        if (tag.startsWith(this.buf.slice(this.buf.length - len))) {
          hold = len;
          break;
        }
      }
      const emit = this.buf.slice(0, this.buf.length - hold);
      if (emit) out.push({ text: emit, think: this.inThink });
      this.buf = this.buf.slice(this.buf.length - hold);
      break;
    }
    return out;
  }

  flush(): { text: string; think: boolean }[] {
    if (!this.buf) return [];
    const rest = this.buf;
    this.buf = '';
    return [{ text: rest, think: this.inThink }];
  }
}

export class ExternalBackend {
  private cfg: ExternalBackendCfg;
  private active = new Map<string, AbortController>();
  private waits = new Map<string, PendingWait>();
  private pcSessions = new Set<string>();
  private rateLimiter: GoogleRateLimiter;

  constructor(initial: Partial<ExternalBackendCfg> | undefined, private deps: ExternalDeps) {
    const baseUrl = normBaseUrl(initial?.baseUrl ?? DEFAULT_EXTERNAL_CFG.baseUrl);
    const provider: ExternalProvider =
      initial?.provider === 'self-hosted' || initial?.provider === 'google' || initial?.provider === 'custom'
        ? initial.provider
        : inferProvider(baseUrl);
    this.cfg = {
      ...DEFAULT_EXTERNAL_CFG,
      ...(initial ?? {}),
      provider,
      baseUrl,
      enforceGoogleLimits: initial?.enforceGoogleLimits !== false,
    };
    this.rateLimiter = new GoogleRateLimiter(deps.quotaFile);
  }

  private currentProvider(): ExternalProvider {
    return this.cfg.provider ?? inferProvider(this.cfg.baseUrl);
  }

  private isGoogleActive(): boolean {
    return this.currentProvider() === 'google' || hostnameOf(this.cfg.baseUrl) === 'generativelanguage.googleapis.com';
  }

  private resolveModelsList(): string[] {
    if (this.isGoogleActive()) {
      return sortGoogleModels([
        ...(this.cfg.availableModels ?? []),
        ...GOOGLE_FREE_TIER_MODELS.map((m) => m.id),
        this.cfg.model,
      ]);
    }
    return Array.from(new Set([this.cfg.model, ...(this.cfg.availableModels ?? [])].map((m) => m.trim()).filter(Boolean)));
  }

  getQuotaSnapshot(): GoogleQuotaUsage[] {
    if (!this.isGoogleActive()) return [];
    return this.rateLimiter.snapshot(this.resolveModelsList());
  }

  resetQuotas(modelId?: string): GoogleQuotaUsage[] {
    this.rateLimiter.reset(modelId);
    const quotas = this.getQuotaSnapshot();
    this.deps.emit({ type: 'external_quota', quotas });
    return quotas;
  }

  private resolveApiKey(baseUrl: string, explicitKey?: string): string {
    if (explicitKey?.trim()) return explicitKey.trim();
    const targetOrigin = originOf(baseUrl);
    const savedOrigin = originOf(this.cfg.baseUrl);
    const sameOrigin = targetOrigin !== '' && targetOrigin === savedOrigin;
    if (sameOrigin && this.cfg.apiKey?.trim()) {
      return this.cfg.apiKey.trim();
    }
    if (hostnameOf(baseUrl) === 'generativelanguage.googleapis.com' || (sameOrigin && this.currentProvider() === 'google')) {
      return (process.env.GEMINI_API_KEY ?? '').trim();
    }
    return '';
  }

  isEnabled(): boolean {
    return this.cfg.enabled;
  }

  hasActive(id: unknown): boolean {
    return typeof id === 'string' && this.active.has(id);
  }

  cancelAll(): void {
    for (const id of Array.from(this.active.keys())) {
      this.cancel(id);
    }
  }

  getConfig(): ExternalBackendCfg {
    return { ...this.cfg };
  }

  getStoredConfig(): ExternalBackendCfg {
    return { ...this.cfg };
  }

  getPublicConfig(): ExternalBackendPublicCfg {
    const provider = this.currentProvider();
    const envKeyName = resolveEnvKeyName(provider, this.cfg.baseUrl);
    const savedKey = (this.cfg.apiKey ?? '').trim();
    const envKey = envKeyName ? (process.env[envKeyName] ?? '').trim() : '';
    const models = this.resolveModelsList();
    const { apiKey: _omit, availableModels: _avail, ...rest } = this.cfg;
    return {
      ...rest,
      provider,
      providerLabel: providerLabel(provider, this.cfg.baseUrl),
      models,
      hasApiKey: savedKey.length > 0,
      apiKeyMask: maskApiKey(savedKey),
      hasEnvKey: envKey.length > 0,
      envKeyName,
      enforceGoogleLimits: this.cfg.enforceGoogleLimits !== false,
      quotas: provider === 'google' ? this.rateLimiter.snapshot(models) : [],
    };
  }

  syntheticModelState(reason = 'external'): Record<string, unknown> {
    const provider = this.currentProvider();
    return {
      type: 'model_state',
      loaded: this.cfg.enabled,
      model: this.cfg.enabled ? `external:${this.cfg.model}` : null,
      context: this.cfg.context,
      variant: this.cfg.enabled ? providerLabel(provider, this.cfg.baseUrl) : null,
      provider: this.cfg.enabled ? provider : null,
      turbo: false,
      external: this.cfg.enabled,
      reason,
    };
  }

  async updateConfig(patch: Partial<ExternalBackendCfg>): Promise<ExternalBackendCfg> {
    const wasEnabled = this.cfg.enabled;
    const nextBaseUrl =
      typeof patch.baseUrl === 'string' && /^https?:\/\//i.test(patch.baseUrl.trim())
        ? normBaseUrl(patch.baseUrl)
        : this.cfg.baseUrl;
    const explicitProvider =
      patch.provider === 'self-hosted' || patch.provider === 'google' || patch.provider === 'custom'
        ? patch.provider
        : undefined;
    const nextProvider: ExternalProvider =
      explicitProvider ?? (nextBaseUrl !== this.cfg.baseUrl ? inferProvider(nextBaseUrl) : this.currentProvider());
    const originChanged = originOf(nextBaseUrl) !== originOf(this.cfg.baseUrl);
    const providerChanged = nextProvider !== this.currentProvider() || nextBaseUrl !== this.cfg.baseUrl;
    const nextEnable = typeof patch.enabled === 'boolean' ? patch.enabled : this.cfg.enabled;
    if (wasEnabled && !nextEnable) {
      this.cancelAll();
    }
    if (nextEnable && !wasEnabled) {
      // Strictly enforce 8 GB VRAM exclusivity BEFORE exposing enabled=true.
      await this.deps.ensureEngineUnloaded();
    }
    this.cfg = {
      ...this.cfg,
      provider: nextProvider,
      baseUrl: nextBaseUrl,
      ...(providerChanged ? { availableModels: undefined } : {}),
      ...(originChanged && patch.apiKey === undefined ? { apiKey: '' } : {}),
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.model === 'string' && patch.model.trim() ? { model: patch.model.trim().slice(0, 120) } : {}),
      ...(typeof patch.apiKey === 'string' ? { apiKey: patch.apiKey.trim() } : {}),
      ...(typeof patch.vision === 'boolean' ? { vision: patch.vision } : {}),
      ...(typeof patch.pcScreenshot === 'boolean' ? { pcScreenshot: patch.pcScreenshot } : {}),
      ...(typeof patch.enforceGoogleLimits === 'boolean' ? { enforceGoogleLimits: patch.enforceGoogleLimits } : {}),
      ...(typeof patch.context === 'number' && Number.isFinite(patch.context) ? { context: Math.max(4096, Math.min(1_048_576, Math.round(patch.context))) } : {}),
    };
    this.deps.emit(this.syntheticModelState('external'));
    if (this.isGoogleActive()) {
      this.deps.emit({ type: 'external_quota', quotas: this.getQuotaSnapshot() });
    }
    return this.getConfig();
  }

  async probe(baseUrl?: string, apiKey?: string): Promise<ExternalProbeResult> {
    const targetBase = normBaseUrl(baseUrl ?? this.cfg.baseUrl);
    if (!/^https?:\/\//i.test(targetBase)) {
      return { ok: false, models: [], error: 'Invalid URL (expected http:// or https://)' };
    }
    const url = `${targetBase}/models`;
    const key = this.resolveApiKey(targetBase, apiKey);
    const provider = inferProvider(targetBase);
    const treatAsGoogle = provider === 'google' || (targetBase === this.cfg.baseUrl && this.isGoogleActive());
    const timeoutMs = provider === 'self-hosted' ? 2500 : 8000;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (key) headers.Authorization = `Bearer ${key}`;
      const res = await fetch(url, { method: 'GET', headers, signal: ac.signal });
      if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` };
      const data = (await res.json()) as { data?: { id?: string }[] };
      const raw = Array.isArray(data?.data) ? data.data.map((m) => normalizeModelId(String(m?.id ?? ''))).filter(Boolean) : [];
      const unique = Array.from(new Set(raw));
      let models = unique;
      if (treatAsGoogle && unique.length > 0) {
        const chatOnly = unique.filter((id) => /^(gemini|gemma)/i.test(id) && !GOOGLE_NON_CHAT_RE.test(id));
        models = sortGoogleModels(chatOnly.length > 0 ? chatOnly : unique);
      }
      if (targetBase === this.cfg.baseUrl) {
        this.cfg.availableModels = models.slice(0, 100);
      }
      const quotas = treatAsGoogle ? this.rateLimiter.snapshot(models) : undefined;
      return { ok: true, models, ...(quotas ? { quotas } : {}) };
    } catch (e) {
      return { ok: false, models: [], error: e instanceof Error ? e.message : String(e) };
    } finally {
      clearTimeout(timer);
    }
  }

  guardLocalLoad(msg: Record<string, unknown>): boolean {
    if (!this.cfg.enabled) return false;
    const label = providerLabel(this.currentProvider(), this.cfg.baseUrl);
    this.deps.emit({
      type: 'error',
      id: typeof msg.id === 'string' ? msg.id : undefined,
      message: `External API (${label}) is active. Disable it in Settings → Model & memory (or switch back to a local model) before loading a local GGUF model.`,
    });
    return true;
  }

  onEngineEvent(msg: Record<string, unknown>): void {
    if (msg.type === 'pc_stopped') {
      for (const id of Array.from(this.pcSessions)) {
        this.cancel(id);
      }
    }
  }

  cancel(id: string): boolean {
    const ac = this.active.get(id);
    if (!ac) return false;
    ac.abort();
    for (const [key, w] of Array.from(this.waits.entries())) {
      if (key.startsWith(`${id}:`)) {
        this.waits.delete(key);
        w.resolve({ cancelled: true });
      }
    }
    return true;
  }

  handleMessage(msg: Record<string, unknown>): boolean {
    const t = String(msg.type ?? '');
    if (t === 'pc_prime') {
      this.deps.emit({ type: 'pc_primed', id: msg.id, ok: true, ms: 0 });
      return true;
    }
    if (t === 'cancel' && typeof msg.id === 'string') {
      return this.cancel(msg.id);
    }
    if (t === 'tool_decision' || t === 'tool_answer') {
      const id = String(msg.id ?? '');
      const call = String(msg.call ?? '');
      const w = this.waits.get(`${id}:${call}`);
      if (w) {
        this.waits.delete(`${id}:${call}`);
        w.resolve(msg);
      }
      return true;
    }
    if (t === 'generate') {
      void this.runGenerate(msg);
      return true;
    }
    return false;
  }

  private waitForUser(id: string, call: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const key = `${id}:${call}`;
      const onAbort = () => {
        this.waits.delete(key);
        resolve({ cancelled: true });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.waits.set(key, {
        resolve: (v) => {
          signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
      });
    });
  }

  private toOaiMessages(raw: unknown): OaiMessage[] {
    if (!Array.isArray(raw)) return [];
    const out: OaiMessage[] = [];
    const pendingCallIds: string[] = [];
    let histSeq = 0;
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const m = item as {
        role?: string;
        content?: string;
        images?: string[];
        tool_calls?: { id?: string; name?: string; args?: Record<string, unknown> | string }[];
      };
      const role = m.role === 'system' || m.role === 'assistant' || m.role === 'tool' ? m.role : 'user';
      const text = String(m.content ?? '');
      if (role === 'tool') {
        const tid = pendingCallIds.shift();
        if (!tid) continue;
        out.push({ role: 'tool', tool_call_id: tid, content: text });
      } else if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        pendingCallIds.length = 0;
        const toolCalls = m.tool_calls
          .filter((tc) => tc && typeof tc.name === 'string' && tc.name.trim().length > 0)
          .map((tc) => {
            const callId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_hist_${++histSeq}`;
            pendingCallIds.push(callId);
            const argsStr = typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {});
            return { id: callId, type: 'function' as const, function: { name: tc.name!.trim(), arguments: argsStr } };
          });
        if (toolCalls.length > 0) {
          out.push({ role: 'assistant', content: text || null, tool_calls: toolCalls });
        } else {
          out.push({ role: 'assistant', content: text });
        }
      } else if (role === 'user' && this.cfg.vision && Array.isArray(m.images) && m.images.length > 0) {
        pendingCallIds.length = 0;
        const parts: OaiContentPart[] = [{ type: 'text', text }];
        for (const img of m.images) {
          if (typeof img === 'string' && img.startsWith('data:image/')) {
            parts.push({ type: 'image_url', image_url: { url: img } });
          }
        }
        out.push({ role: 'user', content: parts });
      } else {
        if (role !== 'system') pendingCallIds.length = 0;
        out.push({ role, content: text });
      }
    }
    return out;
  }

  private async streamTurn(
    id: string,
    messages: OaiMessage[],
    tools: unknown[] | undefined,
    signal: AbortSignal,
    t0: number,
    onGenStart?: () => void,
  ): Promise<{ text: string; reasoning: string; toolCalls: RawToolCall[]; ttftMs: number | null; promptTokens: number; completionTokens: number; cachedTokens: number }> {
    const modelId = this.cfg.model;
    const baseUrl = this.cfg.baseUrl;
    const provider = this.currentProvider();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const key = this.resolveApiKey(baseUrl);
    if (key) headers.Authorization = `Bearer ${key}`;
    const body: Record<string, unknown> = {
      model: modelId,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    const enforceGoogle = this.isGoogleActive() && this.cfg.enforceGoogleLimits !== false;
    const estTokens = enforceGoogle ? estimateInputTokens(messages) : 0;
    let rec: ReturnType<GoogleRateLimiter['recordStart']> | null = null;
    let res: Response | null = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (enforceGoogle) {
        while (true) {
          const check = this.rateLimiter.checkBeforeRequest(modelId, estTokens);
          if (check.action === 'allow') break;
          if (check.action === 'block') throw new Error(check.message);
          this.deps.emit({
            type: 'quota_wait',
            id,
            model: modelId,
            reason: check.reason,
            wait_ms: check.waitMs,
            usage: check.usage,
          });
          const ok = await abortableSleep(check.waitMs, signal);
          if (!ok) throw new DOMException('Aborted', 'AbortError');
        }
        rec = this.rateLimiter.recordStart(modelId, estTokens, attempt === 0);
        this.deps.emit({ type: 'external_quota', quotas: this.getQuotaSnapshot() });
      }

      const candidate = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });

      if (candidate.status === 429 && enforceGoogle) {
        const detail = await candidate.text().catch(() => '');
        if (/per\s*day|rpd|requestsPerDay|daily/i.test(detail)) {
          this.rateLimiter.markDailyExhausted(modelId);
          this.deps.emit({ type: 'external_quota', quotas: this.getQuotaSnapshot() });
          const blocked = this.rateLimiter.checkBeforeRequest(modelId, estTokens);
          if (blocked.action === 'block') throw new Error(blocked.message);
          throw new Error(`Google Gemini daily quota exhausted (HTTP 429)${detail ? `: ${detail.slice(0, 200)}` : ''}`);
        }
        if (attempt < 2 && !signal.aborted) {
          const retryAfter = Number(candidate.headers.get('retry-after') ?? '');
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(65_000, Math.max(2_000, Math.round(retryAfter * 1000)))
            : [5_000, 15_000][attempt];
          this.deps.emit({
            type: 'quota_wait',
            id,
            model: modelId,
            reason: 'rpm',
            wait_ms: waitMs,
            usage: this.rateLimiter.usage(modelId),
          });
          const ok = await abortableSleep(waitMs, signal);
          if (!ok) throw new DOMException('Aborted', 'AbortError');
          continue;
        }
        this.rateLimiter.markMinuteSaturated(modelId);
        this.deps.emit({ type: 'external_quota', quotas: this.getQuotaSnapshot() });
        throw new Error(`Google Gemini HTTP 429${detail ? `: ${detail.slice(0, 200)}` : ''}`);
      }

      if (!candidate.ok || !candidate.body) {
        const detail = await candidate.text().catch(() => '');
        const label = providerLabel(provider, baseUrl);
        throw new Error(`${label} HTTP ${candidate.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
      }
      res = candidate;
      break;
    }

    if (!res || !res.body) {
      throw new Error('Request failed after rate-limit retries.');
    }

    const splitter = new ThinkSplitter();
    let text = '';
    let reasoning = '';
    let ttftMs: number | null = null;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let thinkingOpen = false;
    const toolMap = new Map<number, RawToolCall>();
    const toolIdToIdx = new Map<string, number>();
    let nextAutoIdx = 0;

    onGenStart?.();

    const closeThinking = () => {
      if (thinkingOpen) {
        thinkingOpen = false;
        this.deps.emit({ type: 'tokens', id, text: '', think: true, think_done: true });
      }
    };

    const emitPart = (part: { text: string; think: boolean }) => {
      if (!part.text) return;
      if (ttftMs === null) ttftMs = Math.round(performance.now() - t0);
      if (part.think) {
        thinkingOpen = true;
        reasoning += part.text;
      } else {
        closeThinking();
        text += part.text;
      }
      this.deps.emit({ type: 'tokens', id, text: part.text, think: part.think });
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      if (chunk.error) {
        const errObj = chunk.error as { message?: unknown };
        const msg = typeof chunk.error === 'string' ? chunk.error : typeof errObj?.message === 'string' ? errObj.message : JSON.stringify(chunk.error).slice(0, 200);
        throw new Error(`${providerLabel(provider, baseUrl)} stream error: ${msg}`);
      }
      const usage = chunk.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
      if (usage) {
        if (typeof usage.prompt_tokens === 'number') promptTokens = usage.prompt_tokens;
        if (typeof usage.completion_tokens === 'number') completionTokens = usage.completion_tokens;
        if (typeof usage.prompt_tokens_details?.cached_tokens === 'number') cachedTokens = usage.prompt_tokens_details.cached_tokens;
      }
      const choices = chunk.choices as { delta?: Record<string, unknown> }[] | undefined;
      const delta = choices?.[0]?.delta;
      if (!delta) return;
      const rChunk = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (rChunk) emitPart({ text: rChunk, think: true });
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        for (const p of splitter.push(delta.content)) emitPart(p);
      }
      const tcs = delta.tool_calls as { index?: number; id?: string; extra_content?: Record<string, unknown>; function?: { name?: string; arguments?: string } }[] | undefined;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          let idx: number;
          if (typeof tc.index === 'number') {
            idx = tc.index;
            if (idx >= nextAutoIdx) nextAutoIdx = idx + 1;
          } else if (tc.id && toolIdToIdx.has(tc.id)) {
            idx = toolIdToIdx.get(tc.id)!;
          } else if (tc.id) {
            idx = nextAutoIdx++;
            toolIdToIdx.set(tc.id, idx);
          } else {
            idx = nextAutoIdx > 0 ? nextAutoIdx - 1 : 0;
          }
          const cur = toolMap.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', argsJson: '' };
          if (tc.id) {
            cur.id = tc.id;
            toolIdToIdx.set(tc.id, idx);
          }
          if (tc.extra_content && typeof tc.extra_content === 'object') {
            cur.extraContent = { ...(cur.extraContent ?? {}), ...tc.extra_content };
          }
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.argsJson += tc.function.arguments;
          toolMap.set(idx, cur);
        }
      }
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        let nl = sseBuf.indexOf('\n');
        while (nl !== -1) {
          const line = sseBuf.slice(0, nl);
          sseBuf = sseBuf.slice(nl + 1);
          nl = sseBuf.indexOf('\n');
          processLine(line);
        }
      }
      sseBuf += decoder.decode();
      if (sseBuf.trim()) {
        for (const tail of sseBuf.split('\n')) processLine(tail);
      }
      for (const p of splitter.flush()) emitPart(p);
      closeThinking();
    } finally {
      reader.releaseLock();
    }

    const toolCalls = Array.from(toolMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((v) => v.name.length > 0);
    if (rec && promptTokens > 0) {
      this.rateLimiter.reconcileTokens(rec.entry, promptTokens);
      this.deps.emit({ type: 'external_quota', quotas: this.getQuotaSnapshot() });
    }
    if (completionTokens === 0 && text.length > 0) completionTokens = Math.max(1, Math.round((text.length + reasoning.length) / 4));
    return { text, reasoning, toolCalls, ttftMs, promptTokens, completionTokens, cachedTokens };
  }

  private async runGenerate(msg: Record<string, unknown>): Promise<void> {
    const id = String(msg.id ?? '');
    if (!id) return;
    const ac = new AbortController();
    this.active.set(id, ac);
    const agent = (msg.agent && typeof msg.agent === 'object' ? msg.agent : null) as { pc?: boolean; bypass?: boolean; workspace?: string; allow?: string[] } | null;
    const isPc = agent?.pc === true;
    const bypass = isPc || agent?.bypass === true;
    const workspace = agent?.workspace || this.deps.defaultWorkspace();
    const always = new Set<string>(Array.isArray(agent?.allow) ? agent!.allow! : []);
    const tools = isPc ? PC_TOOLS : agent ? GENERAL_TOOLS : undefined;

    const t0 = performance.now();
    let ttftMs: number | null = null;
    let totalTokens = 0;
    let promptTokens = 0;
    let cachedTokens = 0;
    let genStarted = false;
    let actions = 0;
    let linesAdded = 0;
    let linesRemoved = 0;
    const changedFiles = new Set<string>();
    let cancelled = false;

    try {
      // Strictly guarantee lmx-engine has unloaded local weights before hitting the external backend.
      await this.deps.ensureEngineUnloaded();

      const messages = this.toOaiMessages(msg.messages);
      let pcAgreed = false;
      let shotScale = { sx: 1, sy: 1 };
      if (isPc) {
        this.pcSessions.add(id);
        await this.deps.engineRequest({ type: 'pc_arm', id: `arm-${id}`, on: true }, ['pc_arm_result'], 5_000).catch(() => {});
        const hasPcSys = messages.some((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('PC Maxxer running on Linux'));
        if (!hasPcSys) messages.unshift({ role: 'system', content: PC_SYSTEM });
        const look = await this.deps.engineRequest({ type: 'pc_look', id: `look-${id}` }, ['pc_look_result'], 10_000).catch(() => ({ ok: false, text: 'Screen controls unavailable.' }));
        const parts: OaiContentPart[] = [{ type: 'text', text: `[Screen now]\n${String(look.text ?? '')}` }];
        if (this.cfg.vision && this.cfg.pcScreenshot) {
          const shot = await this.deps.engineRequest({ type: 'pc_screenshot', id: `shot-${id}`, max_width: 1280 }, ['pc_screenshot_result'], 10_000).catch((): Record<string, unknown> => ({ ok: false }));
          if (shot.ok && typeof shot.data_url === 'string') {
            shotScale = updateShotScale(shot, shotScale);
            if (Number(shot.width) > 0 && Number(shot.height) > 0) {
              parts.push({ type: 'text', text: `[Screenshot ${shot.width}x${shot.height}]` });
            }
            parts.push({ type: 'image_url', image_url: { url: shot.data_url } });
          }
        }
        const last = messages[messages.length - 1];
        if (last && last.role === 'user') {
          const existing: OaiContentPart[] = Array.isArray(last.content)
            ? [...last.content]
            : last.content
              ? [{ type: 'text', text: String(last.content) }]
              : [];
          last.content = [...existing, ...parts];
        } else {
          messages.push({ role: 'user', content: parts });
        }
      } else if (agent && !messages.some((m) => m.role === 'system')) {
        messages.unshift({ role: 'system', content: `${TOOLS_SYSTEM}\nWorking folder: ${workspace}` });
      }

      let maxSteps = isPc ? 40 : agent ? 32 : 1;
      if (isPc && this.isGoogleActive() && this.cfg.enforceGoogleLimits !== false) {
        const q = lookupGoogleQuota(this.cfg.model);
        const u = this.rateLimiter.usage(this.cfg.model);
        if (q.rpd > 0) maxSteps = Math.max(1, Math.min(maxSteps, Math.max(1, q.rpd - u.rpdUsed)));
      }
      const allowedTools = isPc ? ALLOWED_PC_TOOLS : agent ? ALLOWED_GENERAL_TOOLS : new Set<string>();
      for (let step = 0; step < maxSteps; step++) {
        if (ac.signal.aborted) {
          cancelled = true;
          break;
        }
        const turn = await this.streamTurn(id, messages, tools, ac.signal, t0, () => {
          if (!genStarted) {
            genStarted = true;
            this.deps.emit({ type: 'gen_start', id, prompt_tokens: promptTokens, prefilled_tokens: cachedTokens });
          }
        });
        if (ttftMs === null && turn.ttftMs !== null) ttftMs = turn.ttftMs;
        totalTokens += turn.completionTokens;
        if (turn.promptTokens > 0) promptTokens = turn.promptTokens;
        if (turn.cachedTokens > 0) cachedTokens = turn.cachedTokens;
        this.deps.emit({ type: 'turn_end', id, step, calls: turn.toolCalls.length, retry: false });

        if (turn.toolCalls.length === 0) break;

        messages.push({
          role: 'assistant',
          content: turn.text || null,
          tool_calls: turn.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argsJson || '{}' },
            ...(tc.extraContent ? { extra_content: tc.extraContent } : {}),
          })),
        });

        let attachShotAfter = false;
        for (let k = 0; k < turn.toolCalls.length; k++) {
          if (ac.signal.aborted) {
            cancelled = true;
            break;
          }
          const tc = turn.toolCalls[k];
          const cid = tc.id || `${id}.${step}.${k}`;
          let parsedArgs: Record<string, string> = {};
          let parseFailed = false;
          try {
            const raw = JSON.parse(tc.argsJson || '{}') as unknown;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
              parseFailed = true;
            } else {
              for (const [ak, av] of Object.entries(raw as Record<string, unknown>)) {
                if (av !== undefined && av !== null) parsedArgs[ak] = typeof av === 'string' ? av : JSON.stringify(av);
              }
            }
          } catch {
            parseFailed = true;
          }

          this.deps.emit({ type: 'tool_call', id, call: cid, name: tc.name, kind: toolKind(tc.name), label: toolLabel(tc.name), args: parsedArgs });

          if (parseFailed) {
            const badText = 'Error: malformed JSON arguments for tool call. Retry with valid JSON object arguments.';
            this.deps.emit({ type: 'tool_result', id, call: cid, ok: false, title: 'Invalid tool arguments', detail: badText, model: badText });
            messages.push({ role: 'tool', tool_call_id: cid, content: badText });
            continue;
          }

          if (!allowedTools.has(tc.name)) {
            const blockedText = `Tool '${tc.name}' is not available in this mode.`;
            this.deps.emit({ type: 'tool_result', id, call: cid, ok: false, title: 'Blocked tool', detail: blockedText, model: blockedText });
            messages.push({ role: 'tool', tool_call_id: cid, content: blockedText });
            continue;
          }

          const browserAction = (parsedArgs.action ?? '').trim().toLowerCase();
          const isUpload = tc.name === 'browser' && browserAction === 'upload';

          if (needsApproval(tc.name, parsedArgs, workspace, bypass, always)) {
            const preview = tc.name === 'shell'
              ? parsedArgs.command ?? ''
              : tc.name === 'browser'
                ? `${parsedArgs.action ?? ''} ${parsedArgs.url || parsedArgs.path || parsedArgs.text || parsedArgs.ref || ''}`.trim()
                : parsedArgs.path ?? '';
            this.deps.emit({ type: 'tool_ask', id, call: cid, name: tc.name, kind: toolKind(tc.name), label: toolLabel(tc.name), args: parsedArgs, preview });
            const dec = await this.waitForUser(id, cid, ac.signal);
            if (dec.cancelled || ac.signal.aborted) {
              cancelled = true;
              break;
            }
            if (!dec.allow) {
              const deniedText = 'The user declined this action.';
              this.deps.emit({ type: 'tool_result', id, call: cid, ok: false, denied: true, title: `${toolLabel(tc.name)} declined`, detail: '', model: deniedText });
              messages.push({ role: 'tool', tool_call_id: cid, content: deniedText });
              continue;
            }
            if (dec.always && !isUpload) always.add(tc.name);
          }

          this.deps.emit({ type: 'tool_start', id, call: cid });
          const ct0 = performance.now();
          let ok = false;
          let title = toolLabel(tc.name);
          let detail = '';
          let modelText = '';
          let resPath: string | undefined;
          let added = 0;
          let removed = 0;

          if (tc.name === 'ask') {
            this.deps.emit({ type: 'tool_question', id, call: cid, question: parsedArgs.question ?? 'Should I continue?' });
            const ans = await this.waitForUser(id, cid, ac.signal);
            if (ans.cancelled) {
              cancelled = true;
              break;
            }
            ok = true;
            title = 'You answered';
            detail = String(ans.text ?? '');
            modelText = `The user answered: ${detail}`;
            if (isPc) pcAgreed = isAffirmativeAnswer(detail);
          } else if (tc.name === 'browser') {
            const r = await this.deps.runBrowserTool({ id, call: cid, name: tc.name, args: parsedArgs, workspace });
            ok = r.ok;
            title = r.title ?? title;
            detail = r.text;
            modelText = r.model ?? r.text;
            resPath = r.path;
          } else if (isPc && tc.name === 'computer') {
            const execArgs = scaleShotCoords({ ...parsedArgs }, shotScale.sx, shotScale.sy);
            const hadConfirmed = execArgs.confirmed !== undefined && String(execArgs.confirmed).trim().toLowerCase() === 'true';
            if (execArgs.confirmed !== undefined && !pcAgreed) delete execArgs.confirmed;
            const r = await this.deps.engineRequest({ type: 'pc_exec', id: `pce-${cid}`, name: 'computer', args: execArgs, bypass: true }, ['pc_exec_result'], 30_000).catch((e: Error) => ({ ok: false, title: 'PC error', detail: e.message, model: e.message }));
            if (hadConfirmed && pcAgreed) pcAgreed = false;
            ok = Boolean(r.ok);
            title = String(r.title ?? title);
            detail = String(r.detail ?? '');
            modelText = String(r.model ?? detail);
            attachShotAfter = true;
          } else {
            const r = await this.deps.engineRequest({ type: 'tool_run', id: `tr-${cid}`, name: tc.name, args: parsedArgs, workspace, bypass: true }, ['tool_run_result'], 120_000).catch((e: Error): Record<string, unknown> => ({ ok: false, title: 'Tool error', detail: e.message, model: e.message }));
            ok = Boolean(r.ok);
            title = String(r.title ?? title);
            detail = String(r.detail ?? '');
            modelText = String(r.model ?? detail);
            if (typeof r.path === 'string') resPath = r.path;
            added = Number(r.added ?? 0);
            removed = Number(r.removed ?? 0);
            if (ok && (tc.name === 'write' || tc.name === 'edit') && resPath) changedFiles.add(resPath);
            linesAdded += added;
            linesRemoved += removed;
          }

          actions += 1;
          this.deps.emit({
            type: 'tool_result',
            id,
            call: cid,
            ok,
            title,
            detail,
            model: modelText,
            path: resPath,
            added,
            removed,
            ms: Math.round(performance.now() - ct0),
          });
          messages.push({ role: 'tool', tool_call_id: cid, content: modelText || detail });
        }

        if (isPc && attachShotAfter && this.cfg.vision && this.cfg.pcScreenshot && !ac.signal.aborted) {
          const shot = await this.deps.engineRequest({ type: 'pc_screenshot', id: `shot-${id}-${step}`, max_width: 1280 }, ['pc_screenshot_result'], 10_000).catch((): Record<string, unknown> => ({ ok: false }));
          if (shot.ok && typeof shot.data_url === 'string') {
            shotScale = updateShotScale(shot, shotScale);
            const dimLabel = Number(shot.width) > 0 && Number(shot.height) > 0 ? ` (${shot.width}x${shot.height})` : '';
            messages.push({
              role: 'user',
              content: [
                { type: 'text', text: `[Updated screenshot after action${dimLabel}]` },
                { type: 'image_url', image_url: { url: shot.data_url } },
              ],
            });
            pruneOldScreenshots(messages, 2);
          }
        }
      }

      const elapsedS = Math.max(0.05, (performance.now() - t0) / 1000);
      this.deps.emit({
        type: 'done',
        id,
        cancelled,
        stats: {
          ttft_ms: ttftMs ?? Math.round(elapsedS * 1000),
          tok_s: Number((totalTokens / elapsedS).toFixed(1)),
          tokens: totalTokens,
          prompt_tokens: promptTokens,
          prefilled_tokens: cachedTokens,
          actions,
          files_changed: changedFiles.size,
          lines_added: linesAdded,
          lines_removed: linesRemoved,
        },
      });
    } catch (e) {
      if (ac.signal.aborted) {
        this.deps.emit({ type: 'done', id, cancelled: true });
      } else {
        this.deps.emit({ type: 'error', id, message: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      this.active.delete(id);
      if (isPc) {
        this.pcSessions.delete(id);
        if (this.pcSessions.size === 0) {
          void this.deps.engineRequest({ type: 'pc_arm', id: `disarm-${id}`, on: false }, ['pc_arm_result'], 3_000).catch(() => {});
        }
      }
    }
  }
}
