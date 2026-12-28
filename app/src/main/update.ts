import { app } from 'electron';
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
  configured: boolean;
  installable: boolean;
  error?: string;
}

const ASSET = `LocalMaxxer-linux-${process.arch}.run`;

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
    return { ...base, latest: j.tag_name.replace(/^v/i, ''), newer: newer(j.tag_name, current), notes: (j.body ?? '').slice(0, 2000), asset: a ? { name: a.name, url: a.browser_download_url, size: a.size } : null };
  } catch (e) {
    return { ...base, error: `Could not reach GitHub: ${(e as Error).message}` };
  }
}

export async function installUpdate(info: UpdateInfo, progress: (done: number, total: number) => void): Promise<string | null> {
  const root = installRoot();
  if (!root || !canInstall()) return 'This copy cannot update itself. Run the installer again.';
  if (!info.asset || !info.newer) return 'Nothing to install.';
  const host = new URL(info.asset.url).hostname;
  if (host !== 'github.com' && !host.endsWith('.githubusercontent.com')) return 'The update did not come from GitHub.';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-update-'));
  const pkgPath = path.join(dir, info.asset.name);
  const res = await fetch(info.asset.url, { headers: { 'User-Agent': 'LocalMaxxer-updater' } });
  if (!res.ok || !res.body) return `Download failed (${res.status}).`;
  const out = fs.createWriteStream(pkgPath);
  let done = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    done += value.length;
    out.write(Buffer.from(value));
    progress(done, info.asset.size);
  }
  await new Promise<void>((r) => out.end(r));
  if (info.asset.size && done !== info.asset.size) return 'The download was incomplete.';
  const own = path.join(os.homedir(), '.local', 'bin', 'localmaxxer');
  const start = fs.existsSync(own) ? own : process.execPath;
  const up = spawn('sh', ['-c', 'sh "$1" >"$3" 2>&1 || exec "$2"', 'localmaxxer-update', pkgPath, start, path.join(dir, 'update.log')], { detached: true, stdio: 'ignore', cwd: os.homedir(), env: { ...process.env, LMX_INSTALL_DIR: root, LMX_NO_SUDO: '1' } });
  up.unref();
  setTimeout(() => app.quit(), 400);
  return null;
}
