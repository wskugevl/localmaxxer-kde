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
