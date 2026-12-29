import { app } from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

export interface UpdateInfo {
  current: string;
  latest: string | null;
  newer: boolean;
  notes: string;
  asset: { name: string; url: string; size: number } | null;
  sha256Url?: string | null;
  configured: boolean;
  installable: boolean;
  error?: string;
}

const ASSET = `LocalMaxxer-linux-${process.arch}.run`;
const SUMS = 'SHA256SUMS';

export function trustedUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    return u.protocol === 'https:' && (host === 'github.com' || host.endsWith('.githubusercontent.com'));
  } catch {
    return false;
  }
}

/** Parse `sha256sum` output (`<64 hex>  [*]<name>`), either a single-line `<asset>.sha256` or a multi-line SHA256SUMS. */
export function parseSha256(text: string, name: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(l);
    if (!m) continue;
    if (m[2] === undefined ? lines.length === 1 : path.basename(m[2].trim()) === name) return m[1].toLowerCase();
  }
  return null;
}

function pkg(): { version: string; updateRepo?: string } {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
  } catch {
    return { version: app.getVersion() };
  }
}

export const version = (): string => pkg().version;

function newer(a: string, b: string): boolean {
  const p = (v: string) => v.replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

function installRoot(): string | null {
  if (!app.isPackaged) return null;
  return path.dirname(process.execPath);
}

function canInstall(): boolean {
  const root = installRoot();
  if (!root || path.basename(process.execPath) !== 'localmaxxer') return false;
  try {
    fs.accessSync(root, fs.constants.W_OK);
    fs.accessSync(path.dirname(root), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function checkUpdate(): Promise<UpdateInfo> {
  const p = pkg();
  const current = p.version;
  const repo = p.updateRepo ?? '';
  const base: UpdateInfo = { current, latest: null, newer: false, notes: '', asset: null, configured: /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.startsWith('OWNER/'), installable: canInstall() };
  if (!base.configured) return { ...base, error: 'The update source is not set up yet.' };
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LocalMaxxer-updater' }, signal: AbortSignal.timeout(8000) });
    if (res.status === 404) return { ...base, error: 'No releases published yet.' };
    if (!res.ok) return { ...base, error: `GitHub answered ${res.status}.` };
    const j = (await res.json()) as { tag_name: string; body?: string; assets?: { name: string; browser_download_url: string; size: number }[] };
    const a = j.assets?.find((x) => x.name === ASSET) ?? null;
    const sum = j.assets?.find((x) => x.name === `${ASSET}.sha256`) ?? j.assets?.find((x) => x.name === SUMS) ?? null;
    return { ...base, latest: j.tag_name.replace(/^v/i, ''), newer: newer(j.tag_name, current), notes: (j.body ?? '').slice(0, 2000), asset: a ? { name: a.name, url: a.browser_download_url, size: a.size } : null, sha256Url: sum ? sum.browser_download_url : null };
  } catch (e) {
    return { ...base, error: `Could not reach GitHub: ${(e as Error).message}` };
  }
}

async function fetchSha256(url: string, name: string): Promise<string | null> {
  if (!trustedUrl(url)) return null;
  const res = await fetch(url, { headers: { 'User-Agent': 'LocalMaxxer-updater' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok || !trustedUrl(res.url || url)) return null;
  const text = await res.text();
  return text.length > 64 * 1024 ? null : parseSha256(text, name);
}

export async function installUpdate(info: UpdateInfo, progress: (done: number, total: number) => void): Promise<string | null> {
  const root = installRoot();
  if (!root || !canInstall()) return 'This copy cannot update itself. Run the installer again.';
  if (!info.asset || !info.newer) return 'Nothing to install.';
  if (!trustedUrl(info.asset.url)) return 'The update did not come from GitHub over HTTPS.';
  if (!info.sha256Url) return `The release has no ${info.asset.name}.sha256 checksum; refusing to install it.`;
  const asset = info.asset;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-update-'));
  const fail = (msg: string): string => {
    fs.rmSync(dir, { recursive: true, force: true });
    return msg;
  };
  const pkgPath = path.join(dir, path.basename(asset.name));
  try {
    const want = await fetchSha256(info.sha256Url, asset.name);
    if (!want) return fail('The release checksum is missing or malformed; refusing to install it.');
    const res = await fetch(asset.url, { headers: { 'User-Agent': 'LocalMaxxer-updater' } });
    if (!trustedUrl(res.url || asset.url)) return fail('The download was redirected away from GitHub.');
    if (!res.ok || !res.body) return fail(`Download failed (${res.status}).`);
    const out = fs.createWriteStream(pkgPath, { mode: 0o700 });
    const outDone = new Promise<void>((ok, ko) => {
      out.on('finish', ok);
      out.on('error', ko);
    });
    const hash = crypto.createHash('sha256');
    let done = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        const chunk = Buffer.from(value);
        done += chunk.length;
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', r));
        progress(done, asset.size);
      }
    } finally {
      out.end();
    }
    await outDone;
    if (asset.size && done !== asset.size) return fail('The download was incomplete.');
    const got = hash.digest();
    if (!crypto.timingSafeEqual(got, Buffer.from(want, 'hex'))) return fail('The download does not match the release checksum.');
  } catch (e) {
    return fail(`Download failed: ${(e as Error).message}`);
  }
  const own = path.join(os.homedir(), '.local', 'bin', 'localmaxxer');
  const start = fs.existsSync(own) ? own : process.execPath;
  const up = spawn('sh', ['-c', 'sh "$1" >"$3" 2>&1 || exec "$2"', 'localmaxxer-update', pkgPath, start, path.join(dir, 'update.log')], { detached: true, stdio: 'ignore', cwd: os.homedir(), env: { ...process.env, LMX_INSTALL_DIR: root, LMX_NO_SUDO: '1' } });
  up.unref();
  setTimeout(() => app.quit(), 400);
  return null;
}
