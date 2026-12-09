import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { findBrowser } from '@ai-ecoverse/slicc-cdp';
import { EXTENSION_ID, EXTENSION_PATH } from '@ai-ecoverse/slicc-shared-web/harness';

const running = new Set();
const launches = 3;
const kept = 4000;

const headless =
  process.env.SLICC_HEADLESS === '1' ||
  (process.env.SLICC_HEADLESS !== '0' && ['', 'false', '0'].includes(process.env.CI ?? ''));

let found;
const chrome = async () => {
  found ??= findBrowser();
  const browser = await found;
  if (!browser) throw new Error('no Chrome: set CHROME_PATH or run npx slicc-cdp install-browser');
  return browser.executable;
};

function killGroup(child, signal = 'SIGKILL') {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, signal);
    } catch {}
  }
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
}

function reap() {
  const entries = [...running];
  for (const entry of entries) {
    killGroup(entry.child);
    if (entry.watchdog) killGroup(entry.watchdog);
  }
  const remove = () => {
    for (const entry of entries)
      rmSync(entry.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  remove();
  if (entries.length) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  remove();
  running.clear();
}

process.on('exit', reap);
process.on('uncaughtExceptionMonitor', reap);
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
]) {
  process.on(signal, () => {
    reap();
    process.exit(code);
  });
}

function watchdog(child, directory) {
  if (!child.pid || process.platform === 'win32') return;
  const dog = spawn(
    'sh',
    [
      '-c',
      'read -r _; kill -9 -"$1" "$1" 2>/dev/null; sleep 0.2; rm -rf -- "$2"',
      'slicc-guard-watchdog',
      String(child.pid),
      directory,
    ],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] }
  );
  dog.on('error', () => {});
  dog.stdin.on('error', () => {});
  dog.unref();
  dog.stdin.unref?.();
  return dog;
}

async function said(path) {
  const text = (await readFile(path, 'utf8').catch(() => '')).trim();
  if (!text) return 'no stderr';
  return `stderr:\n${text.length > kept ? `...${text.slice(-kept)}` : text}`;
}

export async function launch(fixture, options = {}) {
  const exits = [];
  for (;;) {
    try {
      const browser = await start(fixture, options);
      return { ...browser, exits };
    } catch (error) {
      if (!error.exit) throw error;
      exits.push(error.exit);
      if (exits.length >= launches)
        throw new Error(
          `Chromium exited before CDP startup on all ${launches} attempts\n${exits.map((exit, index) => `attempt ${index + 1}: ${exit}`).join('\n')}`
        );
      process.stderr.write(
        `Warning: Chromium exited before CDP startup, launching it again: ${error.exit}\n`
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function start(
  fixture,
  { spki, signal, allowOrigin, isolation = true, localNetworkAccess = false }
) {
  const executable = await chrome();
  const directory = await mkdtemp(join(tmpdir(), 'slicc-guard-'));
  const log = join(directory, 'chromium-stderr.log');
  const stderr = openSync(log, 'w');
  const child = spawn(
    executable,
    [
      ...(headless ? ['--headless'] : []),
      '--use-mock-keychain',
      '--allow-pre-commit-input',
      ...(allowOrigin ? [`--remote-allow-origins=${allowOrigin}`] : []),
      ...(allowOrigin || !headless
        ? [
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-backgrounding-occluded-windows',
          ]
        : []),
      ...(spki ? [`--ignore-certificate-errors-spki-list=${spki}`] : []),
      '--no-sandbox',
      '--disable-gpu',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${directory}`,
      '--no-proxy-server',
      ...(isolation ? ['--site-per-process'] : ['--disable-site-isolation-trials']),
      `--disable-features=${isolation ? '' : 'IsolateOrigins,site-per-process,OriginKeyedProcessesByDefault,'}HttpsUpgrades,HttpsFirstBalancedModeAutoEnable${localNetworkAccess ? '' : ',LocalNetworkAccessChecks,LocalNetworkAccessRestrictions,LocalNetworkAccessChecksWebRTC,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults'}`,
      `--host-resolver-rules=MAP *.sliccy.ai 127.0.0.1:${fixture.port}, MAP sliccy.ai 127.0.0.1:${fixture.port}, MAP *.example.test 127.0.0.1:${fixture.port}, MAP cross.test 127.0.0.1:${fixture.port}, MAP *.ims-na1.adobelogin.com 127.0.0.1:${fixture.port}, MAP *.ims-na1-stg1.adobelogin.com 127.0.0.1:${fixture.port}, MAP *.adobelogin.com 127.0.0.1:${fixture.port}, MAP adobelogin.com 127.0.0.1:${fixture.port}, MAP *.adobe.com 127.0.0.1:${fixture.port}, MAP adobe.com 127.0.0.1:${fixture.port}`,
      'about:blank',
    ],
    { detached: true, stdio: ['ignore', 'ignore', stderr] }
  );
  closeSync(stderr);
  const entry = { child, directory, watchdog: watchdog(child, directory) };
  running.add(entry);
  let failure;
  child.on('error', (error) => {
    failure = error;
  });
  let closing;
  const close = () =>
    (closing ??= (async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        killGroup(child, 'SIGTERM');
        const timer = setTimeout(() => killGroup(child), 5000);
        await exited;
        clearTimeout(timer);
      }
      killGroup(child);
      if (entry.watchdog) killGroup(entry.watchdog);
      signal?.removeEventListener('abort', abort);
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        running.delete(entry);
      } catch (error) {
        process.stderr.write(`Warning: Chromium profile cleanup ${directory}: ${error.message}\n`);
      }
    })());
  let client;
  let unguarded;
  const abort = () => {
    client?.close();
    unguarded?.close();
    void close();
  };
  if (process.env.NODE_TEST_CONTEXT)
    after(async () => {
      client?.close();
      unguarded?.close();
      await close();
    });
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const deadline = Date.now() + 15000;
    let endpoint;
    while (!endpoint) {
      signal?.throwIfAborted();
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode !== null) {
        const how = child.signalCode ? `signal ${child.signalCode}` : `exit code ${child.exitCode}`;
        throw Object.assign(new Error(`Chromium exited before CDP startup with ${how}`), {
          exit: `${how}, ${await said(log)}`,
        });
      }
      if (Date.now() > deadline)
        throw new Error(`Chromium CDP startup timed out, ${await said(log)}`);
      try {
        const [port, path] = (await readFile(join(directory, 'DevToolsActivePort'), 'utf8'))
          .trim()
          .split('\n');
        if (Number(port) > 0 && path) endpoint = `ws://127.0.0.1:${port}${path}`;
      } catch {}
      if (!endpoint) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    client = await connect(endpoint);
    const loaded = await client.send('Extensions.loadUnpacked', { path: EXTENSION_PATH });
    if (loaded.id !== EXTENSION_ID) {
      client.close();
      throw new Error(`harness extension loaded as ${loaded.id}`);
    }
    unguarded = await connect(endpoint);
    signal?.throwIfAborted();
    return {
      pid: child.pid,
      client,
      unguarded,
      ws: endpoint,
      directory,
      close: async () => {
        client.close();
        unguarded.close();
        await close();
      },
    };
  } catch (error) {
    client?.close();
    unguarded?.close();
    await close();
    throw error;
  }
}

export async function connect(url, { inbound, outbound } = {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const waiters = new Set();
  const listeners = new Set();
  const events = [];
  const messages = [];
  const deliver = (data, message) => {
    messages.push(String(data));
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        const error = new Error(message.error.message);
        error.cdp = message.error;
        entry.reject(error);
      } else entry.resolve(message.result);
    } else {
      events.push(message);
      for (const listener of listeners) listener(message);
      for (const waiter of waiters)
        if (waiter.pred(message)) {
          clearTimeout(waiter.timer);
          waiters.delete(waiter);
          waiter.resolve(message);
        }
    }
  };
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const dispatch = () => deliver(data, message);
    if (inbound)
      inbound(message, dispatch, message.sessionId ?? pending.get(message.id)?.sessionId);
    else dispatch();
  });
  ws.addEventListener('close', () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP closed'));
    }
    pending.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('CDP closed'));
    }
    waiters.clear();
  });
  const http =
    typeof url === 'string'
      ? (() => {
          try {
            const parsed = new URL(url);
            return `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`;
          } catch {
            return undefined;
          }
        })()
      : undefined;
  return {
    events,
    messages,
    ws: url,
    ...(http ? { devtoolsHttp: http } : {}),
    send: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const seq = ++id;
        const timer = setTimeout(() => {
          pending.delete(seq);
          reject(new Error(`CDP timed out: ${method}`));
        }, 10000);
        pending.set(seq, { resolve, reject, timer, sessionId });
        outbound?.({ id: seq, method, params, sessionId, sentAt: Date.now() });
        ws.send(JSON.stringify({ id: seq, method, params, ...(sessionId ? { sessionId } : {}) }));
      }),
    waitEvent: (pred, ms) =>
      new Promise((resolve, reject) => {
        const entry = { pred, resolve, reject, timer: undefined };
        entry.timer = setTimeout(() => {
          waiters.delete(entry);
          reject(new Error('Event timed out'));
        }, ms);
        waiters.add(entry);
      }),
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => ws.close(),
  };
}

export function origins(fixture) {
  const origin = (host) =>
    `${new URL(fixture.origin ?? 'http://127.0.0.1').protocol}//${host}:${fixture.port}`;
  return {
    ordinary: origin('ordinary.example.test'),
    'ordinary-same-site': origin('echo.sliccy.ai'),
    plain: origin('ordinary.example.test'),
    cross: origin('cross.test'),
    seven: origin('seven.sliccy.ai'),
    vault: origin('vault.sliccy.ai'),
    'vault-x': origin('vault-x.sliccy.ai'),
    preview: origin('main--seven.sliccy.ai'),
    own: origin('client.example.test'),
    client: origin('client.example.test'),
    log: origin('log.example.test'),
    idp: origin('ims-na1.adobelogin.com'),
    'idp-stg': origin('ims-na1-stg1.adobelogin.com'),
  };
}
