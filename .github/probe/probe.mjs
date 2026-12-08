import { writeFileSync } from 'node:fs';
import { fixtureServer } from '../../fixture-server.mjs';
import { connect, launch, origins } from '../../test/integration/cdp-client.mjs';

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
const brief = (infos) =>
  (infos ?? []).map((info) => ({
    id: String(info.targetId).slice(0, 8),
    type: info.type,
    subtype: info.subtype,
    url: String(info.url ?? '').slice(0, 140),
    title: String(info.title ?? '').slice(0, 60),
    attached: info.attached,
    opener: Boolean(info.openerId),
    context: Boolean(info.browserContextId),
  }));

async function inventory(browser, label) {
  const plain = await safe(browser.unguarded.send('Target.getTargets', {}));
  const all = await safe(browser.unguarded.send('Target.getTargets', { filter: [{}] }));
  say({
    probe: 'targets',
    label,
    plain: plain.ok ? brief(plain.result.targetInfos) : plain,
    all: all.ok ? brief(all.result.targetInfos) : all,
  });
  return all.ok ? all.result.targetInfos : [];
}

async function browserUi(fixture) {
  const browser = await launch(fixture);
  const watcher = await connect(browser.ws);
  try {
    await watcher.send('Target.setDiscoverTargets', { discover: true, filter: [{}] });
    await pause(1500);
    await inventory(browser, 'startup');
    await browser.unguarded.send('Target.createTarget', { url: 'chrome://settings/' });
    let infos = [];
    for (const ms of [500, 1500, 3000]) {
      await pause(ms);
      infos = await inventory(browser, `settings+${ms}`);
    }
    const page = infos.find(
      (info) => info.type === 'page' && info.url.startsWith('chrome://settings')
    );
    if (page) {
      await safe(browser.unguarded.send('Target.activateTarget', { targetId: page.targetId }));
      const { sessionId } = await browser.unguarded.send('Target.attachToTarget', {
        targetId: page.targetId,
        flatten: true,
      });
      await safe(browser.unguarded.send('Page.bringToFront', {}, sessionId));
      await safe(
        browser.unguarded.send(
          'Input.dispatchKeyEvent',
          { type: 'keyDown', key: 'l', code: 'KeyL', modifiers: 2, windowsVirtualKeyCode: 76 },
          sessionId
        )
      );
      await pause(1500);
      infos = await inventory(browser, 'settings+focus');
    }
    for (const info of infos.filter((entry) => !['page', 'tab', 'browser'].includes(entry.type))) {
      const attached = await safe(
        browser.unguarded.send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
      );
      say({
        probe: 'attach-other',
        type: info.type,
        url: String(info.url).slice(0, 140),
        ok: attached.ok,
        error: attached.ok ? undefined : attached.error,
      });
      if (attached.ok)
        await safe(
          browser.unguarded.send('Target.detachFromTarget', {
            sessionId: attached.result.sessionId,
          })
        );
    }
    for (const commandId of ['openTabSearch']) {
      const executed = await safe(
        browser.unguarded.send('Browser.executeBrowserCommand', { commandId })
      );
      say({ probe: 'command', commandId, executed });
      for (const ms of [300, 1000, 3000, 6000]) {
        await pause(ms);
        await inventory(browser, `${commandId}+${ms}`);
      }
    }
    const ui = (await inventory(browser, 'before-attach')).filter(
      (entry) => entry.type === 'browser_ui'
    );
    for (const info of ui) {
      const attached = await safe(
        browser.unguarded.send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
      );
      say({ probe: 'attach-ui', url: String(info.url).slice(0, 140), ok: attached.ok });
      if (attached.ok) {
        const read = await safe(
          browser.unguarded.send(
            'Runtime.evaluate',
            { expression: 'location.href', returnByValue: true },
            attached.result.sessionId
          )
        );
        say({ probe: 'read-ui', read: read.ok ? read.result.result?.value : read });
        await safe(
          browser.unguarded.send('Target.detachFromTarget', {
            sessionId: attached.result.sessionId,
          })
        );
      }
    }
    await pause(5000);
    await inventory(browser, 'after-attach+5000');
    const second = await safe(
      browser.unguarded.send('Browser.executeBrowserCommand', { commandId: 'openTabSearch' })
    );
    say({ probe: 'command-again', executed: second });
    await pause(1000);
    await inventory(browser, 'again+1000');
    say({
      probe: 'discovered',
      events: watcher.events
        .filter((event) => String(event.method).startsWith('Target.'))
        .map((event) => ({
          method: event.method,
          type: event.params?.targetInfo?.type,
          url: String(event.params?.targetInfo?.url ?? '').slice(0, 140),
        })),
    });
  } finally {
    watcher.close();
    await browser.close();
  }
}

const hosts = [
  'exa mple.sliccy.ai',
  'exa%20mple.sliccy.ai',
  '\u200d.sliccy.ai',
  'xn--1ug.sliccy.ai',
  'xn--a.sliccy.ai',
  'exa%2Ample.sliccy.ai',
  'ordinary.example.test',
  'echo.sliccy.ai',
];

async function hostProbe(browser, fixture, root, host, index, mode) {
  const reader = browser.unguarded;
  const tag = `probe-${mode}-${index}`;
  const url = `${root.protocol}//${host}:${root.port}/doc?n=${tag}`;
  const before = fixture.log().length;
  let targetId;
  let navigate;
  let session;
  if (mode === 'create') {
    const created = await safe(reader.send('Target.createTarget', { url, background: true }));
    if (!created.ok) {
      say({ probe: 'host', mode, host, url, created });
      return;
    }
    targetId = created.result.targetId;
    session = (await reader.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  } else {
    targetId = (
      await reader.send('Target.createTarget', {
        url: `${root.protocol}//ordinary.example.test:${root.port}/doc?n=${tag}-start`,
        background: true,
      })
    ).targetId;
    session = (await reader.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await pause(800);
    await safe(reader.send('Network.enable', {}, session));
    navigate = await safe(reader.send('Page.navigate', { url }, session));
  }
  await pause(2500);
  const info = await safe(reader.send('Target.getTargetInfo', { targetId }));
  const tree = await safe(reader.send('Page.getFrameTree', {}, session));
  const evaluated = await safe(
    reader.send(
      'Runtime.evaluate',
      {
        expression:
          '(() => { let cookie; try { cookie = typeof document.cookie } catch (e) { cookie = String(e.name) } return { href: location.href, origin: location.origin, title: document.title, cookie, secure: isSecureContext } })()',
        returnByValue: true,
      },
      session
    )
  );
  const cookies = await safe(reader.send('Network.getCookies', { urls: [url] }, session));
  const history = await safe(reader.send('Page.getNavigationHistory', {}, session));
  const failed = reader.events
    .filter((event) => event.sessionId === session && event.method === 'Network.loadingFailed')
    .map((event) => ({
      errorText: event.params.errorText,
      type: event.params.type,
      blockedReason: event.params.blockedReason,
      canceled: event.params.canceled,
    }));
  const entries = fixture
    .log()
    .slice(before)
    .filter((entry) => entry.url.includes(tag))
    .map((entry) => ({
      url: entry.url.slice(0, 140),
      host: entry.headers.host,
      cookie: Boolean(entry.headers.cookie?.includes('probe-seven')),
    }));
  say({
    probe: 'host',
    mode,
    host,
    url,
    navigate: navigate
      ? navigate.ok
        ? { errorText: navigate.result.errorText, isDownload: navigate.result.isDownload }
        : navigate
      : undefined,
    targetInfo: info.ok ? brief([info.result.targetInfo])[0] : info,
    frame: tree.ok
      ? {
          url: tree.result.frameTree.frame.url?.slice(0, 140),
          unreachableUrl: tree.result.frameTree.frame.unreachableUrl?.slice(0, 140),
          securityOrigin: tree.result.frameTree.frame.securityOrigin,
          mimeType: tree.result.frameTree.frame.mimeType,
        }
      : tree,
    evaluated: evaluated.ok
      ? (evaluated.result.result?.value ?? evaluated.result.exceptionDetails?.text)
      : evaluated,
    cookies: cookies.ok
      ? cookies.result.cookies.map((cookie) => `${cookie.name}@${cookie.domain}`)
      : cookies,
    history: history.ok
      ? history.result.entries.map((entry) => ({
          url: entry.url.slice(0, 140),
          userTypedURL: entry.userTypedURL?.slice(0, 140),
          title: entry.title.slice(0, 60),
        }))
      : history,
    failed,
    entries,
  });
  await safe(reader.send('Target.closeTarget', { targetId }));
}

async function unparseable(fixture) {
  const browser = await launch(fixture);
  try {
    const root = new URL(origins(fixture).ordinary);
    await browser.unguarded.send('Storage.setCookies', {
      cookies: [
        { name: 'probe-seven', value: 'v', domain: '.sliccy.ai', path: '/', secure: false },
      ],
    });
    for (const mode of ['create', 'navigate'])
      for (const [index, host] of hosts.entries())
        await hostProbe(browser, fixture, root, host, index, mode);
  } finally {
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
  await browserUi(fixture);
  if (process.env.PROBE_HOSTS) await unparseable(fixture);
} finally {
  await fixture.close();
  writeFileSync(process.env.PROBE_OUT ?? 'probe.json', JSON.stringify(out, null, 1));
}
process.exit(0);
