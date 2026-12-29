import { ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface WakeWordConfig {
  enabled: boolean;
  model: string;
  threshold: number;
  vadThreshold: number;
  patience: number;
  sound: boolean;
  pythonPath?: string;
  audioSource?: string;
}

export interface WakeWordStatus {
  enabled: boolean;
  running: boolean;
  paused: boolean;
  model: string;
  threshold: number;
  sound: boolean;
  python: string | null;
  detail: string;
}

export const DEFAULT_WAKEWORD_CFG: WakeWordConfig = {
  enabled: false,
  model: 'hey_jarvis',
  threshold: 0.38,
  vadThreshold: 0.5,
  patience: 2,
  sound: true,
};

const SOUND_FILE = '/usr/share/sounds/ocean/stereo/message-new-instant.oga';

export function resolveWakeWordHelper(override?: string): string {
  if (override && fs.existsSync(override)) return override;
  let realDir = __dirname;
  try {
    realDir = fs.realpathSync(__dirname);
  } catch {
  }
  const resPath = typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === 'string'
    ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath!
    : '';
  const candidates = [
    process.env.LMX_ROOT ? path.join(process.env.LMX_ROOT, 'scripts', 'wakeword-helper.py') : '',
    resPath ? path.join(resPath, 'scripts', 'wakeword-helper.py') : '',
    path.resolve(realDir, '..', '..', '..', 'scripts', 'wakeword-helper.py'),
    path.resolve(__dirname, '..', '..', '..', 'scripts', 'wakeword-helper.py'),
    path.resolve(process.cwd(), 'scripts', 'wakeword-helper.py'),
  ];
  for (const p of candidates) if (p && fs.existsSync(p)) return p;
  return candidates[3];
}

export function resolveWakeWordPython(explicit?: string): string | null {
  const home = os.homedir();
  const candidates = [
    explicit,
    process.env.LMX_WAKEWORD_PYTHON,
    path.join(home, '.local', 'share', 'localmaxxer', 'wakeword-venv', 'bin', 'python'),
    '/usr/bin/python3',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

export function isValidPythonPath(p: string): boolean {
  if (p === '') return true;
  if (/[\0\r\n]/.test(p)) return false;
  return /^python3?(\.\d+)*$/.test(path.basename(p));
}

export class WakeWordService extends EventEmitter {
  private cfg: WakeWordConfig;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buf = '';
  private paused = false;
  private stopping = false;
  private restarts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private detail = 'Disabled';
  private helperPath: string;

  constructor(initial?: Partial<WakeWordConfig>, helperPath?: string) {
    super();
    this.cfg = { ...DEFAULT_WAKEWORD_CFG, ...(initial ?? {}) };
    this.helperPath = resolveWakeWordHelper(helperPath);
  }

  getConfig(): WakeWordConfig {
    return { ...this.cfg };
  }

  status(): WakeWordStatus {
    return {
      enabled: this.cfg.enabled,
      running: this.proc !== null,
      paused: this.paused,
      model: this.cfg.model,
      threshold: this.cfg.threshold,
      sound: this.cfg.sound,
      python: resolveWakeWordPython(this.cfg.pythonPath),
      detail: this.detail,
    };
  }

  async check(): Promise<{ ok: boolean; detail: string; python: string | null }> {
    const py = resolveWakeWordPython(this.cfg.pythonPath);
    if (!py) {
      this.detail = 'No Python runtime found for openWakeWord';
      return { ok: false, detail: this.detail, python: null };
    }
    if (!fs.existsSync(this.helperPath)) {
      this.detail = `Helper not found: ${this.helperPath}`;
      return { ok: false, detail: this.detail, python: py };
    }
    return new Promise((resolve) => {
      execFile(
        py,
        [this.helperPath, '--check', '--model', this.cfg.model, '--vad', String(this.cfg.vadThreshold)],
        { timeout: 10_000 },
        (_err, stdout, stderr) => {
          const raw = (stdout || '').trim();
          try {
            const parsed = JSON.parse(raw) as { ok?: boolean; detail?: string };
            this.detail = String(parsed.detail ?? (parsed.ok ? 'Ready' : 'Unavailable'));
            resolve({ ok: parsed.ok === true, detail: this.detail, python: py });
          } catch {
            this.detail = (stderr || raw || 'openWakeWord check failed').slice(0, 200);
            resolve({ ok: false, detail: this.detail, python: py });
          }
        },
      );
    });
  }

  start(): boolean {
    if (!this.cfg.enabled) return false;
    if (this.proc) {
      if (this.paused) this.resume();
      return true;
    }
    const py = resolveWakeWordPython(this.cfg.pythonPath);
    if (!py || !fs.existsSync(this.helperPath)) {
      this.detail = !py ? 'No Python runtime found for openWakeWord' : `Helper missing: ${this.helperPath}`;
      return false;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopping = false;
    this.paused = false;
    this.buf = '';
    const args = [
      this.helperPath,
      '--serve',
      '--model', this.cfg.model,
      '--threshold', String(this.cfg.threshold),
      '--vad', String(this.cfg.vadThreshold),
      '--patience', String(this.cfg.patience),
    ];
    if (this.cfg.audioSource) args.push('--source', this.cfg.audioSource);
    const child = spawn(py, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = child;
    this.detail = 'Starting…';

    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.proc === child) this.onData(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) this.emit('log', line);
    });
    child.on('exit', (code) => {
      // Ignore a previous instance exiting after stop(); start() (it must not null the new proc or schedule a restart).
      if (this.proc !== child) return;
      this.proc = null;
      if (this.stopping || !this.cfg.enabled) return;
      this.restarts += 1;
      const waitMs = Math.min(30_000, 1000 * 2 ** Math.min(this.restarts - 1, 5));
      this.detail = `Exited (code ${code ?? 'unknown'}), retrying in ${Math.round(waitMs / 1000)}s`;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.cfg.enabled && !this.stopping) this.start();
      }, waitMs);
    });
    child.on('error', (err) => {
      if (this.proc !== child) return;
      this.detail = err.message;
      this.emit('log', `wakeword error: ${err.message}`);
    });
    return true;
  }

  private onData(chunk: Buffer): void {
    this.buf += chunk.toString('utf8');
    let nl = this.buf.indexOf('\n');
    while (nl !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.handleLine(line);
      nl = this.buf.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const ev = String(msg.event ?? '');
    if (ev === 'ready') {
      this.restarts = 0;
      this.detail = String(msg.detail ?? 'Listening');
      this.emit('ready', msg);
    } else if (ev === 'paused') {
      this.paused = true;
      this.detail = 'Paused (mic released)';
      this.emit('paused');
    } else if (ev === 'resumed') {
      this.paused = false;
      this.detail = 'Listening';
      this.emit('resumed');
    } else if (ev === 'wake') {
      this.paused = true;
      this.detail = `Triggered (${msg.model ?? this.cfg.model})`;
      if (this.cfg.sound) this.playChime();
      this.emit('wake', { model: String(msg.model ?? this.cfg.model), score: Number(msg.score ?? 0) });
    } else if (ev === 'error') {
      this.detail = String(msg.message ?? 'Wake word error');
      this.emit('error_msg', this.detail);
    }
  }

  private playChime(): void {
    if (!fs.existsSync(SOUND_FILE)) return;
    try {
      spawn('pw-play', [SOUND_FILE], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } catch {
    }
  }

  private sendCmd(cmd: string): void {
    if (this.proc && !this.proc.killed && this.proc.stdin.writable) {
      try {
        this.proc.stdin.write(`${JSON.stringify({ cmd })}\n`);
      } catch {
      }
    }
  }

  pause(): void {
    if (!this.proc) return;
    this.paused = true;
    this.sendCmd('pause');
  }

  resume(): void {
    if (!this.cfg.enabled) return;
    if (!this.proc) {
      this.start();
      return;
    }
    this.paused = false;
    this.sendCmd('resume');
  }

  updateConfig(patch: Partial<WakeWordConfig>): WakeWordStatus {
    const prev = this.cfg;
    this.cfg = {
      ...prev,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.model === 'string' && /^[\w.-]{1,64}$/.test(patch.model) ? { model: patch.model } : {}),
      ...(typeof patch.threshold === 'number' && Number.isFinite(patch.threshold) ? { threshold: Math.min(0.95, Math.max(0.05, patch.threshold)) } : {}),
      ...(typeof patch.vadThreshold === 'number' && Number.isFinite(patch.vadThreshold) ? { vadThreshold: Math.min(0.95, Math.max(0, patch.vadThreshold)) } : {}),
      ...(typeof patch.patience === 'number' && Number.isFinite(patch.patience) ? { patience: Math.min(10, Math.max(1, Math.round(patch.patience))) } : {}),
      ...(typeof patch.sound === 'boolean' ? { sound: patch.sound } : {}),
      ...(typeof patch.pythonPath === 'string' && isValidPythonPath(patch.pythonPath.trim()) ? { pythonPath: patch.pythonPath.trim() } : {}),
      ...(typeof patch.audioSource === 'string' ? { audioSource: patch.audioSource } : {}),
    };
    const needRestart =
      this.cfg.enabled &&
      (this.cfg.model !== prev.model ||
        this.cfg.threshold !== prev.threshold ||
        this.cfg.vadThreshold !== prev.vadThreshold ||
        this.cfg.patience !== prev.patience ||
        this.cfg.pythonPath !== prev.pythonPath ||
        this.cfg.audioSource !== prev.audioSource);
    if (!this.cfg.enabled) {
      this.stop();
      this.detail = 'Disabled';
    } else if (needRestart) {
      this.stop();
      this.start();
    } else if (!this.proc) {
      this.start();
    }
    return this.status();
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.proc;
    this.proc = null;
    if (child) {
      try {
        if (child.stdin.writable) child.stdin.write('{"cmd":"quit"}\n');
      } catch {
      }
      setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 400).unref();
    }
  }
}
