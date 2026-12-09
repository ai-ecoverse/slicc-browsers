import { writeFileSync } from 'node:fs';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';
import { connect, launch, origins } from '../../test/integration/cdp-client.mjs';
import { emulatedGuard } from '../../test/integration/guard-emulator.mjs';
import { connectPuppeteer } from '../../test/integration/stock-puppeteer.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const out = [];
const say = (entry) => {
  out.push(entry);
  console.log(`PROBE ${JSON.stringify(entry)}`);
};
const safe = async (promise) => {
  try {
    return { ok: true, result: await promise };
  } catch (error) {
    return { ok: false, error: error.cdp ?? String(error.message ?? error) };
  }
};
const matcher = protectedOrigins(catalog.protectedOrigins);
const id8 = (value) => (value ? String(value).slice(0, 8) : undefined);
const guarded = (info) => {
  try {
    return Boolean(matcher.target(info));
  } catch (error) {
    return `error: ${error.message}`;
  }
};
const brief = (info) =>
  info && {
    id: id8(info.targetId),
    type: info.type,
    subtype: info.subtype,
    url: String(info.url ?? '').slice(0, 160),
    title: String(info.title ?? '').slice(0, 40),
    attached: info.attached,
    opener: id8(info.openerId),
    openerFrame: id8(info.openerFrameId),
    parentFrame: id8(info.parentFrameId),
    context: id8(info.browserContextId),
    canAccessOpener: info.canAccessOpener,
    protected: guarded(info),
  };
const targetEvent = (event, t) => ({
  t,
  method: event.method,
  on: id8(event.sessionId),
  child: id8(event.params?.sessionId),
  waiting: event.params?.waitingForDebugger,
  target: id8(event.params?.targetId),
  info: brief(event.params?.targetInfo),
});

function stamp(events, t0) {
  const times = new WeakMap();
  const push = events.push.bind(events);
  events.push = (...items) => {
    for (const item of items)
      if (item && typeof item === 'object') times.set(item, Date.now() - t0);
    return push(...items);
  };
  return (event) => times.get(event);
}

function timeline(client, t0) {
  const seen = [];
  client.listen((event) => {
    if (String(event.method).startsWith('Target.')) seen.push(targetEvent(event, Date.now() - t0));
  });
  return seen;
}

function recordCalls(client, t0) {
  const calls = [];
  const send = client.send;
  client.send = async (method, params, sessionId) => {
    const entry = {
      t: Date.now() - t0,
      method,
      on: id8(sessionId),
      target: id8(params?.targetId),
      url: params?.url ? String(params.url).slice(0, 120) : undefined,
    };
    calls.push(entry);
    try {
      const result = await send(method, params, sessionId);
      entry.ok = true;
      if (method === 'Target.attachToTarget') entry.child = id8(result?.sessionId);
      if (method === 'Target.createTarget') entry.created = id8(result?.targetId);
      return result;
    } catch (error) {
      entry.ok = false;
      entry.error = String(error.message ?? error).slice(0, 140);
      throw error;
    }
  };
  return calls;
}

async function instrumented(fixture, id, capabilities, controlConnect) {
  const browser = await launch(fixture);
  const t0 = Date.now();
  const watcher = await connect(browser.ws);
  const discovered = timeline(watcher, t0);
  const upstream = timeline(browser.client, t0);
  const reader = timeline(browser.unguarded, t0);
  try {
    await watcher.send('Target.setDiscoverTargets', { discover: true, filter: [{}] });
    const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
    const when = stamp(guard.client.events, t0);
    const calls = recordCalls(guard.client, t0);
    const start = guard.client.events.length;
    let result;
    try {
      const selected = vectors.vectors.filter((row) => row.id === id);
      result = await safe(
        run(
          { ...vectors, vectors: selected, variants: { prompt: 0 } },
          {
            client: guard.client,
            unguarded: browser.unguarded,
            fixture: {
              ...fixture,
              connectPuppeteer: async (args) =>
                connectPuppeteer({
                  ...args,
                  client: args.leg === 'control' ? await controlConnect(browser) : args.client,
                }),
            },
            targets: origins(fixture),
            capabilities,
            rowTimeoutMs: 80000,
          }
        )
      );
      const listed = await safe(watcher.send('Target.getTargets', { filter: [{}] }));
      say({
        probe: 'row',
        id,
        result: result.ok ? result.result.results : result,
        clientEvents: guard.client.events
          .slice(start)
          .filter((event) => String(event.method).startsWith('Target.'))
          .map((event) => targetEvent(event, when(event))),
        calls: calls.filter(
          (call) =>
            !call.ok ||
            call.method.startsWith('Target.') ||
            call.method === 'Runtime.runIfWaitingForDebugger' ||
            call.method === 'Page.navigate'
        ),
        discovered,
        upstream,
        reader,
        final: listed.ok ? listed.result.targetInfos.map(brief) : listed,
      });
    } finally {
      await guard.stop();
    }
  } finally {
    watcher.close();
    await browser.close();
  }
}

async function plain(fixture, withPuppeteer) {
  const browser = await launch(fixture);
  const t0 = Date.now();
  const watcher = await connect(browser.ws);
  const discovered = timeline(watcher, t0);
  const steps = [];
  const step = (name, extra = {}) => steps.push({ t: Date.now() - t0, name, ...extra });
  try {
    await watcher.send('Target.setDiscoverTargets', { discover: true, filter: [{}] });
    await pause(1000);
    const { ordinary, seven } = origins(fixture);
    const { targetId } = await browser.unguarded.send('Target.createTarget', {
      url: `${ordinary}/blank`,
    });
    step('created', { target: id8(targetId) });
    await pause(1500);
    const { sessionId } = await browser.unguarded.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await browser.unguarded.send('Page.enable', {}, sessionId);
    const failed = await safe(
      browser.unguarded.send('Page.navigate', { url: `${seven}/sealed-attach/probe` }, sessionId)
    );
    step('navigated-seven', { errorText: failed.ok ? failed.result.errorText : failed.error });
    await pause(1500);
    if (withPuppeteer) {
      const raw = await connect(browser.ws);
      const conn = await safe(connectPuppeteer({ client: raw, targetId }));
      step('puppeteer-connected', { ok: conn.ok, error: conn.ok ? undefined : conn.error });
      if (conn.ok) {
        await pause(1500);
        const went = await safe(conn.result.page.goto(`${ordinary}/blank?probe=1`));
        step('puppeteer-goto', { ok: went.ok, error: went.ok ? undefined : went.error });
        await pause(3000);
        await safe(conn.result.close());
      }
    } else {
      const went = await safe(
        browser.unguarded.send('Page.navigate', { url: `${ordinary}/blank?probe=1` }, sessionId)
      );
      step('navigated-ordinary', { ok: went.ok });
      await pause(4500);
    }
    const listed = await safe(watcher.send('Target.getTargets', { filter: [{}] }));
    say({
      probe: 'plain',
      withPuppeteer,
      steps,
      discovered,
      final: listed.ok ? listed.result.targetInfos.map(brief) : listed,
    });
  } finally {
    watcher.close();
    await browser.close();
  }
}

const fixture = await fixtureServer();
try {
  const version = await (async () => {
    const browser = await launch(fixture);
    try {
      return (await browser.unguarded.send('Browser.getVersion', {})).product;
    } finally {
      await browser.close();
    }
  })();
  say({ probe: 'version', version });
  for (const withPuppeteer of [false, true]) {
    const done = await safe(plain(fixture, withPuppeteer));
    if (!done.ok) say({ probe: 'plain-error', withPuppeteer, error: done.error });
  }
  for (const [id, capabilities] of [
    [
      'C8.sealed-attach.puppeteer',
      {
        browserSession: true,
        stockPuppeteer: true,
        iframeAutoAttach: true,
        persistentSubscriptions: true,
      },
    ],
    [
      'C8.sealed-recovery.offline',
      {
        stockPuppeteer: true,
        stockPlaywright: true,
        sealedErrorRecovery: true,
        browserSession: true,
        requestInterception: true,
        fetchInterception: true,
      },
    ],
  ]) {
    const done = await safe(instrumented(fixture, id, capabilities, (b) => connect(b.ws)));
    if (!done.ok) say({ probe: 'row-error', id, error: done.error });
  }
} finally {
  await fixture.close();
  writeFileSync(process.env.PROBE_OUT ?? 'probe.json', JSON.stringify(out, null, 1));
}
process.exit(0);
