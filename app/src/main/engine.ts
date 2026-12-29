import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';

const MAX_FRAME = 16 * 1024 * 1024;

export class EngineProcess extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private restarts = 0;
  private stopping = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(public readonly exe: string, private readonly env: Record<string, string> = {}) {
    super();
  }

  get running(): boolean {
    return this.child !== null;
  }

  private clearRestart(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  start(): void {
    this.clearRestart();
    if (this.child) return;
    if (!fs.existsSync(this.exe)) {
      this.emit('status', { running: false, error: `Engine not found at ${this.exe}. Build it with: cargo build --release --manifest-path engine/Cargo.toml` });
      return;
    }
    this.stopping = false;
    const env: Record<string, string | undefined> = { ...process.env, ...this.env };
    const args = ['serve', '--parent-pid', String(process.pid)];
    const child = spawn(this.exe, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.child = child;
    this.buf = Buffer.alloc(0);
    child.stdin.on('error', (err) => {
      if (this.child === child) this.emit('log', `engine stdin: ${err.message}`);
    });
    child.stdout.on('data', (d: Buffer) => {
      if (this.child === child) this.onData(d);
    });
    child.stderr.on('data', (d: Buffer) => this.emit('log', d.toString('utf8').trimEnd()));
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.emit('status', { running: false, error: String(err) });
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.emit('status', { running: false, error: this.stopping ? null : `Engine exited (code ${code})` });
      if (!this.stopping && this.restarts < 5) {
        this.restarts += 1;
        this.clearRestart();
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.stopping) this.start();
        }, 400 * this.restarts);
      }
    });
    this.emit('status', { running: true, error: null });
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32LE(0);
      if (n > MAX_FRAME) {
        this.emit('log', 'engine sent an oversized frame; restarting it');
        this.halt();
        return;
      }
      if (this.buf.length < 4 + n) break;
      const body = this.buf.subarray(4, 4 + n).toString('utf8');
      this.buf = this.buf.subarray(4 + n);
      try {
        this.emit('message', JSON.parse(body));
      } catch {
        this.emit('log', 'engine sent invalid JSON');
      }
    }
  }

  send(msg: unknown): boolean {
    const child = this.child;
    if (!child || !child.stdin.writable) return false;
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    if (body.length > MAX_FRAME) return false;
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    try {
      child.stdin.write(Buffer.concat([head, body]));
      return true;
    } catch {
      return false;
    }
  }

  stop(): void {
    this.stopping = true;
    this.clearRestart();
    const child = this.child;
    if (!child) return;
    this.send({ type: 'shutdown' });
    try {
      child.stdin.end();
    } catch {
    }
    setTimeout(() => {
      if (child.exitCode === null) this.halt(child);
    }, 800);
  }

  killNow(): void {
    this.stopping = true;
    this.clearRestart();
    if (this.child && this.child.exitCode === null) this.halt();
  }

  private halt(child: ChildProcessWithoutNullStreams | null = this.child): void {
    child?.kill();
  }
}
