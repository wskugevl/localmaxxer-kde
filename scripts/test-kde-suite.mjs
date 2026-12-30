import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');

const { ExternalBackend, ThinkSplitter } = require(path.join(root, 'app/dist/main/externalBackend.js'));
const {
  isWaylandSession,
  isNativeWaylandOzone,
  shouldShowFullscreenGlow,
  useNativeAppRegionDrag,
  waylandOverlayWindowOpts,
  configureWaylandSwitches,
} = require(path.join(root, 'app/dist/main/waylandOverlay.js'));
const { WakeWordService } = require(path.join(root, 'app/dist/main/wakeword.js'));

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('ThinkSplitter handles split tags across chunks', () => {
  const sp = new ThinkSplitter();
  const out = [
    ...sp.push('Hello <thi'),
    ...sp.push('nk>deep '),
    ...sp.push('thought</th'),
    ...sp.push('ink> World!'),
    ...sp.flush(),
  ];
  const normal = out.filter((p) => !p.think).map((p) => p.text).join('');
  const think = out.filter((p) => p.think).map((p) => p.text).join('');
  assert.equal(normal, 'Hello  World!');
  assert.equal(think, 'deep thought');
});

test('waylandOverlay detects KDE Wayland, suppresses glow, enables native drag', () => {
  const wlEnv = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' };
  const x11Env = { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' };

  assert.equal(isWaylandSession(wlEnv), true);
  assert.equal(isWaylandSession(x11Env), false);
  assert.equal(isNativeWaylandOzone(wlEnv), true);
  assert.equal(isNativeWaylandOzone(x11Env), false);

  assert.equal(shouldShowFullscreenGlow(wlEnv), false);
  assert.equal(shouldShowFullscreenGlow({ ...wlEnv, LMX_WAYLAND_GLOW: '1' }), true);
  assert.equal(shouldShowFullscreenGlow(x11Env), true);

  assert.equal(useNativeAppRegionDrag(wlEnv), true);
  const wlOpts = waylandOverlayWindowOpts({ w: 240, h: 88, focusable: true, clickThrough: false });
  assert.equal(wlOpts.type, undefined);
  assert.equal(wlOpts.transparent, true);
  assert.equal(wlOpts.alwaysOnTop, true);

  const switches = new Map();
  const fakeApp = {
    commandLine: {
      hasSwitch: (k) => switches.has(k),
      getSwitchValue: (k) => switches.get(k) ?? '',
      appendSwitch: (k, v) => switches.set(k, v ?? ''),
    },
  };
  assert.equal(configureWaylandSwitches(fakeApp, wlEnv), true);
  assert.equal(configureWaylandSwitches(fakeApp, x11Env), false);
  assert.equal(switches.get('ozone-platform-hint'), 'auto');
  assert.equal(switches.get('enable-transparent-visuals'), '');
  assert.ok(String(switches.get('enable-features')).includes('WaylandWindowDecorations'));
});

test('ExternalBackend enforces 8 GB VRAM exclusivity and streams multimodal reasoning', async () => {
  const receivedBodies = [];
  const server = await startMockServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen4' }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sse({ choices: [{ delta: { reasoning_content: 'plan...' } }] }));
      res.write(sse({ choices: [{ delta: { content: 'Bonjour ' } }] }));
      res.write(sse({ choices: [{ delta: { content: 'LocalMaxxer!' } }] }));
      res.write(sse({ usage: { prompt_tokens: 12, completion_tokens: 5 }, choices: [] }));
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  try {
    const events = [];
    let unloadCount = 0;
    const backend = new ExternalBackend(
      { enabled: false, baseUrl: server.baseUrl, model: 'qwen4', vision: true, pcScreenshot: true },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => { unloadCount += 1; },
        engineRequest: async () => ({ ok: true }),
        runBrowserTool: async () => ({ ok: true, text: 'ok' }),
        defaultWorkspace: () => '/tmp',
      },
    );

    const p = await backend.probe();
    assert.equal(p.ok, true);
    assert.deepEqual(p.models, ['qwen4']);

    await backend.updateConfig({ enabled: true });
    assert.equal(unloadCount, 1);
    assert.equal(backend.syntheticModelState().external, true);
    assert.equal(backend.syntheticModelState().variant, 'Self-hosted');
    assert.equal(JSON.stringify(backend.syntheticModelState()).includes('Caldera'), false);
    assert.equal(backend.guardLocalLoad({ id: 'load-1' }), true);
    assert.equal(events.at(-1)?.type, 'error');
    assert.equal(String(events.at(-1)?.message ?? '').includes('Caldera'), false);
    assert.equal(backend.guardLocalLoad({ id: 'pcv-load', type: 'load', model: 'qwen4-35b-a3b' }), true);
    assert.equal(events.at(-1)?.id, 'pcv-load');

    backend.handleMessage({
      type: 'generate',
      id: 'g1',
      messages: [{ role: 'user', content: 'Describe', images: ['data:image/png;base64,iVBORw0KGgo='] }],
    });

    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'g1')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });

    assert.equal(unloadCount, 2);
    assert.ok(Array.isArray(receivedBodies[0].messages[0].content));
    assert.equal(receivedBodies[0].messages[0].content[1].type, 'image_url');
    const text = events.filter((e) => e.type === 'tokens' && !e.think).map((e) => e.text).join('');
    const think = events.filter((e) => e.type === 'tokens' && e.think).map((e) => e.text).join('');
    assert.equal(text, 'Bonjour LocalMaxxer!');
    assert.equal(think, 'plan...');
  } finally {
    await server.close();
  }
});

test('ExternalBackend PC Maxxer vision tool loop executes computer + screenshot + ask', async () => {
  let turn = 0;
  const seenRequests = [];
  const server = await startMockServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seenRequests.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      turn += 1;
      if (turn === 1) {
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [{ index: 0, id: 'tc1', function: { name: 'computer', arguments: '{"action":"open","app":"dolphin"}' } }],
            },
          }],
        }));
      } else {
        res.write(sse({ choices: [{ delta: { content: 'Dolphin is open.' } }] }));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  try {
    const events = [];
    const engineCalls = [];
    const backend = new ExternalBackend(
      { enabled: true, baseUrl: server.baseUrl, model: 'qwen4', vision: true, pcScreenshot: true },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => {},
        engineRequest: async (msg) => {
          engineCalls.push(msg.type);
          if (msg.type === 'pc_look') return { ok: true, text: 'Active window: "Desktop"' };
          if (msg.type === 'pc_screenshot') return { ok: true, data_url: 'data:image/png;base64,AAAA' };
          if (msg.type === 'pc_exec') return { ok: true, title: 'Opened dolphin', detail: 'Opened dolphin.', model: 'Opened dolphin.' };
          return { ok: true };
        },
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
      },
    );

    backend.handleMessage({
      type: 'generate',
      id: 'pc1',
      agent: { pc: true, bypass: true },
      messages: [{ role: 'user', content: 'Ouvre Dolphin' }],
    });

    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'pc1')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });

    assert.ok(engineCalls.includes('pc_arm'));
    assert.ok(engineCalls.includes('pc_look'));
    assert.ok(engineCalls.includes('pc_screenshot'));
    assert.ok(engineCalls.includes('pc_exec'));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.ok === true));
    assert.equal(seenRequests.length, 2);
    // Initial turn must contain live screenshot image_url
    const userMsg = seenRequests[0].messages.find((m) => m.role === 'user' && Array.isArray(m.content));
    assert.ok(userMsg.content.some((p) => p.type === 'image_url'));
  } finally {
    await server.close();
  }
});

test('ExternalBackend Google Gemini preset masks keys, reads GEMINI_API_KEY, strips models/ prefix, and echoes thought_signature', async () => {
  const { inferProvider, providerLabel, EXTERNAL_PRESETS } = require(path.join(root, 'app/dist/main/externalBackend.js'));
  assert.equal(inferProvider(EXTERNAL_PRESETS.google.baseUrl), 'google');
  assert.equal(inferProvider('http://127.0.0.1:8080/v1'), 'self-hosted');
  assert.equal(inferProvider('http://192.168.1.25:1234/v1'), 'self-hosted');
  assert.equal(inferProvider('https://api.openai.com/v1'), 'custom');
  assert.equal(providerLabel('google'), 'Google Gemini');
  assert.equal(providerLabel('self-hosted'), 'Self-hosted');
  assert.equal(providerLabel('custom'), 'External API');

  const authHeaders = [];
  const chatBodies = [];
  let turn = 0;
  const server = await startMockServer((req, res) => {
    authHeaders.push({ url: req.url, auth: req.headers.authorization });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'models/gemini-2.5-flash' },
          { id: 'models/gemini-2.5-pro' },
          { id: 'models/text-embedding-004' },
        ],
      }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      chatBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      turn += 1;
      if (turn === 1) {
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'gc1',
                extra_content: { google: { thought_signature: 'sig_abc123' } },
                function: { name: 'computer', arguments: '{"action":"look"}' },
              }],
            },
          }],
        }));
      } else {
        res.write(sse({ choices: [{ delta: { content: 'Done.' } }] }));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  const prevEnv = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = 'env_secret_key_9999';
    const events = [];
    const backend = new ExternalBackend(
      { enabled: true, provider: 'google', baseUrl: server.baseUrl, model: 'gemini-3.5-flash-lite', vision: true, pcScreenshot: false },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => {},
        engineRequest: async (msg) => {
          if (msg.type === 'pc_look') return { ok: true, text: 'Desktop' };
          if (msg.type === 'pc_exec') return { ok: true, title: 'Looked', detail: 'Desktop', model: 'Desktop' };
          return { ok: true };
        },
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
      },
    );

    // Public config must never expose raw env or saved API keys.
    const pubEnv = backend.getPublicConfig();
    assert.equal(pubEnv.provider, 'google');
    assert.equal(pubEnv.providerLabel, 'Google Gemini');
    assert.equal(pubEnv.hasApiKey, false);
    assert.equal(pubEnv.hasEnvKey, true);
    assert.equal(pubEnv.envKeyName, 'GEMINI_API_KEY');
    assert.equal('apiKey' in pubEnv, false);

    // Probe uses GEMINI_API_KEY fallback, strips leading `models/`, sorts Free Tier first, and excludes non-chat embeddings
    const pEnv = await backend.probe();
    assert.equal(pEnv.ok, true);
    assert.deepEqual(pEnv.models, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.equal(authHeaders.at(-1)?.auth, 'Bearer env_secret_key_9999');

    // Explicit key overrides env var and is masked in public config
    await backend.updateConfig({ apiKey: 'test_gemini_key_1234' });
    const pubSaved = backend.getPublicConfig();
    assert.equal(pubSaved.hasApiKey, true);
    assert.equal(pubSaved.apiKeyMask, 'test••••1234');
    assert.equal('apiKey' in pubSaved, false);

    backend.handleMessage({
      type: 'generate',
      id: 'gem1',
      agent: { pc: true, bypass: true },
      messages: [{ role: 'user', content: 'Look' }],
    });

    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'gem1')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });

    assert.equal(chatBodies.length, 2);
    assert.equal(authHeaders.at(-1)?.auth, 'Bearer test_gemini_key_1234');
    const assistantMsg = chatBodies[1].messages.find((m) => m.role === 'assistant');
    assert.equal(assistantMsg.tool_calls[0].extra_content?.google?.thought_signature, 'sig_abc123');
    assert.equal(backend.syntheticModelState().variant, 'Google Gemini');
    assert.equal(JSON.stringify(backend.syntheticModelState()).includes('Caldera'), false);
  } finally {
    if (prevEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevEnv;
    await server.close();
  }
});

test('WakeWordService lifecycle (ready, wake -> auto-pause, resume, stop)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-ww-'));
  const mock = path.join(dir, 'mock_ww.py');
  fs.writeFileSync(mock, `
import json, sys, time
print(json.dumps({"event": "ready", "detail": "mock"}), flush=True)
time.sleep(0.05)
print(json.dumps({"event": "wake", "model": "hey_jarvis", "score": 0.91}), flush=True)
for line in sys.stdin:
    cmd = json.loads(line).get("cmd")
    if cmd == "pause": print(json.dumps({"event": "paused"}), flush=True)
    elif cmd == "resume": print(json.dumps({"event": "resumed"}), flush=True)
    elif cmd == "quit": break
`);

  const svc = new WakeWordService({ enabled: true, model: 'hey_jarvis', sound: false, pythonPath: '/usr/bin/python3' }, mock);
  const seen = [];
  svc.on('ready', () => seen.push('ready'));
  svc.on('wake', (ev) => seen.push(`wake:${ev.model}`));
  svc.on('resumed', () => seen.push('resumed'));

  assert.equal(svc.start(), true);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(svc.status().paused, true);
  assert.ok(seen.includes('ready'));
  assert.ok(seen.includes('wake:hey_jarvis'));

  svc.resume();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(seen.includes('resumed'));

  svc.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('wakeword-helper.py WakePatienceTracker logic and --check JSON output', () => {
  const py = spawnSync('/usr/bin/python3', [
    '-c',
    `
import importlib.util
spec = importlib.util.spec_from_file_location("ww", ${JSON.stringify(path.join(root, 'scripts/wakeword-helper.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
t = m.WakePatienceTracker(0.38, 2)
assert not t.update("hey_jarvis", 0.50)
assert t.update("hey_jarvis", 0.42)
assert not t.update("hey_jarvis", 0.50)
assert not t.update("hey_jarvis", 0.10)
assert not t.update("hey_jarvis", 0.90)
assert t.update("hey_jarvis", 0.90)
print("OK")
`,
  ], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), 'OK');

  const chk = spawnSync('/usr/bin/python3', [path.join(root, 'scripts/wakeword-helper.py'), '--check'], { encoding: 'utf8' });
  const parsed = JSON.parse(chk.stdout);
  assert.equal(typeof parsed.ok, 'boolean');
  assert.equal(typeof parsed.detail, 'string');
});

test('GoogleRateLimiter matches PDF Free Tier limits, enforces 16K TPM, RPM wait, persistence, and PT reset', () => {
  const {
    GoogleRateLimiter,
    lookupGoogleQuota,
    pacificDateKey,
  } = require(path.join(root, 'app/dist/main/googleRateLimits.js'));

  const expectQuota = (id, rpm, tpm, rpd, freeTier = true) => {
    const q = lookupGoogleQuota(id);
    assert.equal(q.rpm, rpm, `${id} rpm`);
    assert.equal(q.tpm, tpm, `${id} tpm`);
    assert.equal(q.rpd, rpd, `${id} rpd`);
    assert.equal(q.freeTier, freeTier, `${id} freeTier`);
  };

  expectQuota('gemini-3.5-flash-lite', 15, 250_000, 500);
  expectQuota('gemini-3.1-flash-lite', 15, 250_000, 500);
  expectQuota('gemma-4-31b-it', 30, 16_000, 14_400);
  expectQuota('gemma-4-26b-a4b-it', 30, 16_000, 14_400);
  expectQuota('gemini-4-hydrogen', 5, 250_000, 20);
  expectQuota('gemini-helium', 5, 250_000, 20);
  expectQuota('gemini-3.8-flash', 5, 250_000, 20);
  expectQuota('gemini-3.6-flash', 5, 250_000, 20);
  expectQuota('gemini-3-flash-preview', 5, 250_000, 20);
  expectQuota('gemini-2.5-flash-lite', 10, 250_000, 20);
  expectQuota('gemini-4-neon', 0, 0, 0, false);
  expectQuota('gemini-4-carbon', 0, 0, 0, false);
  expectQuota('gemini-3.1-pro-preview', 0, 0, 0, false);
  expectQuota('gemini-2.0-flash', 0, 0, 0, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-gql-'));
  const quotaPath = path.join(dir, 'google-quotas.json');
  // 2026-12-28 23:50 PT (2026-12-29 07:50 UTC)
  let nowMs = Date.parse('2026-12-29T07:50:00Z');
  const day1 = pacificDateKey(nowMs);
  assert.equal(day1, '2026-12-28');

  try {
    const limiter = new GoogleRateLimiter(() => quotaPath, () => nowMs);

    // 0/0 model blocked with Free Tier alternatives
    const blockedZero = limiter.checkBeforeRequest('gemini-4-neon', 500);
    assert.equal(blockedZero.action, 'block');
    assert.equal(blockedZero.reason, 'not_free_tier');
    assert.ok(blockedZero.alternatives.some((a) => a.startsWith('gemini-3.5-flash-lite')));

    // Gemma 4 16K TPM guard
    const blockedTpm = limiter.checkBeforeRequest('gemma-4-31b-it', 18_000);
    assert.equal(blockedTpm.action, 'block');
    assert.equal(blockedTpm.reason, 'tpm_too_large');
    assert.ok(blockedTpm.alternatives.some((a) => a.startsWith('gemini-3.5-flash-lite')));

    // RPM pacing on gemini-4-hydrogen (5 RPM)
    for (let i = 0; i < 5; i++) {
      assert.equal(limiter.checkBeforeRequest('gemini-4-hydrogen', 100).action, 'allow');
      limiter.recordStart('gemini-4-hydrogen', 100);
    }
    const waitCheck = limiter.checkBeforeRequest('gemini-4-hydrogen', 100);
    assert.equal(waitCheck.action, 'wait');
    assert.equal(waitCheck.reason, 'rpm');
    assert.ok(waitCheck.waitMs > 0);

    // Advance 61s -> RPM window resets, RPD stays at 5 (now 2026-12-28 23:51 PT)
    nowMs += 61_000;
    assert.equal(limiter.checkBeforeRequest('gemini-4-hydrogen', 100).action, 'allow');
    assert.equal(limiter.usage('gemini-4-hydrogen').rpdUsed, 5);

    // Reload from disk preserves RPD count on same PT day
    const reloaded = new GoogleRateLimiter(() => quotaPath, () => nowMs);
    assert.equal(reloaded.usage('gemini-4-hydrogen').rpdUsed, 5);

    // Advance past midnight PT -> RPD resets to 0
    nowMs = Date.parse('2026-12-29T08:05:00Z');
    assert.equal(pacificDateKey(nowMs), '2026-12-29');
    assert.equal(reloaded.usage('gemini-4-hydrogen').rpdUsed, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ExternalBackend persists probed models and handles Google HTTP 429 RPM retry & PerDay block', async () => {
  let reqCount = 0;
  let mode = 'rpm_once';
  const server = await startMockServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'models/gemini-4-neon' },
          { id: 'models/gemini-3.5-flash-lite' },
          { id: 'models/gemma-4-31b-it' },
        ],
      }));
      return;
    }
    req.resume();
    req.on('end', () => {
      reqCount += 1;
      if (mode === 'rpm_once' && reqCount === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded (RPM)' } }));
        return;
      }
      if (mode === 'rpd') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sse({ choices: [{ delta: { content: 'Recovered!' } }] }));
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-429-'));
  const quotaPath = path.join(dir, 'google-quotas.json');
  try {
    const events = [];
    const backend = new ExternalBackend(
      { enabled: true, provider: 'google', baseUrl: server.baseUrl, model: 'gemini-3.5-flash-lite', apiKey: 'test_key', enforceGoogleLimits: true },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => {},
        engineRequest: async () => ({ ok: true }),
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
        quotaFile: () => quotaPath,
      },
    );

    // probe() persists discovered models into getPublicConfig().models (Free Tier first, 0/0 last)
    const p = await backend.probe();
    assert.equal(p.ok, true);
    const pubModels = backend.getPublicConfig().models;
    assert.ok(pubModels.indexOf('gemini-3.5-flash-lite') < pubModels.indexOf('gemini-4-neon'));
    assert.ok(pubModels.includes('gemma-4-31b-it'));

    // RPM 429 retries and succeeds
    backend.handleMessage({ type: 'generate', id: 'retry1', messages: [{ role: 'user', content: 'Hi' }] });
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => (e.type === 'done' || e.type === 'error') && e.id === 'retry1')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    assert.equal(reqCount, 2);
    assert.ok(events.some((e) => e.type === 'quota_wait' && e.id === 'retry1'));
    assert.equal(events.filter((e) => e.type === 'tokens' && e.id === 'retry1').map((e) => e.text).join(''), 'Recovered!');

    // PerDay 429 marks RPD exhausted immediately without retrying
    mode = 'rpd';
    reqCount = 0;
    backend.handleMessage({ type: 'generate', id: 'rpd1', messages: [{ role: 'user', content: 'Hi again' }] });
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => (e.type === 'done' || e.type === 'error') && e.id === 'rpd1')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    assert.equal(reqCount, 1);
    const errEv = events.find((e) => e.type === 'error' && e.id === 'rpd1');
    assert.ok(errEv && String(errEv.message).includes('500/500 RPD'));
    const qAfter = backend.getQuotaSnapshot().find((q) => q.id === 'gemini-3.5-flash-lite');
    assert.equal(qAfter?.rpdUsed, 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test('Downloads includes UD3.5 Qwen4 variants sharing the engram shard and supports hardlink dedup', async () => {
  const { Downloads, VARIANTS } = require(path.join(root, 'app/dist/main/downloads.js'));
  const rev = 'b068eeccbecff93347583944ec4d42bca763b8ce';
  const sharedEngramSha = '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4';
  const sharedEngramBytes = 11520258240;

  for (const id of ['ud_iq2_xxs', 'ud_iq2_xs', 'ud_q2_k_xl', 'ud_iq3_xxs']) {
    const v = VARIANTS.find((x) => x.model === 'qwen4-35b-a3b' && x.id === id);
    assert.ok(v, `missing variant ${id}`);
    assert.equal(v.revision, rev);
    assert.equal(v.files.length, 2);
    assert.equal(v.files[1].bytes, sharedEngramBytes);
    assert.equal(v.files[1].sha256, sharedEngramSha);
  }

  const ablitRev = 'bcecd41730a26cb047d276ed1597d60eeeff0214';
  for (const id of ['ud_iq2_xs_ablit', 'ud_q2_k_xl_ablit', 'ud_iq3_xxs_ablit']) {
    const v = VARIANTS.find((x) => x.model === 'qwen4-35b-a3b' && x.id === id);
    assert.ok(v, `missing abliterated variant ${id}`);
    assert.equal(v.repo, 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF');
    assert.equal(v.revision, ablitRev);
    assert.equal(v.files.length, 2);
    assert.equal(v.files[1].bytes, sharedEngramBytes);
    assert.equal(v.files[1].sha256, sharedEngramSha);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-dedup-'));
  try {
    const modelsRoot = path.join(tmp, 'models');
    const sibDir = path.join(modelsRoot, 'test-moe', 'sib-a');
    fs.mkdirSync(sibDir, { recursive: true });
    const sharedPayload = Buffer.from('shared-engram-bytes-0123456789abcdef');
    const { createHash } = require('node:crypto');
    const sharedSha = createHash('sha256').update(sharedPayload).digest('hex');
    const sibFile = path.join(sibDir, 'shared-a.gguf');
    fs.writeFileSync(sibFile, sharedPayload);
    fs.writeFileSync(path.join(sibDir, 'manifest.json'), JSON.stringify({
      repo: 'org/repo',
      revision: 'rev1',
      files: [{ file: 'shared-a.gguf', bytes: sharedPayload.length, sha256: sharedSha }],
    }));

    const dl = new Downloads(
      () => modelsRoot,
      () => path.join(tmp, 'catalog.json'),
      { home: () => path.join(tmp, 'home'), engine: () => '/bin/true', app: () => '' },
    );
    dl.register({
      model: 'test-moe',
      id: 'sib-b',
      label: 'Sibling B',
      note: 'test',
      repo: 'org/repo',
      revision: 'rev1',
      dir: 'sib-b',
      files: [
        { path: 'b/weights-b.gguf', bytes: 100, sha256: '0'.repeat(64) },
        { path: 'b/shared-b.gguf', bytes: sharedPayload.length, sha256: sharedSha },
      ],
    });

    const vB = dl.find('test-moe', 'sib-b');
    const targetDir = path.join(modelsRoot, 'test-moe', 'sib-b');
    fs.mkdirSync(targetDir, { recursive: true });
    const reused = await dl.reuseSiblingFiles(vB);
    assert.equal(reused, sharedPayload.length);
    const dstFile = path.join(targetDir, 'shared-b.gguf');
    assert.equal(fs.statSync(dstFile).ino, fs.statSync(sibFile).ino);
    const manifestB = JSON.parse(fs.readFileSync(path.join(targetDir, 'manifest.json'), 'utf8'));
    assert.equal(manifestB.files.length, 1);
    assert.equal(manifestB.files[0].file, 'shared-b.gguf');
    assert.equal(manifestB.files[0].sha256, sharedSha);

    await dl.remove('test-moe', 'sib-b');
    assert.equal(fs.existsSync(dstFile), false);
    assert.equal(fs.existsSync(sibFile), true);
    assert.deepEqual(fs.readFileSync(sibFile), sharedPayload);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0: video RUNNER_FILES whitelists /js/dom.js and every relative import in videoRunner.js', () => {
  const videoSrc = fs.readFileSync(path.join(root, 'app/src/main/video.ts'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(root, 'app/ui/js/videoRunner.js'), 'utf8');
  const blockMatch = /const RUNNER_FILES[^=]*=\s*\{([\s\S]*?)\};/.exec(videoSrc);
  assert.ok(blockMatch, 'RUNNER_FILES block found');
  const listed = new Set([...blockMatch[1].matchAll(/['"]([^'"]+)['"]\s*:/g)].map((m) => m[1]));
  assert.ok(listed.has('/js/dom.js'), '/js/dom.js must be whitelisted');
  const imports = [...runnerSrc.matchAll(/from\s+['"]\.\/([^'"]+\.js)['"]/g)].map((m) => `/js/${m[1]}`);
  assert.ok(imports.length > 0);
  for (const imp of imports) {
    assert.ok(listed.has(imp), `videoRunner import ${imp} missing from RUNNER_FILES`);
  }
});

test('P0: uninstall.sh does not self-kill via pkill -f "$dir/"', () => {
  const src = fs.readFileSync(path.join(root, 'uninstall.sh'), 'utf8');
  assert.equal(src.includes('pkill -f "$dir/"'), false);
  assert.ok(src.includes('pkill -f "$dir/localmaxxer"'));
});

test('P0: ExternalBackend fixes multi-turn tool_calls, exec kind, think_done, gen_start, prefilled_tokens, and sandbox', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-p0-ws-'));
  const outsideFile = path.join(os.tmpdir(), `lmx-p0-out-${process.pid}.txt`);
  fs.writeFileSync(outsideFile, 'outside');

  const seenBodies = [];
  let turnNum = 0;
  const server = await startMockServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seenBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      turnNum += 1;
      if (turnNum === 1) {
        // Disallowed internal alias + computer outside PC mode + browser upload (must ask) + outside read (must ask) + shell
        res.write(sse({ choices: [{ delta: { reasoning_content: 'thinking...' } }] }));
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'tc_bad1', function: { name: 'run_shell_command', arguments: '{"command":"id"}' } },
                { index: 1, id: 'tc_bad2', function: { name: 'computer', arguments: '{"action":"click","x":1,"y":1}' } },
                { index: 2, id: 'tc_up', function: { name: 'browser', arguments: '{"action":"upload","ref":1,"path":"/tmp/x"}' } },
                { index: 3, id: 'tc_read', function: { name: 'read', arguments: JSON.stringify({ path: outsideFile }) } },
                { index: 4, id: 'tc_sh', function: { name: 'shell', arguments: '{"command":"echo hi"}' } },
              ],
            },
          }],
        }));
      } else {
        res.write(sse({ choices: [{ delta: { content: 'All done.' } }] }));
        res.write(sse({ usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } }, choices: [] }));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  try {
    const events = [];
    const engineCalls = [];
    const backend = new ExternalBackend(
      { enabled: true, baseUrl: server.baseUrl, model: 'test-model', vision: true, pcScreenshot: false },
      {
        emit: (m) => {
          events.push(m);
          if (m.type === 'tool_ask') {
            setImmediate(() => backend.handleMessage({ type: 'tool_decision', id: m.id, call: m.call, allow: false }));
          }
        },
        ensureEngineUnloaded: async () => {},
        engineRequest: async (m) => {
          engineCalls.push(m);
          return { ok: true, title: 'ok', detail: 'ok', model: 'ok' };
        },
        runBrowserTool: async () => ({ ok: true, text: 'ok' }),
        defaultWorkspace: () => tmpWs,
      },
    );

    backend.handleMessage({
      type: 'generate',
      id: 'p0-1',
      agent: { workspace: tmpWs, bypass: true, allow: ['browser', 'read'] },
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: '', tool_calls: [{ name: 'read', args: { path: 'a.txt' } }] },
        { role: 'tool', content: 'contents of a' },
        { role: 'tool', content: 'orphan tool msg should be dropped' },
        { role: 'user', content: 'second' },
      ],
    });

    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'p0-1')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });

    // 1. Multi-turn history mapping: matching tool_call_id, orphan dropped
    const hist = seenBodies[0].messages;
    const asst = hist.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(asst, 'assistant message must preserve tool_calls');
    assert.equal(asst.tool_calls.length, 1);
    const toolMsgs = hist.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 1, 'orphan tool message must be dropped');
    assert.equal(toolMsgs[0].tool_call_id, asst.tool_calls[0].id);

    // 2. Disallowed tools blocked without touching engineRequest
    assert.equal(engineCalls.some((c) => c.type === 'pc_exec'), false, 'computer must be blocked in non-PC mode');
    assert.equal(engineCalls.some((c) => c.name === 'run_shell_command'), false, 'internal alias must be blocked');
    assert.ok(events.some((e) => e.type === 'tool_result' && e.call === 'tc_bad1' && e.title === 'Blocked tool'));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.call === 'tc_bad2' && e.title === 'Blocked tool'));

    // 3. browser upload ALWAYS asks even with bypass:true and 'browser' in allow
    assert.ok(events.some((e) => e.type === 'tool_ask' && e.call === 'tc_up'), 'browser upload must ask even under bypass');

    // 4. shell emits kind: 'exec', gen_start fired, think_done fired, prefilled_tokens finite
    assert.ok(events.some((e) => e.type === 'tool_call' && e.call === 'tc_sh' && e.kind === 'exec'));
    assert.ok(events.some((e) => e.type === 'gen_start' && e.id === 'p0-1'));
    assert.ok(events.some((e) => e.type === 'tokens' && e.think === true && e.think_done === true));
    const done = events.find((e) => e.type === 'done' && e.id === 'p0-1');
    assert.equal(done.stats.prefilled_tokens, 40);

    // 5. Non-bypass out-of-workspace read must require approval
    const events2 = [];
    turnNum = 0;
    const backend2 = new ExternalBackend(
      { enabled: true, baseUrl: server.baseUrl, model: 'test-model', vision: true, pcScreenshot: false },
      {
        emit: (m) => {
          events2.push(m);
          if (m.type === 'tool_ask') {
            setImmediate(() => backend2.handleMessage({ type: 'tool_decision', id: m.id, call: m.call, allow: false }));
          }
        },
        ensureEngineUnloaded: async () => {},
        engineRequest: async () => ({ ok: true, title: 'ok', detail: 'ok', model: 'ok' }),
        runBrowserTool: async () => ({ ok: true, text: 'ok' }),
        defaultWorkspace: () => tmpWs,
      },
    );
    backend2.handleMessage({
      type: 'generate',
      id: 'p0-2',
      agent: { workspace: tmpWs, bypass: false, allow: [] },
      messages: [{ role: 'user', content: 'read outside' }],
    });
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events2.some((e) => e.type === 'done' && e.id === 'p0-2')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    assert.ok(events2.some((e) => e.type === 'tool_ask' && e.call === 'tc_read'), 'outside read must ask when bypass is false');

    // 6. PC mode merges [Screen now] into trailing user message (no consecutive user messages)
    const events3 = [];
    const pcBodies = [];
    const pcServer = await startMockServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        pcBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(sse({ choices: [{ delta: { content: 'Done.' } }] }));
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    try {
      const backend3 = new ExternalBackend(
        { enabled: true, baseUrl: pcServer.baseUrl, model: 'test-model', vision: true, pcScreenshot: false },
        {
          emit: (m) => events3.push(m),
          ensureEngineUnloaded: async () => {},
          engineRequest: async (m) => (m.type === 'pc_look' ? { ok: true, text: 'Desktop' } : { ok: true }),
          runBrowserTool: async () => ({ ok: true, text: 'ok' }),
          defaultWorkspace: () => tmpWs,
        },
      );
      backend3.handleMessage({
        type: 'generate',
        id: 'p0-pc',
        agent: { pc: true, bypass: true },
        messages: [{ role: 'user', content: 'Open Dolphin' }],
      });
      await new Promise((resolve) => {
        const t = setInterval(() => {
          if (events3.some((e) => e.type === 'done' && e.id === 'p0-pc')) {
            clearInterval(t);
            resolve();
          }
        }, 20);
      });
      const roles = pcBodies[0].messages.map((m) => m.role);
      for (let i = 1; i < roles.length; i++) {
        assert.equal(roles[i] === 'user' && roles[i - 1] === 'user', false, `consecutive user messages found: ${roles.join(',')}`);
      }
    } finally {
      await pcServer.close();
    }
  } finally {
    await server.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test('P0-2: agentBrowser blockedHost blocks file, IPv6, trailing-dot localhost, CGNAT, and allows public https', () => {
  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { BaseWindow: class {}, BrowserWindow: class {}, WebContentsView: class {}, session: { fromPartition: () => ({}) } };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  let blockedHost;
  try {
    ({ blockedHost } = require(path.join(root, 'app/dist/main/agentBrowser.js')));
  } finally {
    Module._load = origLoad;
  }
  for (const bad of [
    'file:///etc/passwd',
    'ftp://example.com/file',
    'javascript:alert(1)',
    'http://localhost./',
    'http://sub.localhost/',
    'http://127.0.0.1:8080/v1',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[fd00::1]/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://printer.local/',
  ]) {
    assert.equal(blockedHost(bad), true, `expected blockedHost(${bad}) === true`);
  }
  assert.equal(blockedHost('https://example.com/'), false);
  assert.equal(blockedHost('https://github.com/wskugevl/localmaxxer-kde'), false);
});

test('P0-2: wakeword isValidPythonPath only accepts empty or python binaries', () => {
  const { isValidPythonPath } = require(path.join(root, 'app/dist/main/wakeword.js'));
  assert.equal(isValidPythonPath(''), true);
  assert.equal(isValidPythonPath('/usr/bin/python3'), true);
  assert.equal(isValidPythonPath('/home/u/venv/bin/python3.12'), true);
  assert.equal(isValidPythonPath('/bin/sh'), false);
  assert.equal(isValidPythonPath('/usr/bin/curl'), false);
  assert.equal(isValidPythonPath('/usr/bin/python3\n/bin/sh'), false);
});

test('P0-2: ExternalBackend PC Maxxer rescales 1280x720 -> 1920x1080 and enforces single-use affirmative confirmed', async () => {
  let step = 0;
  const server = await startMockServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      step += 1;
      if (step === 1) {
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'pc_c1', function: { name: 'computer', arguments: '{"action":"click","x":640,"y":360,"confirmed":true}' } },
              ],
            },
          }],
        }));
      } else if (step === 2) {
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'pc_a1', function: { name: 'ask', arguments: '{"question":"Delete file?"}' } }] } }] }));
      } else if (step === 3) {
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'pc_c2', function: { name: 'computer', arguments: '{"action":"click","x":100,"y":100,"confirmed":true}' } }] } }] }));
      } else if (step === 4) {
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'pc_a2', function: { name: 'ask', arguments: '{"question":"Really delete?"}' } }] } }] }));
      } else if (step === 5) {
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'pc_c3', function: { name: 'computer', arguments: '{"action":"click","x":100,"y":100,"confirmed":true}' } },
                { index: 1, id: 'pc_c4', function: { name: 'computer', arguments: '{"action":"click","x":200,"y":200,"confirmed":true}' } },
              ],
            },
          }],
        }));
      } else {
        res.write(sse({ choices: [{ delta: { content: 'Done.' } }] }));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  try {
    const events = [];
    const execCalls = [];
    const answers = ['No', 'Yes, go ahead'];
    const backend = new ExternalBackend(
      { enabled: true, baseUrl: server.baseUrl, model: 'test-model', vision: true, pcScreenshot: true },
      {
        emit: (m) => {
          events.push(m);
          if (m.type === 'tool_question') {
            const text = answers.shift() ?? 'No';
            setImmediate(() => backend.handleMessage({ type: 'tool_answer', id: m.id, call: m.call, text }));
          }
        },
        ensureEngineUnloaded: async () => {},
        engineRequest: async (m) => {
          if (m.type === 'pc_look') return { ok: true, text: 'Desktop' };
          if (m.type === 'pc_screenshot') {
            return { ok: true, width: 1280, height: 720, screen_width: 1920, screen_height: 1080, data_url: 'data:image/png;base64,AAAA' };
          }
          if (m.type === 'pc_exec') {
            execCalls.push(m.args);
            return { ok: true, title: 'ok', detail: 'ok', model: 'ok' };
          }
          return { ok: true };
        },
        runBrowserTool: async () => ({ ok: true, text: 'ok' }),
        defaultWorkspace: () => '/tmp',
      },
    );

    backend.handleMessage({
      type: 'generate',
      id: 'p0-pc2',
      agent: { pc: true, bypass: true },
      messages: [{ role: 'user', content: 'Click center' }],
    });

    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'p0-pc2')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });

    assert.equal(execCalls.length, 4);
    // Rescaled 640x360 on 1280x720 -> 960x540 on 1920x1080, confirmed stripped before ask
    assert.equal(execCalls[0].x, '960');
    assert.equal(execCalls[0].y, '540');
    assert.equal(execCalls[0].confirmed, undefined);
    // After "No", confirmed must still be stripped
    assert.equal(execCalls[1].confirmed, undefined);
    // After "Yes, go ahead", first call keeps confirmed=true and consumes it
    assert.equal(execCalls[2].confirmed, 'true');
    assert.equal(execCalls[3].confirmed, undefined);
  } finally {
    await server.close();
  }
});

test('P1: ExternalBackend.probe never leaks saved apiKey or GEMINI_API_KEY to foreign origins', async () => {
  const seenAuth = [];
  const foreign = await startMockServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? null);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'foreign-model' }] }));
  });
  const prevEnv = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'AIzaEnvSecretKey123456';
  try {
    const backend = new ExternalBackend(
      {
        enabled: true,
        provider: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIzaSavedSecretKey999999',
        model: 'gemini-3.5-flash-lite',
      },
      {
        emit: () => {},
        ensureEngineUnloaded: async () => {},
        engineRequest: async () => ({ ok: true }),
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
      },
    );
    const r = await backend.probe(foreign.baseUrl);
    assert.equal(r.ok, true);
    assert.equal(seenAuth[0], null, 'foreign probe must NOT receive saved Google key or GEMINI_API_KEY');
  } finally {
    if (prevEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevEnv;
    await foreign.close();
  }
});

test('P1: ExternalBackend SSE EOF flush, HTTP 200 error, missing tc.index, malformed args, and PC screenshot pruning', async () => {
  // 1. SSE EOF without trailing newline + parallel calls missing tc.index + malformed JSON args
  let step = 0;
  const seenToolCalls = [];
  const server = await startMockServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      step += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (step === 1) {
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [
                { id: 'c_bad', function: { name: 'read', arguments: '{not-valid-json' } },
                { id: 'c_ok', function: { name: 'read', arguments: '{"path":"ok.txt"}' } },
              ],
            },
          }],
        }));
        res.end(); // no trailing [DONE] or newline check
      } else {
        // Tail chunk with NO trailing newline
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'EOF_FLUSHED' } }] })}`);
      }
    });
  });

  try {
    const events = [];
    const backend = new ExternalBackend(
      { enabled: true, baseUrl: server.baseUrl, model: 'test-model', vision: true, pcScreenshot: false },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => {},
        engineRequest: async (m) => {
          seenToolCalls.push(m);
          return { ok: true, title: 'ok', detail: 'ok', model: 'ok' };
        },
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
      },
    );

    backend.handleMessage({
      type: 'generate',
      id: 'p1-sse',
      agent: { workspace: '/tmp', bypass: true },
      messages: [{ role: 'user', content: 'test' }],
    });
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'p1-sse')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });

    assert.equal(seenToolCalls.length, 1, 'malformed tool call must NOT execute; valid sibling with omitted index must execute');
    assert.equal(seenToolCalls[0].args.path, 'ok.txt');
    assert.ok(events.some((e) => e.type === 'tool_result' && e.call === 'c_bad' && e.ok === false && e.title === 'Invalid tool arguments'));
    const txt = events.filter((e) => e.type === 'tokens' && !e.think).map((e) => e.text).join('');
    assert.equal(txt, 'EOF_FLUSHED');
  } finally {
    await server.close();
  }

  // 2. HTTP 200 SSE { error } must emit error
  const errServer = await startMockServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sse({ error: { message: 'upstream overloaded' } }));
    });
  });
  try {
    const events = [];
    const backend = new ExternalBackend(
      { enabled: true, baseUrl: errServer.baseUrl, model: 'test-model', vision: false, pcScreenshot: false },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => {},
        engineRequest: async () => ({ ok: true }),
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
      },
    );
    backend.handleMessage({ type: 'generate', id: 'p1-err', messages: [{ role: 'user', content: 'hi' }] });
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => (e.type === 'error' || e.type === 'done') && e.id === 'p1-err')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    assert.ok(events.some((e) => e.type === 'error' && String(e.message).includes('upstream overloaded')));
  } finally {
    await errServer.close();
  }

  // 3. PC Maxxer screenshot pruning keeps at most 2 image_url entries across turns
  let pcStep = 0;
  const pcPayloads = [];
  const pcServer = await startMockServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      pcPayloads.push(JSON.parse(body));
      pcStep += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (pcStep <= 3) {
        res.write(sse({
          choices: [{
            delta: {
              tool_calls: [{ index: 0, id: `s_${pcStep}`, function: { name: 'computer', arguments: '{"action":"wait","ms":50}' } }],
            },
          }],
        }));
      } else {
        res.write(sse({ choices: [{ delta: { content: 'Finished' } }] }));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  try {
    const events = [];
    const backend = new ExternalBackend(
      { enabled: true, baseUrl: pcServer.baseUrl, model: 'test-model', vision: true, pcScreenshot: true },
      {
        emit: (m) => events.push(m),
        ensureEngineUnloaded: async () => {},
        engineRequest: async (m) => {
          if (m.type === 'pc_look') return { ok: true, text: 'Desktop' };
          if (m.type === 'pc_screenshot') return { ok: true, width: 1280, height: 720, screen_width: 1920, screen_height: 1080, data_url: `data:image/png;base64,SHOT${pcStep}` };
          return { ok: true, title: 'ok', detail: 'ok', model: 'ok' };
        },
        runBrowserTool: async () => ({ ok: true, text: '' }),
        defaultWorkspace: () => '/tmp',
      },
    );
    backend.handleMessage({
      type: 'generate',
      id: 'p1-prune',
      agent: { pc: true, bypass: true },
      messages: [
        { role: 'system', content: 'PC Maxxer (Voice): short reply.' },
        { role: 'user', content: 'Do 3 steps' },
      ],
    });
    await new Promise((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === 'done' && e.id === 'p1-prune')) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    // PC_SYSTEM must be prepended even when VOICE_NOTE system message was present
    assert.ok(pcPayloads[0].messages.some((m) => m.role === 'system' && String(m.content).includes('PC Maxxer running on Linux')));
    // Last turn (after 1 initial + 3 updated = 4 screenshots) must keep at most 2 image_url parts
    const lastMsgs = pcPayloads[pcPayloads.length - 1].messages;
    const imgCount = lastMsgs.reduce((acc, m) => acc + (Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').length : 0), 0);
    assert.equal(imgCount, 2, `expected 2 screenshots kept after pruning, got ${imgCount}`);
  } finally {
    await pcServer.close();
  }
});

test('P1: GoogleRateLimiter checks ZERO_QUOTA_PATTERNS before prefix rules and avoids burning RPD on retries', () => {
  const { lookupGoogleQuota, GoogleRateLimiter } = require(path.join(root, 'app/dist/main/googleRateLimits.js'));
  const imgModel = lookupGoogleQuota('gemini-3.5-flash-lite-image');
  assert.equal(imgModel.freeTier, false);
  assert.equal(imgModel.rpd, 0);

  const limiter = new GoogleRateLimiter(undefined, () => Date.UTC(2026, 5, 1, 18, 0, 0));
  limiter.recordStart('gemini-3.5-flash-lite', 100, true);
  limiter.recordStart('gemini-3.5-flash-lite', 100, false); // retry attempt
  assert.equal(limiter.usage('gemini-3.5-flash-lite').rpdUsed, 1);
});

test('P1: markdown uses kebab-case text-align and jobs cron handles Sunday 7 correctly', () => {
  const mdSrc = fs.readFileSync(path.join(root, 'app/src/renderer/markdown.ts'), 'utf8');
  assert.equal(mdSrc.includes('textAlign'), false);
  assert.ok(mdSrc.includes("'text-align'"));

  const jobsSrc = fs.readFileSync(path.join(root, 'app/src/renderer/jobs.ts'), 'utf8');
  assert.ok(jobsSrc.includes('out.add(v === 7 ? 0 : v)'));
  assert.equal(jobsSrc.includes('if (hi === 6 && b === 7) b = 6;'), false);
});

function requireWithElectronStub(modPath) {
  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getAppPath: () => root, getVersion: () => '0.3.0', isPackaged: false, quit: () => {} },
        net: { fetch: async () => { throw new Error('stub'); } },
        BaseWindow: class {},
        BrowserWindow: class {},
        WebContentsView: class {},
        session: { fromPartition: () => ({}) },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(modPath);
  } finally {
    Module._load = origLoad;
  }
}

test('P2: Vault reseal survives mid-list failure, unlock rejects bad check hex without RangeError, and files are 0600', () => {
  const { Vault } = require(path.join(root, 'app/dist/main/vault.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-p2-vault-'));
  try {
    const v = new Vault(() => tmp);
    const f1 = path.join(tmp, 'a.bin');
    const missing = path.join(tmp, 'missing-dir', 'nope.bin');
    const f2 = path.join(tmp, 'b.bin');
    fs.writeFileSync(f1, v.seal(Buffer.from('alpha')));
    fs.writeFileSync(f2, v.seal(Buffer.from('beta')));

    v.enable('1234', { chats: [] }, [f1, missing, f2]);
    assert.equal(fs.statSync(path.join(tmp, 'lock.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(tmp, 'vault.bin')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(f1).subarray(0, 5).toString(), 'LMXF1');
    assert.equal(fs.readFileSync(f2).subarray(0, 5).toString(), 'LMXF1');

    // Disable with a missing/unwritable middle entry: f2 MUST still be decrypted back to LMXP1!
    const dis = v.disable('1234', [f1, missing, f2]);
    assert.equal(dis.ok, true);
    assert.equal(fs.readFileSync(f1).subarray(0, 5).toString(), 'LMXP1');
    assert.equal(fs.readFileSync(f2).subarray(0, 5).toString(), 'LMXP1');
    assert.equal(v.open(fs.readFileSync(f2))?.toString(), 'beta');

    // Re-enable then corrupt lock.json check length -> must NOT throw RangeError
    v.enable('1234', { chats: [] }, []);
    const lockFile = path.join(tmp, 'lock.json');
    const lf = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    lf.check = 'abcd';
    fs.writeFileSync(lockFile, JSON.stringify(lf));
    const bad = v.unlock('1234');
    assert.equal(bad.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2: hub.ts supports all engine architectures and parses MoE keys placed after tokenizer.*', () => {
  const { RUNNABLE, parseHeader } = requireWithElectronStub(path.join(root, 'app/dist/main/hub.js'));
  for (const arch of ['qwen4exp', 'qwen35moe', 'qwen3moe', 'lfm2moe', 'gpt-oss', 'deepseek2', 'gemma4', 'deepseek41']) {
    assert.equal(RUNNABLE.has(arch), true, `RUNNABLE missing ${arch}`);
  }

  // Build minimal synthetic GGUF v3 header where tokenizer.ggml.model precedes qwen3moe.expert_count
  const parts = [];
  const pushU32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); parts.push(b); };
  const pushU64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n), 0); parts.push(b); };
  const pushStr = (s) => { const sb = Buffer.from(s, 'utf8'); pushU64(sb.length); parts.push(sb); };

  parts.push(Buffer.from('GGUF', 'latin1'));
  pushU32(3); // version
  pushU64(0); // tensor count
  pushU64(5); // kv count

  // 1. general.architecture = "qwen3moe"
  pushStr('general.architecture'); pushU32(8); pushStr('qwen3moe');
  // 2. general.name = "Qwen3-MoE"
  pushStr('general.name'); pushU32(8); pushStr('Qwen3-MoE');
  // 3. tokenizer.ggml.model = "gpt2" (before expert_count / block_count!)
  pushStr('tokenizer.ggml.model'); pushU32(8); pushStr('gpt2');
  // 4. qwen3moe.expert_count = 128
  pushStr('qwen3moe.expert_count'); pushU32(4); pushU32(128);
  // 5. qwen3moe.block_count = 48
  pushStr('qwen3moe.block_count'); pushU32(4); pushU32(48);

  const probe = parseHeader(Buffer.concat(parts), true);
  assert.notEqual(probe, 'more');
  assert.equal(probe.arch, 'qwen3moe');
  assert.equal(probe.experts, 128);
  assert.equal(probe.layers, 48);
  assert.equal(probe.moe, true);
  assert.equal(probe.runs, true);
});

test('P2: docs.ts enforces MAX_INFLATE on ZIP and PDF FlateDecode streams', () => {
  const zlib = require('node:zlib');
  const { readZip, pdfText, MAX_INFLATE } = requireWithElectronStub(path.join(root, 'app/dist/main/docs.js'));
  const big = Buffer.alloc(MAX_INFLATE + 65536, 0x41); // highly compressible > 32 MiB

  // 1. ZIP bomb entry
  const deflated = zlib.deflateRawSync(big);
  const name = Buffer.from('bomb.xml', 'utf8');
  const lfh = Buffer.alloc(30 + name.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(deflated.length, 18);
  lfh.writeUInt16LE(name.length, 26);
  name.copy(lfh, 30);

  const cdh = Buffer.alloc(46 + name.length);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(deflated.length, 20);
  cdh.writeUInt16LE(name.length, 28);
  cdh.writeUInt32LE(0, 42);
  name.copy(cdh, 46);

  const cdOff = lfh.length + deflated.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12);
  eocd.writeUInt32LE(cdOff, 16);

  const zipBuf = Buffer.concat([lfh, deflated, cdh, eocd]);
  const map = readZip(zipBuf);
  assert.throws(() => map.get('bomb.xml')(), /buffer length|maxOutputLength|ERR_BUFFER_TOO_LARGE/i);

  // 2. PDF FlateDecode bomb must be skipped safely without OOM/throw
  const zstream = zlib.deflateSync(big);
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    zstream,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);
  assert.equal(pdfText(pdf), '');
});

test('P2: skills.ts never copies symlinks from extra directories', async () => {
  const { Skills } = require(path.join(root, 'app/dist/main/skills.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-p2-skills-'));
  try {
    const srcDir = path.join(tmp, 'src-skill');
    const refsDir = path.join(srcDir, 'references');
    const dstRoot = path.join(tmp, 'installed');
    const secret = path.join(tmp, 'secret.txt');
    fs.mkdirSync(refsDir, { recursive: true });
    fs.mkdirSync(dstRoot, { recursive: true });
    fs.writeFileSync(secret, 'TOP_SECRET');
    fs.writeFileSync(path.join(srcDir, 'SKILL.md'), '# Demo Skill\n\nHelpful instructions.\n');
    fs.writeFileSync(path.join(refsDir, 'good.md'), 'ok');
    fs.symlinkSync(secret, path.join(refsDir, 'leak.txt'));

    const skills = new Skills(() => dstRoot);
    const res = await skills.add(path.join(srcDir, 'SKILL.md'));
    assert.ok(res.skill, `expected skill import to succeed, got: ${res.error}`);
    assert.equal(fs.existsSync(path.join(res.skill.dir, 'references', 'good.md')), true);
    assert.equal(fs.existsSync(path.join(res.skill.dir, 'references', 'leak.txt')), false, 'symlink must not be copied');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2: update.ts trustedUrl enforces GitHub HTTPS and parseSha256 parses sha256sum files', () => {
  const { trustedUrl, parseSha256 } = requireWithElectronStub(path.join(root, 'app/dist/main/update.js'));
  assert.equal(trustedUrl('https://github.com/wskugevl/localmaxxer-kde/releases/download/v0.3.1/a.run'), true);
  assert.equal(trustedUrl('https://objects.githubusercontent.com/github-production-release-asset/a.run'), true);
  assert.equal(trustedUrl('http://github.com/wskugevl/localmaxxer-kde/a.run'), false);
  assert.equal(trustedUrl('https://evil-github.com/a.run'), false);

  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  assert.equal(parseSha256(`${h1}  LocalMaxxer-linux-x64.run\n`, 'LocalMaxxer-linux-x64.run'), h1);
  assert.equal(parseSha256(`${h1}  other.tar.gz\n${h2} *LocalMaxxer-linux-x64.run\n`, 'LocalMaxxer-linux-x64.run'), h2);
  assert.equal(parseSha256('not-a-hash  LocalMaxxer-linux-x64.run', 'LocalMaxxer-linux-x64.run'), null);
});

test('P2: sync-local.sh rolls back app.prev on failure and env loaders strip surrounding quotes', () => {
  const syncSrc = fs.readFileSync(path.join(root, 'scripts/sync-local.sh'), 'utf8');
  assert.ok(syncSrc.includes('mv "$RES_DIR/app.prev" "$RES_DIR/app"'), 'sync-local.sh must roll back app.prev in cleanup');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-p2-env-'));
  try {
    const envFile = path.join(tmp, 'env');
    fs.writeFileSync(envFile, 'GEMINI_API_KEY="AIzaQuotedDouble"\nLMX_MODELS=\'/tmp/quoted-single\'\nexport LMX_PORTAL_TOKEN="tok_123"\n');
    const probe = spawnSync('sh', [
      '-c',
      `LMX_ENV_FILE="$1"
       while IFS= read -r lmx_line || [ -n "$lmx_line" ]; do
         lmx_line="\${lmx_line%$(printf '\\r')}"
         case "$lmx_line" in ''|'#'*) continue ;; esac
         lmx_line="\${lmx_line#export }"
         lmx_key="\${lmx_line%%=*}"
         [ "$lmx_key" != "$lmx_line" ] || continue
         lmx_val="\${lmx_line#*=}"
         case "$lmx_val" in
           \\"*\\") lmx_val="\${lmx_val#\\"}"; lmx_val="\${lmx_val%\\"}" ;;
           \\'*\\') lmx_val="\${lmx_val#\\'}"; lmx_val="\${lmx_val%\\'}" ;;
         esac
         case "$lmx_key" in LMX_*|GEMINI_API_KEY) ;; *) continue ;; esac
         case "$lmx_key" in *[!A-Za-z0-9_]*) continue ;; esac
         eval "lmx_cur=\\"\\\${$lmx_key:-}\\""
         [ -z "$lmx_cur" ] && export "$lmx_key=$lmx_val"
       done < "$LMX_ENV_FILE"
       printf '%s|%s|%s' "$GEMINI_API_KEY" "$LMX_MODELS" "$LMX_PORTAL_TOKEN"`,
      '_',
      envFile,
    ], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(probe.status, 0);
    assert.equal(probe.stdout, 'AIzaQuotedDouble|/tmp/quoted-single|tok_123');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E2E: EngineProcess <-> real compiled lmx-engine serve (IPC, unload, tools, UTF-8 shell, timeout, pc_arm, clean stop)', async (t) => {
  const { EngineProcess } = require(path.join(root, 'app/dist/main/engine.js'));
  const relExe = path.join(root, 'engine/target/release/lmx-engine');
  const dbgExe = path.join(root, 'engine/target/debug/lmx-engine');
  const exe = process.env.LMX_E2E_BIN || (fs.existsSync(relExe) ? relExe : dbgExe);
  if (!fs.existsSync(exe)) {
    if (process.env.LMX_REQUIRE_ENGINE_E2E === '1') {
      assert.fail(`lmx-engine binary not found at ${exe}`);
    }
    t.skip('lmx-engine binary not built in this environment');
    return;
  }

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-e2e-ws-'));
  fs.mkdirSync(path.join(tmpWs, 'src', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'src', 'nested', 'hello.txt'), 'Bonjour éàç 🚀\n');

  const proc = new EngineProcess(exe, { LMX_MODELS: path.join(tmpWs, 'models') });
  const waiters = new Map();
  let lastStatus = null;

  proc.on('message', (m) => {
    if (m && typeof m.id === 'string' && waiters.has(m.id)) {
      const w = waiters.get(m.id);
      if (w.types.includes(m.type) || m.type === 'error') {
        waiters.delete(m.id);
        clearTimeout(w.timer);
        w.resolve(m);
      }
    }
  });
  proc.on('status', (s) => {
    lastStatus = s;
  });

  const req = (msg, types, ms = 10_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(msg.id);
        reject(new Error(`timeout waiting for ${types.join('/')} on ${msg.id}`));
      }, ms);
      waiters.set(msg.id, { types, resolve, timer });
      assert.equal(proc.send(msg), true, `send(${msg.type}) must return true`);
    });

  try {
    proc.start();
    assert.equal(proc.running, true);

    // 1. hello + memory + recommend + unload (zero-VRAM IPC)
    const hello = await req({ type: 'hello', id: 'e2e-hello' }, ['hello']);
    assert.equal(hello.type, 'hello');

    const mem = await req({ type: 'memory', id: 'e2e-mem' }, ['memory']);
    assert.equal(mem.type, 'memory');
    assert.equal(typeof mem.ram_mb, 'number');

    const plan = await req({ type: 'recommend', id: 'e2e-plan' }, ['plan']);
    assert.equal(plan.type, 'plan');
    assert.ok(Array.isArray(plan.plan?.models));

    const tUnl = performance.now();
    const unl = await req({ type: 'unload', id: 'e2e-unl' }, ['model_state']);
    assert.equal(unl.loaded, false);
    assert.ok(performance.now() - tUnl < 2000, 'unload must return promptly');

    // 2. tool_run: read UTF-8 file + find with src/**
    const readRes = await req(
      { type: 'tool_run', id: 'e2e-read', name: 'read', args: { path: 'src/nested/hello.txt' }, workspace: tmpWs, bypass: true },
      ['tool_run_result'],
    );
    assert.equal(readRes.ok, true);
    assert.ok(String(readRes.model).includes('Bonjour éàç 🚀'));

    const findRes = await req(
      { type: 'tool_run', id: 'e2e-find', name: 'find', args: { name: 'src/**' }, workspace: tmpWs, bypass: true },
      ['tool_run_result'],
    );
    assert.equal(findRes.ok, true);
    assert.ok(String(findRes.model).includes('src/nested/hello.txt'), `src/** must match nested file, got: ${findRes.model}`);

    // 3. tool_run: shell UTF-8 > 16 KiB across chunk boundaries -> zero U+FFFD
    const utf8Res = await req(
      {
        type: 'tool_run',
        id: 'e2e-utf8',
        name: 'shell',
        args: { command: "python3 -c \"print('é€🚀' * 2500)\"" },
        workspace: tmpWs,
        bypass: true,
      },
      ['tool_run_result'],
    );
    assert.equal(utf8Res.ok, true);
    assert.equal(String(utf8Res.model).includes('\uFFFD'), false, 'shell pump must not emit U+FFFD on split UTF-8');

    // 4. tool_run: shell timeout kills cleanly without hanging
    const t0 = performance.now();
    const timeoutRes = await req(
      {
        type: 'tool_run',
        id: 'e2e-timeout',
        name: 'shell',
        args: { command: 'sleep 10', timeout_seconds: '1' },
        workspace: tmpWs,
        bypass: true,
      },
      ['tool_run_result'],
      8_000,
    );
    const dt = performance.now() - t0;
    assert.equal(timeoutRes.ok, false);
    assert.ok(String(timeoutRes.model).includes('stopped after 1 seconds'));
    assert.ok(dt < 5_000, `shell timeout took too long: ${dt}ms`);

    // 5. pc_arm on/off roundtrip
    const armOn = await req({ type: 'pc_arm', id: 'e2e-arm1', on: true }, ['pc_arm_result']);
    assert.equal(armOn.ok, true);
    const armOff = await req({ type: 'pc_arm', id: 'e2e-arm0', on: false }, ['pc_arm_result']);
    assert.equal(armOff.ok, true);

    // 6. Clean stop with no zombie restart
    proc.stop();
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('engine did not exit after stop()')), 3000);
      const iv = setInterval(() => {
        if (!proc.running) {
          clearInterval(iv);
          clearTimeout(deadline);
          resolve();
        }
      }, 25);
    });
    assert.equal(proc.running, false);
    assert.equal(lastStatus?.running, false);
  } finally {
    proc.killNow();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('P2+: agentBrowser normalizeBrowserUrl rejects non-http(s) schemes while keeping host:port', () => {
  const { normalizeBrowserUrl } = requireWithElectronStub(path.join(root, 'app/dist/main/agentBrowser.js'));
  assert.equal(normalizeBrowserUrl('file:///etc/hosts'), null);
  assert.equal(normalizeBrowserUrl('javascript:alert(1)'), null);
  assert.equal(normalizeBrowserUrl('data:text/html,<h1>x</h1>'), null);
  assert.equal(normalizeBrowserUrl('chrome://settings'), null);
  assert.equal(normalizeBrowserUrl('ftp://example.com/a'), null);
  assert.equal(normalizeBrowserUrl('example.com:8443/path'), 'https://example.com:8443/path');
  assert.equal(normalizeBrowserUrl('https://example.com/ok'), 'https://example.com/ok');
  assert.equal(normalizeBrowserUrl('http://example.com/ok'), 'http://example.com/ok');
});

test('Vision: localVision converts BGRA->RGB, strips raw file paths, and respects pixel budget', () => {
  const { bgraToRgb, fitImageSize, prepareLocalGenerateImages } = require(path.join(root, 'app/dist/main/localVision.js'));

  // 1. Premultiplied BGRA -> RGB (opaque red + 50% green composited over white)
  const bgra = Buffer.from([
    0, 0, 255, 255, // B=0, G=0, R=255, A=255 -> RGB (255, 0, 0)
    0, 128, 0, 128, // B=0, G=128, R=0, A=128 -> bg=127 -> RGB (127, 255, 127)
  ]);
  const rgb = bgraToRgb(bgra, 2, 1);
  assert.deepEqual([...rgb], [255, 0, 0, 127, 255, 127]);

  // 2. fitImageSize caps pixel area while preserving aspect ratio
  const fit = fitImageSize(2000, 1000, 500_000);
  assert.ok(fit.width * fit.height <= 500_000);
  assert.ok(fit.width > fit.height);

  // 3. prepareLocalGenerateImages decodes data:image/ URLs and strips raw host file paths
  let resizedTo = null;
  const fakeFactory = {
    createFromDataURL(url) {
      assert.ok(url.startsWith('data:image/png;base64,'));
      let curW = 1600;
      let curH = 1200;
      const api = {
        isEmpty: () => false,
        getSize: () => ({ width: curW, height: curH }),
        resize: ({ width, height }) => {
          resizedTo = { width, height };
          curW = width;
          curH = height;
          return api;
        },
        toBitmap: () => {
          const buf = Buffer.alloc(curW * curH * 4);
          for (let i = 0; i < curW * curH; i++) {
            buf[i * 4] = 10;     // B
            buf[i * 4 + 1] = 20; // G
            buf[i * 4 + 2] = 30; // R
            buf[i * 4 + 3] = 255;
          }
          return buf;
        },
      };
      return api;
    },
  };

  const out = prepareLocalGenerateImages(
    {
      type: 'generate',
      id: 'v1',
      messages: [
        { role: 'user', content: 'describe', images: ['data:image/png;base64,AAAA', '/etc/passwd'] },
      ],
    },
    fakeFactory,
  );
  assert.ok(resizedTo, 'oversized image should be downscaled to pixel budget');
  assert.equal(out.messages[0].images.length, 1, 'raw file path must be stripped');
  const im0 = out.messages[0].images[0];
  assert.equal(im0.w, resizedTo.width);
  assert.equal(im0.h, resizedTo.height);
  const decoded = Buffer.from(im0.rgb, 'base64');
  assert.equal(decoded.length, im0.w * im0.h * 3);
  assert.deepEqual([...decoded.subarray(0, 3)], [30, 20, 10]);
});
