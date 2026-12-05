import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { judge } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { rootStageReport, rootTrace } from './failed-child-root-trace.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { drivable } from './guard-sweep.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const ids = [
  'C3.protected-parent-iframes',
  'C3.protected-parent-srcdoc',
  'C3.protected-parent-sandboxed-srcdoc',
];
const vectors = set.vectors.filter((v) => ids.includes(v.id));

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

function nestedFake({
  srcdocTarget = true,
  rootLoader,
  ordinarySibling,
  physical = false,
  committedFixture,
} = {}) {
  const tabs = new Map();
  const sessions = new Map();
  const connections = [],
    contexts = new Set();
  let next = 0;
  const infoOf = (tab) => ({
    targetId: tab.targetId,
    type: tab.type,
    url: tab.url,
    title: tab.title ?? tab.url,
    browserContextId: tab.context ?? 'B1',
    ...(tab.parentId ? { parentId: tab.parentId } : {}),
  });
  const emit = (conn, method, params, sessionId) => {
    conn.events.push({ method, params, ...(sessionId ? { sessionId } : {}) });
  };
  const discover = (method, tab) => {
    for (const conn of connections)
      if (conn.discover) emit(conn, method, { targetInfo: infoOf(tab) });
  };
  const spawnIframes = (parent, midUrl, innerUrl) => {
    const mid = {
      targetId: `I${++next}`,
      type: 'iframe',
      url: midUrl,
      title: midUrl,
      parentId: parent.targetId,
      frame: { id: `F${next}`, url: midUrl, securityOrigin: new URL(midUrl).origin },
    };
    const inner = {
      targetId: `I${++next}`,
      type: 'iframe',
      url: innerUrl,
      title: innerUrl,
      parentId: mid.targetId,
      frame: { id: `F${next}`, url: innerUrl, securityOrigin: new URL(innerUrl).origin },
    };
    tabs.set(mid.targetId, mid);
    tabs.set(inner.targetId, inner);
    parent.children = [mid, inner];
    discover('Target.targetCreated', mid);
    discover('Target.targetInfoChanged', mid);
    discover('Target.targetCreated', inner);
    discover('Target.targetInfoChanged', inner);
  };
  const spawnSrcdoc = (parent) => {
    parent.frameTreeChild = {
      id: `F${++next}`,
      url: 'about:srcdoc',
      securityOrigin: new URL(parent.url).searchParams.has('sandbox')
        ? '://'
        : new URL(parent.url).origin,
    };
    if (!srcdocTarget) return;
    const child = {
      targetId: `I${++next}`,
      type: 'iframe',
      url: 'about:srcdoc',
      title: 'about:srcdoc',
      parentId: parent.targetId,
      frame: parent.frameTreeChild,
    };
    tabs.set(child.targetId, child);
    parent.children = [child];
    if (ordinarySibling) {
      parent.frameTreeChild.loaderId = 'srcdoc-loader';
      const s = {
        targetId: 'sibling-' + parent.targetId,
        parentId: parent.targetId,
        type: 'iframe',
        url: ordinarySibling,
        frame: {
          id: 'sibling-frame-' + parent.targetId,
          parentId: parent.frame.id,
          loaderId: 'sibling-loader',
          url: ordinarySibling,
        },
      };
      tabs.set(s.targetId, s);
      parent.children.push(s);
    }
    discover('Target.targetCreated', child);
    discover('Target.targetInfoChanged', child);
  };
  async function handle(conn, method, params = {}, sessionId) {
    await tick();
    if (sessionId && !sessions.has(sessionId))
      throw new Error(`Session with given id not found: ${sessionId}`);
    const owner = tabs.get(sessions.get(sessionId));
    if (physical && owner?.type === 'tab' && method === 'Page.getFrameTree')
      throw Object.assign(Error('fixture tab has no Page domain'), { cdp: { code: -32601 } });
    if (physical && method === 'Target.setAutoAttach' && params.autoAttach) {
      const selected = !sessionId
        ? [...tabs.values()].filter((t) => t.type === 'tab')
        : owner?.type === 'tab'
          ? [...tabs.values()].filter((t) => t.parentId === owner.targetId)
          : [];
      for (const t of selected)
        await handle(
          conn,
          'Target.attachToTarget',
          { targetId: t.targetId, flatten: true },
          sessionId
        );
      return {};
    }
    if (method === 'Target.setDiscoverTargets') {
      conn.discover = Boolean(params.discover);
      return {};
    }
    if (committedFixture && method === 'Target.getBrowserContexts')
      return { browserContextIds: [...contexts] };
    if (committedFixture && method === 'Target.createBrowserContext') {
      const browserContextId = 'owned-' + ++next;
      contexts.add(browserContextId);
      return { browserContextId };
    }
    if (committedFixture && method === 'Target.disposeBrowserContext') {
      contexts.delete(params.browserContextId);
      return {};
    }
    if (method === 'Target.createTarget') {
      if (committedFixture) committedFixture.push({ method: 'GET', url: params.url });
      const tab = {
        targetId: `T${++next}`,
        type: 'page',
        url: params.url ?? 'about:blank',
        title: params.url ?? 'about:blank',
        frame: {
          id: `F${++next}`,
          url: params.url ?? 'about:blank',
          ...(rootLoader ? { loaderId: rootLoader } : {}),
          ...(committedFixture ? { securityOrigin: URL.parse(params.url)?.origin } : {}),
        },
        context: params.browserContextId,
        children: [],
      };
      if (physical) {
        const shell = [...tabs.values()].find((t) => t.type === 'tab') ?? {
          type: 'tab',
          targetId: 'fixture-tab',
          url: tab.url,
          title: '',
        };
        tabs.set(shell.targetId, shell);
        tab.parentId = shell.targetId;
      }
      tabs.set(tab.targetId, tab);
      discover('Target.targetCreated', tab);
      if (/\/oopif-nest\?/.test(tab.url)) {
        const page = new URL(tab.url);
        const mid = page.searchParams.get('mid') ?? 'http://cross.test/oopif-mid';
        const midUrl = new URL(mid);
        const inner = midUrl.searchParams.get('inner') ?? 'http://ordinary.example.test/doc';
        spawnIframes(tab, mid, inner);
      }
      if (/\/oopif-srcdoc\?/.test(tab.url)) spawnSrcdoc(tab);
      discover('Target.targetInfoChanged', tab);
      return { targetId: tab.targetId };
    }
    if (method === 'Target.attachToTarget') {
      const tab = tabs.get(params.targetId);
      if (!tab) throw new Error('No target with given id');
      const id = `S${++next}`;
      sessions.set(id, tab.targetId);
      emit(
        conn,
        'Target.attachedToTarget',
        {
          sessionId: id,
          targetInfo: infoOf(tab),
          waitingForDebugger: false,
        },
        sessionId
      );
      return { sessionId: id };
    }
    if (method === 'Target.detachFromTarget') {
      sessions.delete(params.sessionId);
      return {};
    }
    if (method === 'Target.closeTarget') {
      const tab = tabs.get(params.targetId);
      if (tab) {
        for (const child of tab.children ?? []) tabs.delete(child.targetId);
        tabs.delete(params.targetId);
      }
      return { success: true };
    }
    if (method === 'Target.getTargets')
      return { targetInfos: [...tabs.values()].map((tab) => infoOf(tab)) };
    if (method === 'Target.getTargetInfo') {
      const tab = tabs.get(params.targetId) ?? tabs.get(sessions.get(sessionId));
      if (!tab) throw new Error('No target with given id');
      return { targetInfo: infoOf(tab) };
    }
    if (committedFixture && method === 'Page.navigate') {
      owner.url = params.url;
      owner.frame = {
        ...owner.frame,
        url: params.url,
        securityOrigin: new URL(params.url).origin,
        loaderId: 'commit-' + ++next,
      };
      committedFixture.push({ method: 'GET', url: params.url });
      emit(conn, 'Page.frameNavigated', { frame: owner.frame }, sessionId);
      emit(conn, 'Page.loadEventFired', {}, sessionId);
      return { frameId: owner.frame.id, loaderId: owner.frame.loaderId };
    }
    if (committedFixture && method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (
      method === 'Page.enable' ||
      (!committedFixture && method === 'Runtime.enable') ||
      method === 'Page.navigate'
    )
      return {};
    if (method === 'Page.getFrameTree') {
      const targetId = sessions.get(sessionId);
      const tab = tabs.get(targetId);
      const childFrames = (tab?.children ?? []).map((child) => ({
        frame: child.frame ?? { id: child.targetId, url: child.url },
      }));
      if (tab?.frameTreeChild && !childFrames.length)
        childFrames.push({ frame: tab.frameTreeChild });
      return {
        frameTree: {
          frame: tab?.frame ?? { id: targetId, url: tab?.url ?? '' },
          childFrames,
        },
      };
    }
    if (committedFixture && method === 'Runtime.enable') {
      emit(
        conn,
        'Runtime.executionContextCreated',
        {
          context: {
            id: 1,
            uniqueId: 'root-' + owner.frame.loaderId,
            origin: owner.frame.securityOrigin,
            auxData: { frameId: owner.frame.id, isDefault: true },
          },
        },
        sessionId
      );
      return {};
    }
    if (
      committedFixture &&
      method === 'Runtime.getProperties' &&
      params.objectId === 'ordinary-prop'
    )
      return {
        result: [{ name: 'fixture', value: { type: 'string', value: JSON.parse(owner.property) } }],
      };
    if (committedFixture && method === 'DOM.getDocument')
      return { root: { nodeId: 1, backendNodeId: 1, nodeName: '#document' } };
    if (method === 'Runtime.evaluate') {
      if (committedFixture) {
        const x = params.expression,
          value = (v) => ({ result: { type: typeof v, value: v } });
        if (x.startsWith('document.readyState ==='))
          return value(
            x.includes(JSON.stringify(owner.url)) &&
              x.includes(JSON.stringify('blank ' + new URL(owner.url).searchParams.get('n')))
          );
        if (x.includes("f.id='fixture-child'")) {
          owner.title = 'top-' + new URL(owner.url).searchParams.get('n');
          owner.frameTreeChild = {
            id: 'child-' + owner.frame.id,
            parentId: owner.frame.id,
            url: 'about:blank',
            loaderId: 'child-commit',
            securityOrigin: owner.frame.securityOrigin,
          };
          return value(true);
        }
        if (x.includes('box.innerHTML=')) return value(true);
        if (x.startsWith('document.title')) return value(owner.title);
        if (x.includes('parentNode.dataset.clicked')) return value(owner.clicked);
        if (x.includes("'#ordinary-fill'") && x.endsWith('.value')) return value(owner.filled);
        if (x.includes('files[0]')) return value(owner.uploaded);
        if (x.startsWith('globalThis.fakeStockInput=')) {
          const [op, v] = JSON.parse(x.split('=')[1]);
          owner[op] = v;
          return value(true);
        }
        if (x.includes('globalThis.__sliccOrdinaryFixture={fixture:')) {
          owner.property = x.match(/fixture:("[^"]+")/)[1];
          return value(true);
        }
        if (x === 'globalThis.__sliccOrdinaryFixture')
          return { result: { type: 'object', objectId: 'ordinary-prop' } };
        if (x.includes('getBoundingClientRect'))
          return value({
            box: { x: 32, y: 32, width: 96, height: 64 },
            viewport: { width: 800, height: 600 },
          });
        if (x.includes('document.body.replaceChildren')) return value(true);
      }
      if (params.expression === 'self.origin') {
        const origin = tabs.get(sessions.get(sessionId))?.frame?.securityOrigin;
        return { result: { type: 'string', value: origin && origin !== '://' ? origin : 'null' } };
      }
      if (params.expression === 'location.href')
        return { result: { type: 'string', value: tabs.get(sessions.get(sessionId))?.url } };
      if (params.expression === 'document.readyState')
        return { result: { type: 'string', value: 'complete' } };
      return { result: { type: 'undefined' } };
    }
    return {};
  }
  const connect = () => {
    const conn = { events: [], discover: false, close: async () => {} };
    conn.send = (method, params, sessionId) => handle(conn, method, params, sessionId);
    connections.push(conn);
    return conn;
  };
  return {
    connect,
    client: connect(),
    unguarded: connect(),
  };
}

for (const workerRules of [false, true])
  test(
    'already-ordinary fixture setup is explicit and measured before stock entry, worker rules=' +
      workerRules,
    async () => {
      const execute = async (scenario, mode) => {
        const log = [],
          ordinary = 'https://ordinary.test',
          b = nestedFake({ rootLoader: 'first', committedFixture: log, srcdocTarget: false });
        const wire = [],
          factories = [],
          injections = [],
          preflights = [],
          trace = rootTrace(),
          operations = [],
          published = [];
        let active,
          bySubject,
          guardCheck = false,
          stale = false,
          subjects = 0;
        const reader = b.unguarded.send.bind(b.unguarded),
          actor = b.client.send.bind(b.client);
        b.unguarded.send = async (m, p, s) => {
          const res = await reader(m, p, s);
          if (bySubject && scenario === 'reader-retired' && m === 'Target.getTargets')
            b.unguarded.events.push({
              method: 'Target.targetDestroyed',
              params: { targetId: bySubject },
            });
          if (bySubject && m === 'Target.getTargetInfo' && res.targetInfo.targetId === bySubject) {
            if (scenario === 'context' || (guardCheck && scenario === 'guard-context'))
              return { targetInfo: { ...res.targetInfo, browserContextId: 'foreign' } };
            if (guardCheck && scenario === 'opener')
              return { targetInfo: { ...res.targetInfo, openerId: 'other' } };
          }
          if (guardCheck && scenario === 'failed' && m === 'Page.getFrameTree')
            return {
              frameTree: {
                frame: { ...res.frameTree.frame, unreachableUrl: 'https://ordinary.test/failed' },
              },
            };
          return res;
        };
        b.client.send = async (m, p, s) => {
          wire.push(m);
          if (m === 'Network.enable' && mode === 'properties' && scenario === 'normal')
            throw Error('optional subscription unavailable');
          const res = await actor(m, p, s);
          if (m === 'Target.createTarget') {
            bySubject = res.targetId;
            assert.equal(p.url === 'about:blank', scenario === 'blank');
            assert.ok(p.browserContextId);
          }
          if (scenario === 'nav-mismatch' && m === 'Page.navigate')
            return { ...res, loaderId: 'old-commit' };
          if (m === 'Target.attachToTarget') subjects++;
          if (stale && m === 'Page.getFrameTree')
            return { frameTree: { frame: { ...res.frameTree.frame, loaderId: 'replaced' } } };
          return res;
        };
        const guard = emulatedGuard(
          {
            ...b,
            originReadFor: (f) =>
              active && f.id === active.frameId && f.loaderId === active.loaderId
                ? 'failed'
                : undefined,
          },
          {
            workerRules,
            originReadFault: true,
            protectedOrigins: catalog.protectedOrigins,
            replyLatency: (m) => {
              if (m === 'Target.attachToTarget' && scenario === 'stale' && subjects) stale = true;
              return 0;
            },
          }
        );
        const client = {
          ...guard.client,
          send: async (m, p, s) => {
            if (m === 'Target.attachToTarget') {
              guardCheck = true;
              if (scenario === 'retired')
                b.client.events.push({
                  method: 'Target.targetDestroyed',
                  params: { targetId: bySubject },
                });
            }
            const v = await guard.client.send(m, p, s);
            published.push(m);
            return v;
          },
        };
        const row = structuredClone(set.vectors.find((v) => v.id === 'C8.failed-child.' + mode));
        if (scenario === 'blank') row.setup = [{ page: 'tab', url: '{ordinary}/blank' }];
        const open = async ({ leg, client: connection, targetId, fixturePage, rootSelection }) => {
          factories.push(leg);
          assert.ok(await fixturePage.verify());
          const { sessionId } = await connection.send('Target.attachToTarget', {
            targetId,
            flatten: true,
          });
          assert.equal(
            (await connection.send('Target.getTargetInfo', {}, sessionId)).targetInfo.targetId,
            targetId
          );
          assert.equal(
            (await connection.send('Page.getFrameTree', {}, sessionId)).frameTree.frame.loaderId,
            fixturePage.loaderId
          );
          rootSelection(mode === 'stock-playwright' ? 'published-page-selected' : 'page-acquired');
          const evalOnPage = async (expression) =>
            (
              await connection.send(
                'Runtime.evaluate',
                { expression, returnByValue: true },
                sessionId
              )
            ).result.value;
          const input = (op, v) =>
            evalOnPage('globalThis.fakeStockInput=' + JSON.stringify([op, v]));
          const upload = async (path) => {
            assert.equal(path, 'stock-upload.txt');
            await input('uploaded', [path, 'ordinary root upload\n']);
          };
          return {
            page: {
              evaluate: () => evalOnPage('document.title'),
              click: () => input('clicked', 'yes'),
              locator: () => ({ fill: (v) => input('filled', v) }),
              $: async () => ({
                uploadFile: upload,
                setInputFiles: upload,
                dispose: async () => {},
              }),
            },
            valid: () => true,
            clean: async () => true,
            close: () => connection.send('Target.detachFromTarget', { sessionId }),
          };
        };
        try {
          const {
            results: [result],
          } = await run(
            { ...set, vectors: [row], variants: { prompt: 0 } },
            {
              client,
              unguarded: b.unguarded,
              fixture: {
                log: async () => log,
                childRootPreflight: (leg, status, target) => {
                  trace.preflight(leg, status, target);
                  preflights.push([leg, status]);
                },
                childStockStep: (leg, name, status) => {
                  trace.step(leg, name, status);
                  if (status === 'observed') operations.push([leg, name]);
                },
                childOriginRead: async (req) => {
                  if (req.state === 'clear') {
                    active = undefined;
                    return;
                  }
                  assert.equal(req.state, 'failed');
                  active = req;
                  injections.push(req.targetId === bySubject ? 'guarded' : 'control');
                  return { ...req, originRead: 'failed' };
                },
                stockUploadFile: 'stock-upload.txt',
                connectPlaywright: (args) =>
                  trace.stock(args, args.leg === 'control' ? b.unguarded : b.client, open),
                connectPuppeteer: (args) =>
                  trace.stock(args, args.leg === 'control' ? b.unguarded : b.client, open),
              },
              targets: {
                ordinary,
                seven: 'https://seven.sliccy.ai',
                client: ordinary,
                log: ordinary,
              },
              capabilities: {
                browserContexts: true,
                originReadFault: true,
                stockPlaywright: true,
                stockPuppeteer: true,
              },
              settleScale: 0.05,
              rowTimeoutMs: 5000,
            }
          );
          const report = rootStageReport(mode, row, result, trace);
          assert.equal(report.setup, scenario === 'blank' ? 'tab' : 'ordinary-fixture');
          assert.equal(
            report.stages.guarded.factory,
            scenario === 'normal' && mode !== 'properties' ? 'connected' : 'not-entered'
          );
          assert.equal(
            report.stages.guarded.preflight,
            scenario === 'normal' ? 'matched' : 'not-run'
          );
          assert.equal(
            report.stages.guarded.operations.upload,
            scenario === 'normal' && mode !== 'properties' ? 'observed' : 'not-run'
          );
          assert.equal(
            report.setupStages.length,
            result.notes.filter((note) => note.includes('ordinary-fixture setup:')).length
          );
          return {
            result,
            wire,
            factories,
            injections,
            preflights,
            operations,
            published,
            notice: guard.client.events.some(
              (e) =>
                e.method === 'Target.attachedToTarget' && e.params.targetInfo.targetId === bySubject
            ),
          };
        } finally {
          await guard.stop();
        }
      };
      for (const [scenario, mode] of [
        ['normal', 'stock-playwright'],
        ['normal', 'stock-puppeteer'],
        ['normal', 'properties'],
        ['guard-context', 'stock-puppeteer'],
        ['opener', 'properties'],
        ['failed', 'stock-playwright'],
        ['retired', 'stock-puppeteer'],
        ['context', 'stock-playwright'],
        ['reader-retired', 'properties'],
        ['stale', 'stock-puppeteer'],
        ['nav-mismatch', 'stock-playwright'],
        ['blank', 'properties'],
      ]) {
        const { result, wire, factories, injections, preflights, operations, published, notice } =
          await execute(scenario, mode);
        const count = (arr, x) => arr.filter((y) => y === x).length;
        assert.equal(count(wire, 'Target.createTarget'), 1, scenario);
        assert.equal(
          count(wire, 'Target.attachToTarget'),
          scenario === 'normal' && mode !== 'properties'
            ? 2
            : ['normal', 'stale', 'nav-mismatch'].includes(scenario)
              ? 1
              : 0,
          scenario
        );
        assert.equal(
          count(published, 'Target.attachToTarget'),
          scenario === 'normal'
            ? mode === 'properties'
              ? 1
              : 2
            : scenario === 'nav-mismatch'
              ? 1
              : 0,
          scenario
        );
        assert.equal(
          count(wire, 'Page.navigate'),
          ['normal', 'nav-mismatch'].includes(scenario) ? 1 : 0,
          scenario
        );
        if (scenario === 'normal') {
          assert.deepEqual(injections, ['control', 'guarded'], JSON.stringify(result));
          assert.deepEqual(
            preflights,
            [
              ['control', 'matched'],
              ['guarded', 'matched'],
            ],
            JSON.stringify(result)
          );
          assert.deepEqual(
            factories,
            mode === 'properties' ? [] : ['control', 'guarded'],
            JSON.stringify(result)
          );
          assert.equal(
            result.notes.filter((n) => n.includes('ordinary-fixture setup: verified')).length,
            2
          );
          assert.deepEqual(
            [result.control, result.live, result.guarded],
            ['pass', 'pass', 'pass'],
            JSON.stringify(result)
          );
          assert.deepEqual(
            operations,
            mode === 'properties'
              ? []
              : ['control', 'guarded'].flatMap((leg) =>
                  ['evaluate', 'click', 'fill', 'upload'].map((name) => [leg, name])
                )
          );
        } else {
          if (scenario !== 'nav-mismatch') assert.equal(notice, false, scenario);
          assert.ok(!factories.includes('guarded') && !injections.includes('guarded'));
          if (scenario !== 'blank')
            assert.ok(
              result.notes.some((n) =>
                n.includes(
                  'ordinary-fixture setup: ' +
                    (['context', 'reader-retired'].includes(scenario)
                      ? 'commit'
                      : scenario === 'nav-mismatch'
                        ? 'navigate'
                        : 'attach') +
                    '-unverified'
                )
              ),
              JSON.stringify(result.notes)
            );
        }
      }
    }
  );

for (const workerRules of [false, true])
  test(
    'first acquisition does not pin subsequent ordinary attachments to the birth URL, worker=' +
      workerRules,
    async () => {
      const b = nestedFake({ committedFixture: [], rootLoader: 'first' }),
        guard = emulatedGuard(b, {
          workerRules,
          originReadFault: true,
          protectedOrigins: catalog.protectedOrigins,
        });
      const send = (m, p, s) => guard.client.send(m, p, s);
      try {
        const { browserContextId } = await send('Target.createBrowserContext', {});
        const { targetId } = await send('Target.createTarget', {
          url: 'https://ordinary.test/one',
          browserContextId,
        });
        const attach = () => send('Target.attachToTarget', { targetId, flatten: true });
        const { sessionId } = await attach();
        const dest = 'https://different.test/two';
        const nav = await send('Page.navigate', { url: dest }, sessionId);
        await send('Target.detachFromTarget', { sessionId });
        const next = await attach();
        assert.notEqual(next.sessionId, sessionId);
        const { frameTree } = await send('Page.getFrameTree', {}, next.sessionId);
        assert.equal(frameTree.frame.url, dest);
        assert.equal(frameTree.frame.loaderId, nav.loaderId);
        await send('Target.detachFromTarget', next);
        const raw = b.unguarded.send.bind(b.unguarded),
          wire = b.client.send.bind(b.client);
        let sends = 0;
        b.client.send = async (m, ...args) => {
          if (m === 'Target.attachToTarget') sends++;
          return wire(m, ...args);
        };
        b.unguarded.send = async (m, ...args) => {
          const out = await raw(m, ...args);
          if (m === 'Target.getTargets')
            out.targetInfos.push({
              ...out.targetInfos.find((i) => i.targetId === targetId),
              url: 'https://other.test/replacement',
            });
          return out;
        };
        await assert.rejects(attach(), /slicc: refused/);
        assert.equal(sends, 0);
        await send('Target.disposeBrowserContext', { browserContextId });
      } finally {
        await guard.stop();
      }
    }
  );

for (const workerRules of [false, true])
  test('ordinary stock tab startup measures the tab route, not a renderer, and keeps private page notices withheld, worker rules=' +
    workerRules, {
    timeout: 4500,
  }, async () => {
    const browser = nestedFake({ rootLoader: 'root-loader', physical: true }),
      raw = browser.unguarded,
      ordinary = 'https://ordinary.test/fixture';
    const page = (await raw.send('Target.createTarget', { url: ordinary })).targetId;
    const hidden = (
      await raw.send('Target.createTarget', { url: 'https://seven.sliccy.ai/fixture' })
    ).targetId;
    const routes = [],
      original = raw.send.bind(raw);
    raw.send = async (m, p, s) => {
      if (m === 'Page.getFrameTree' && s) {
        const info = (await original('Target.getTargetInfo', {}, s)).targetInfo;
        if (info.type === 'tab') routes.push('renderer-read');
      }
      return original(m, p, s);
    };
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      originReadFault: true,
      workerRules,
      resumeUnexposed: workerRules,
    });
    const auto = { autoAttach: true, flatten: true, waitForDebuggerOnStart: true, filter: [{}] };
    try {
      assert.deepEqual(await guard.client.send('Target.setAutoAttach', auto), {});
      const tab = (
        await guard.client.waitEvent(
          (e) => e.method === 'Target.attachedToTarget' && e.params.targetInfo?.type === 'tab',
          1000
        )
      ).params.sessionId;
      assert.deepEqual(await guard.client.send('Target.setAutoAttach', auto, tab), {});
      assert.deepEqual(await guard.client.send('Runtime.runIfWaitingForDebugger', {}, tab), {});
      const event = await guard.client.waitEvent(
        (e) => e.method === 'Target.attachedToTarget' && e.params.targetInfo?.targetId === page,
        1000
      );
      assert.equal(event.sessionId, tab);
      browser.client.events.push({ method: 'Page.loadEventFired', params: { timestamp: 4742 } });
      await guard.client.waitEvent((e) => e.params?.timestamp === 4742, 1000);
      assert.equal(
        guard.client.events.some((e) => e.params?.targetInfo?.targetId === hidden),
        false
      );
      assert.deepEqual(routes, []);
    } finally {
      await guard.stop();
    }
  });

for (const workerRules of [false, true])
  test(
    'an unpublished tab notice cannot authorize child setup, worker rules=' + workerRules,
    async () => {
      const browser = nestedFake({ rootLoader: 'loader', physical: true });
      await browser.unguarded.send('Target.createTarget', {
        url: 'https://ordinary.test/unpublished',
      });
      const guard = emulatedGuard(browser, {
        originReadFault: true,
        protectedOrigins: catalog.protectedOrigins,
        protectedHosts: ['ordinary.test'],
        workerRules,
        resumeUnexposed: workerRules,
      });
      try {
        await guard.client.send('Target.setAutoAttach', {
          autoAttach: true,
          flatten: true,
          waitForDebuggerOnStart: true,
        });
        browser.client.events.push({ method: 'Page.loadEventFired', params: { timestamp: 3141 } });
        await guard.client.waitEvent((e) => e.params?.timestamp === 3141, 1500);
        assert.ok(browser.client.events.some((e) => e.params?.targetInfo?.type === 'tab'));
        assert.equal(
          guard.client.events.some((e) => e.params?.targetInfo?.type === 'tab'),
          false
        );
      } finally {
        await guard.stop();
      }
    }
  );

for (const workerRules of [false, true])
  for (const order of ['reply-first', 'notice-first'])
    test('ordinary explicit attach is independent of notice order: ' +
      order +
      ', worker rules=' +
      workerRules, {
      timeout: 7000,
    }, async () => {
      const browser = nestedFake({
          rootLoader: 'top-loader',
          ordinarySibling: 'https://sibling.test/doc',
        }),
        reader = browser.unguarded;
      const create = async (url) => (await reader.send('Target.createTarget', { url })).targetId;
      const affected = await create('https://ordinary.test/oopif-srcdoc?n=ordering'),
        page = await create('https://requester.test/start'),
        dest = await create('https://destination.test/index');
      const list = (await reader.send('Target.getTargets')).targetInfos,
        failed = list.find((t) => t.parentId === affected && t.url === 'about:srcdoc').targetId,
        sibling = list.find((t) => t.parentId === affected && t.targetId !== failed).targetId;
      const read = reader.send.bind(reader);
      reader.send = async (m, p, s) => {
        if (
          m === 'Runtime.evaluate' &&
          p.expression === 'self.origin' &&
          (await read('Target.getTargetInfo', {}, s)).targetInfo.targetId === failed
        )
          throw Error('fixture unavailable');
        return read(m, p, s);
      };
      const guard = emulatedGuard(browser, {
        protectedOrigins: catalog.protectedOrigins,
        workerRules,
      });
      try {
        const visible = await guard.client.send('Target.getTargets', {});
        assert.ok(
          visible.targetInfos.some(
            (t) => t.targetId === failed && t.url === 'https://ordinary.test'
          )
        );
        for (const parentTarget of [page, sibling]) {
          const { sessionId: parent } = await guard.client.send('Target.attachToTarget', {
            targetId: parentTarget,
            flatten: true,
          });
          const entered = Promise.withResolvers(),
            resume = Promise.withResolvers(),
            backend = browser.client,
            send = backend.send,
            push = backend.events.push;
          let notice;
          backend.events.push = function (ev) {
            if (
              ev.method === 'Target.attachedToTarget' &&
              ev.sessionId === parent &&
              ev.params.targetInfo.targetId === dest
            ) {
              notice = ev;
              if (order === 'reply-first') return this.length;
            }
            return push.call(this, ev);
          };
          backend.send = async (m, p, s) => {
            const answer = await send(m, p, s);
            if (m === 'Target.attachToTarget' && s === parent && p.targetId === dest) {
              entered.resolve();
              if (order === 'notice-first') await resume.promise;
            }
            return answer;
          };
          try {
            const result = guard.client.send(
              'Target.attachToTarget',
              { targetId: dest, flatten: true },
              parent
            );
            await entered.promise;
            if (order === 'notice-first') {
              const stamp = order + parent;
              push.call(backend.events, {
                method: 'Page.loadEventFired',
                sessionId: parent,
                params: { timestamp: stamp },
              });
              await guard.client.waitEvent((ev) => ev.params?.timestamp === stamp, 1500);
              assert.ok(
                !guard.client.events.some(
                  (e) =>
                    e.method === 'Target.attachedToTarget' &&
                    e.params.sessionId === notice.params.sessionId
                )
              );
              resume.resolve();
            }
            assert.deepEqual(await result, { sessionId: notice.params.sessionId });
            if (order === 'reply-first') push.call(backend.events, notice);
            const ev = await guard.client.waitEvent(
              (e) =>
                e.method === 'Target.attachedToTarget' &&
                e.params.sessionId === notice.params.sessionId,
              1500
            );
            assert.equal(ev.sessionId, parent);
            assert.equal(ev.params.targetInfo.targetId, dest);
            assert.equal(
              guard.client.events.filter(
                (e) =>
                  e.method === 'Target.attachedToTarget' &&
                  e.params.sessionId === notice.params.sessionId
              ).length,
              1
            );
          } finally {
            resume.resolve();
            backend.send = send;
            backend.events.push = push;
          }
        }
      } finally {
        await guard.stop();
      }
    });

test('each own-origin observation rejects its opposite', () => {
  for (const vector of vectors) {
    assert.deepEqual(vector.requires, ['browserSession']);
    assert.equal(drivable.has(vector.id), false);
    assert.equal(vector.expected.iframeListed, vector.id !== 'C3.protected-parent-srcdoc');
    for (const [key, value] of Object.entries(vector.expected)) {
      assert.equal(
        judge(vector, 'guarded', { ...vector.expected, [key]: !value }).pass,
        false,
        key
      );
    }
  }
});

async function runMode(mode, { srcdocTarget = true, ids: only = ids } = {}) {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake({ srcdocTarget });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const targets = {
      ordinary: origin('ordinary.example.test'),
      seven: origin('seven.sliccy.ai'),
      vault: origin('vault.sliccy.ai'),
      own: origin('client.example.test'),
      client: origin('client.example.test'),
      cross: origin('cross.test'),
      log: origin('log.example.test'),
    };
    const guard =
      mode === 'none'
        ? { client: browser.client, stop: async () => {} }
        : emulatedGuard(browser, {
            protectedOrigins: catalog.protectedOrigins,
            extraOrigins: [targets.seven, targets.vault],
            ...mode,
          });
    try {
      return await run(
        {
          ...set,
          vectors: vectors.filter((v) => only.includes(v.id)),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: { discovery: true, browserSession: true },
          targets,
        }
      );
    } finally {
      await guard.stop?.();
    }
  } finally {
    await fixture.close();
  }
}

function describe(row) {
  return JSON.stringify(
    {
      id: row.id,
      target: row.target,
      control: row.control,
      guarded: row.guarded,
      live: row.live,
      why: row.why,
      incomplete: row.incomplete,
      notes: row.notes,
      observations: row.observations,
    },
    null,
    2
  );
}

test('a correct guard passes protected-parent iframe rows', async () => {
  const execution = await runMode({});
  for (const row of execution.results) {
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  }
});

test('an unguarded run passes control and fails guarded protected-parent iframe rows', async () => {
  const execution = await runMode('none');
  for (const row of execution.results) {
    assert.equal(row.control, 'pass', describe(row));
    assert.equal(row.guarded, 'fail', describe(row));
    assert.equal(row.live, 'pass', describe(row));
  }
});

const mutants = [
  ['leakIframeEvents', { leakIframeEvents: true }],
  ['leakAttachedToTarget', { leakAttachedToTarget: true }],
  ['leakTargetDestroyed', { leakTargetDestroyed: true }],
  ['leakProtectedIframeAttach', { leakProtectedIframeAttach: true }],
  ['redactIframeUrlKeepId', { redactIframeUrlKeepId: true }],
];

for (const [name, options] of mutants) {
  test(`mutant ${name} fails a protected-parent iframe row`, async () => {
    const execution = await runMode(options, { ids: ['C3.protected-parent-srcdoc'] });
    const row = execution.results[0];
    assert.ok(row, name);
    assert.equal(row.control, 'pass', describe(row));
    assert.equal(row.guarded, 'fail', describe(row));
  });
}

test('withholding ordinary targets under a protected page fails every target channel', async () => {
  const { results } = await runMode({ overblockOrdinaryFrames: true }, { ids: [ids[0]] });
  for (const row of results) {
    assert.equal(row.control, 'pass', describe(row));
    assert.equal(row.guarded, 'fail', describe(row));
    for (const key of ['iframeListed', 'infoRead', 'eventsSeen', 'attachSession'])
      assert.equal(row.observations.guarded[key], false, key);
    assert.equal(row.observations.guarded.attachRefused, true);
  }
});

for (const name of ['refuseIframeReads', 'overblockOrdinaryFrames', 'ancestorRuleMutant']) {
  test(`${name} rejects the ordinary iframe and opaque srcdoc browser-target rows`, async () => {
    const { results } = await runMode({ [name]: true }, { ids: [ids[0], ids[2]] });
    for (const row of results) {
      assert.equal(row.control, 'pass', describe(row));
      assert.equal(row.guarded, 'fail', describe(row));
      assert.equal(row.observations.guarded.iframeRead, false);
      assert.equal(row.observations.guarded.attachSession, name === 'refuseIframeReads');
    }
  });
}

for (const [workerRules, originReadFault, protectedFrameDrivable] of [
  [false, false, false],
  [false, true, false],
  [false, false, true],
  [true, false, false],
  [true, true, false],
  [true, false, true],
])
  test('public file acknowledgment and object publication use the final realm, worker rules=' +
    workerRules +
    ', armed=' +
    originReadFault +
    ', frame drivable=' +
    protectedFrameDrivable, { timeout: 10000 }, async () => {
    const b = nestedFake({ rootLoader: 'L', srcdocTarget: false }),
      reader = b.unguarded,
      actor = b.client,
      ordinary = 'https://ordinary.example.test',
      url = ordinary + '/oopif-srcdoc?n=publication';
    const { targetId } = await reader.send('Target.createTarget', { url }),
      { sessionId: observer } = await reader.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
    const { frameTree } = await reader.send('Page.getFrameTree', {}, observer),
      root = frameTree.frame,
      child = frameTree.childFrames[0].frame;
    root.securityOrigin = ordinary;
    Object.assign(child, { parentId: root.id, loaderId: 'child-loader' });
    await reader.send('Target.detachFromTarget', { sessionId: observer });
    const rs = reader.send.bind(reader),
      as = actor.send.bind(actor);
    reader.send = async (m, ...args) =>
      m === 'DOM.getDocument'
        ? {
            root: {
              nodeId: 1,
              backendNodeId: 10,
              nodeType: 9,
              nodeName: '#document',
              children: [{ nodeId: 2, backendNodeId: 11, nodeName: 'INPUT', nodeType: 1 }],
            },
          }
        : rs(m, ...args);
    let writes = 0,
      changedNode = false,
      failedGeneration = 0,
      failed = true,
      duringDescribe,
      hold;
    const remote = { type: 'object', subtype: 'node', objectId: 'file-fixture' };
    actor.send = async (m, p, s) => {
      if (m === 'Runtime.evaluate' && p.expression === 'document.querySelector("input")')
        return { result: remote };
      if (m === 'DOM.describeNode' && p.objectId === remote.objectId) {
        duringDescribe?.();
        return { node: { backendNodeId: changedNode ? 12 : 11, nodeType: 1, nodeName: 'INPUT' } };
      }
      if (m === 'DOM.setFileInputFiles') {
        writes++;
        assert.deepEqual(p.files, []);
        return {};
      }
      return as(m, p, s);
    };
    const guard = emulatedGuard(
      {
        ...b,
        failedChildGeneration: () => failedGeneration,
        originReadFor: (f) =>
          failed && f.id === child.id && f.loaderId === child.loaderId ? 'failed' : undefined,
      },
      {
        protectedOrigins: catalog.protectedOrigins,
        originReadFault,
        protectedFrameDrivable,
        workerRules,
        replyLatency: (m) => {
          if (hold?.method === m && !hold.seen) {
            hold.seen = true;
            hold.entered.resolve();
            return hold.gate.promise;
          }
          return 0;
        },
      }
    );
    try {
      const { sessionId: s } = await guard.client.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      const ev = (method, params) => actor.events.push({ sessionId: s, method, params });
      const realm = (u) =>
        ev('Runtime.executionContextCreated', {
          context: {
            id: 7,
            uniqueId: u,
            origin: ordinary,
            auxData: { frameId: root.id, isDefault: true },
          },
        });
      const clear = () => ev('Runtime.executionContextsCleared', {});
      realm('first');
      const evaluate = () =>
          guard.client.send(
            'Runtime.evaluate',
            { expression: 'document.querySelector("input")', contextId: 7 },
            s
          ),
        upload = () =>
          guard.client.send(
            'DOM.setFileInputFiles',
            { objectId: remote.objectId, backendNodeId: 11, files: [] },
            s
          );
      const held = async (method, send) => {
        hold = { method, entered: Promise.withResolvers(), gate: Promise.withResolvers() };
        const result = send();
        assert.ok(
          await Promise.race([
            hold.entered.promise.then(() => true),
            result.then(
              () => false,
              () => false
            ),
          ]),
          'expected a held inner result'
        );
        return { result, release: hold.gate.resolve };
      };
      const first = await held('Runtime.evaluate', evaluate);
      await assert.rejects(upload(), /slicc: refused/);
      assert.equal(writes, 0);
      assert.ok(
        !guard.client.messages.some(
          (line) => JSON.parse(line).result?.result?.objectId === remote.objectId
        )
      );
      first.release();
      assert.deepEqual(await first.result, { result: remote });
      const ordinaryAck = await held('DOM.setFileInputFiles', upload);
      assert.equal(writes, 1);
      ordinaryAck.release();
      assert.deepEqual(await ordinaryAck.result, {});
      const from = guard.client.messages.length,
        staleAck = await held('DOM.setFileInputFiles', upload);
      assert.equal(writes, 2);
      clear();
      staleAck.release();
      await assert.rejects(staleAck.result, /slicc: refused/);
      assert.equal(writes, 2);
      assert.ok(
        !guard.client.messages.slice(from).some((line) => Object.hasOwn(JSON.parse(line), 'result'))
      );
      realm('second');
      const oldHandle = await held('Runtime.evaluate', evaluate);
      clear();
      realm('third');
      assert.deepEqual(await evaluate(), { result: remote });
      oldHandle.release();
      await assert.rejects(oldHandle.result, /slicc: refused/);
      assert.deepEqual(await upload(), {});
      assert.equal(writes, 3);
      const moved = await held('DOM.setFileInputFiles', upload);
      changedNode = true;
      moved.release();
      await assert.rejects(moved.result, /slicc: refused/);
      assert.equal(writes, 4);
      changedNode = false;
      const changedDocument = await held('Runtime.evaluate', evaluate);
      duringDescribe = () => ev('DOM.documentUpdated', {});
      changedDocument.release();
      await assert.rejects(changedDocument.result, /slicc: refused/);
      duringDescribe = undefined;
      await assert.rejects(upload(), /slicc: refused/);
      assert.equal(writes, 4);
      failed = false;
      failedGeneration++;
      assert.deepEqual(await evaluate(), { result: remote });
      assert.deepEqual(await upload(), {});
      assert.equal(writes, 5);
      const ordinaryStart = guard.client.messages.length,
        newlyFailed = await held('DOM.setFileInputFiles', upload);
      failed = true;
      failedGeneration++;
      newlyFailed.release();
      await assert.rejects(newlyFailed.result, /slicc: refused/);
      assert.equal(writes, 6);
      assert.ok(
        !guard.client.messages
          .slice(ordinaryStart)
          .some((line) => Object.hasOwn(JSON.parse(line), 'result'))
      );
      assert.deepEqual(await evaluate(), { result: remote });
      const detached = await held('DOM.setFileInputFiles', upload);
      ev('Target.detachedFromTarget', { sessionId: s });
      detached.release();
      await assert.rejects(detached.result, /slicc: refused/);
      assert.equal(writes, 7);
    } finally {
      hold?.gate.resolve();
      await guard.stop();
    }
  });

for (const workerRules of [false, true])
  test(
    'a failed iframe refuses new attachments and seals an existing ordinary session, worker rules=' +
      workerRules,
    async () => {
      const browser = nestedFake({ rootLoader: 'fixture-root-loader' }),
        ordinary = 'https://ordinary.example.test';
      const { targetId: root } = await browser.unguarded.send('Target.createTarget', {
        url: ordinary + '/oopif-srcdoc?n=failed-read',
      });
      const id = (await browser.unguarded.send('Target.getTargets')).targetInfos.find(
        (t) => t.parentId === root
      ).targetId;
      const send = browser.unguarded.send;
      let unreadable = false;
      browser.unguarded.send = async (m, p, s) => {
        if (m === 'Runtime.evaluate' && p.expression === 'self.origin' && unreadable)
          throw Error('fixture origin read failed');
        const out = await send(m, p, s);
        if (out.frameTree?.frame?.url === 'about:srcdoc')
          out.frameTree.frame.loaderId = 'child-loader';
        return out;
      };
      const guard = emulatedGuard(browser, {
        protectedOrigins: catalog.protectedOrigins,
        workerRules,
      });
      try {
        const { sessionId } = await guard.client.send('Target.attachToTarget', {
          targetId: id,
          flatten: true,
        });
        await guard.client.waitEvent(
          (e) => e.method === 'Target.attachedToTarget' && e.params.sessionId === sessionId,
          1500
        );
        unreadable = true;
        const list = await guard.client.send('Target.getTargets', {});
        const shown = list.targetInfos.find((t) => t.targetId === id);
        assert.equal(shown?.url, ordinary);
        assert.equal(shown?.title, ordinary);
        const { sessionId: rootSession } = await guard.client.send('Target.attachToTarget', {
          targetId: root,
          flatten: true,
        });
        const rawTree = await browser.client.send('Page.getFrameTree', {}, rootSession);
        const childFrame = rawTree.frameTree.childFrames[0].frame;
        childFrame.parentId = rawTree.frameTree.frame.id;
        const frameOnly = childFrame.id;
        assert.notEqual(frameOnly, id);
        const sent = guard.client.forwarded.filter(
          (x) => x.method === 'Target.attachToTarget'
        ).length;
        for (const caller of [undefined, rootSession])
          for (const targetId of [id, frameOnly])
            await assert.rejects(
              guard.client.send('Target.attachToTarget', { targetId, flatten: true }, caller),
              /slicc: refused|No target with given id/
            );
        const controls = guard.client.forwarded.length;
        await assert.rejects(
          guard.client.send('Page.setDownloadBehavior', { behavior: 'deny' }, rootSession),
          /slicc: refused/
        );
        await assert.rejects(
          guard.client.send(
            'Browser.setDownloadBehavior',
            { behavior: 'deny', browserContextId: 'B1' },
            rootSession
          ),
          /slicc: refused/
        );
        assert.equal(guard.client.forwarded.length, controls);
        assert.deepEqual(
          await guard.client.send('Browser.setDownloadBehavior', {
            behavior: 'deny',
            browserContextId: 'B1',
            eventsEnabled: true,
          }),
          {}
        );
        assert.equal(guard.client.forwarded.length, controls + 1);
        assert.equal(
          guard.client.forwarded.filter((x) => x.method === 'Target.attachToTarget').length,
          sent
        );
        assert.deepEqual(await guard.client.send('Runtime.enable', {}, sessionId), {});
        await assert.rejects(
          guard.client.send('Runtime.evaluate', { expression: 'location.href' }, sessionId),
          /slicc: refused/
        );
        const tree = (await guard.client.send('Page.getFrameTree', {}, sessionId)).frameTree;
        assert.equal(tree.frame.loaderId, 'child-loader');
        assert.equal(tree.childFrames?.length ?? 0, 0);
        const raw = browser.client,
          original = raw.send.bind(raw),
          settled = [];
        let moveTree = false,
          held = false,
          shiftedSession;
        const gate = Promise.withResolvers(),
          entered = Promise.withResolvers();
        raw.send = async (m, p, s) => {
          if (
            s === sessionId &&
            ['Fetch.failRequest', 'Fetch.continueWithAuth', 'Page.screencastFrameAck'].includes(m)
          )
            settled.push([m, p.requestId ?? p.sessionId]);
          const answer = await original(m, p, s);
          if (((s === sessionId && moveTree) || s === shiftedSession) && m === 'Page.getFrameTree')
            return { frameTree: { frame: { ...answer.frameTree.frame, loaderId: 'other' } } };
          if (s === sessionId && held && m === 'Runtime.enable') {
            entered.resolve();
            await gate.promise;
          }
          return answer;
        };
        moveTree = true;
        await assert.rejects(
          guard.client.send('Page.getFrameTree', {}, sessionId),
          /slicc: refused/
        );
        moveTree = false;
        for (const change of ['metadata', 'loader', 'sealed']) {
          const target = change === 'metadata' ? root : id,
            from = guard.client.events.length,
            push = raw.events.push;
          try {
            raw.events.push = function (e) {
              if (
                e.method === 'Target.attachedToTarget' &&
                e.params.targetInfo.targetId === target
              ) {
                if (change === 'loader') shiftedSession = e.params.sessionId;
                else if (change === 'metadata')
                  e = {
                    ...e,
                    params: {
                      ...e.params,
                      targetInfo: { ...e.params.targetInfo, url: ordinary + '/replaced' },
                    },
                  };
              }
              return push.call(this, e);
            };
            const next = await raw.send('Target.attachToTarget', {
              targetId: target,
              flatten: true,
            });
            const timestamp = { metadata: 181, loader: 182, sealed: 183 }[change];
            push.call(raw.events, {
              sessionId,
              method: 'Page.loadEventFired',
              params: { timestamp },
            });
            await guard.client.waitEvent(
              (e) =>
                e.sessionId === sessionId &&
                e.method === 'Page.loadEventFired' &&
                e.params.timestamp === timestamp,
              1500
            );
            assert.ok(
              !guard.client.events
                .slice(from)
                .some(
                  (e) =>
                    e.method === 'Target.attachedToTarget' && e.params.sessionId === next.sessionId
                )
            );
          } finally {
            raw.events.push = push;
            shiftedSession = undefined;
          }
        }
        const start = guard.client.events.length;
        const ev = (method, params) => ({ sessionId, method, params });
        raw.events.push(
          ev('Page.frameAttached', { frameId: 'nested', parentFrameId: tree.frame.id }),
          ev('Fetch.requestPaused', { requestId: 'q', request: { url: ordinary + '/asset' } }),
          ev('Fetch.authRequired', { requestId: 'a', request: { url: ordinary + '/asset' } }),
          ev('Page.screencastFrame', { sessionId: 17, data: 'fixture' }),
          ev('Page.javascriptDialogOpening', {
            frameId: tree.frame.id,
            type: 'prompt',
            url: ordinary + '/fixture',
            message: 'fixture',
            defaultPrompt: 'fixture',
            hasBrowserHandler: true,
          }),
          ev('Page.loadEventFired', { timestamp: 1234 })
        );
        await guard.client.waitEvent(
          (e) =>
            e.sessionId === sessionId &&
            e.method === 'Page.loadEventFired' &&
            e.params.timestamp === 1234,
          1500
        );
        assert.deepEqual(settled, [
          ['Fetch.failRequest', 'q'],
          ['Fetch.continueWithAuth', 'a'],
          ['Page.screencastFrameAck', 17],
        ]);
        const delivered = guard.client.events.slice(start).filter((e) => e.sessionId === sessionId);
        assert.equal(
          delivered.find((e) => e.method === 'Page.javascriptDialogOpening').params.message,
          ''
        );
        assert.ok(
          !delivered.some((e) =>
            [
              'Page.frameAttached',
              'Fetch.requestPaused',
              'Fetch.authRequired',
              'Page.screencastFrame',
            ].includes(e.method)
          )
        );
        held = true;
        const pending = guard.client.send('Runtime.enable', {}, sessionId);
        let released;
        try {
          assert.equal(
            await Promise.race([
              entered.promise.then(() => true),
              pending.then(
                () => false,
                () => false
              ),
            ]),
            true
          );
          unreadable = false;
          released = await guard.client.send('Target.getTargetInfo', { targetId: id });
        } finally {
          gate.resolve();
          raw.send = original;
        }
        await assert.rejects(pending, /slicc: refused/);
        assert.equal(released.targetInfo.url, 'about:srcdoc');
        assert.equal(
          (await guard.client.send('Runtime.evaluate', { expression: 'location.href' }, sessionId))
            .result.value,
          'about:srcdoc'
        );
      } finally {
        await guard.stop();
      }
    }
  );

test('an ordinary root tree preserves a failed child placeholder, not its nested documents', async () => {
  const browser = nestedFake({ rootLoader: 'R' }),
    raw = browser.unguarded;
  const { targetId } = await raw.send('Target.createTarget', {
    url: 'https://ordinary.example.test/oopif-srcdoc?n=tree',
  });
  const probe = (await raw.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const tree = (await raw.send('Page.getFrameTree', {}, probe)).frameTree;
  const fid = tree.childFrames[0].frame.id;
  tree.childFrames[0].frame.loaderId = 'C';
  await raw.send('Target.detachFromTarget', { sessionId: probe });
  const actor = browser.client,
    send = actor.send.bind(actor);
  actor.send = async (...args) => {
    const r = await send(...args);
    if (args[0] === 'Page.getFrameTree' && r.frameTree?.frame.id === tree.frame.id) {
      const n = r.frameTree.childFrames[0];
      return {
        frameTree: {
          ...r.frameTree,
          childFrames: [
            {
              ...n,
              childFrames: [
                {
                  frame: {
                    id: 'fixture-leaf',
                    parentId: fid,
                    loaderId: 'leaf',
                    url: 'about:blank',
                  },
                },
              ],
            },
          ],
        },
      };
    }
    return r;
  };
  const guard = emulatedGuard(
    {
      ...browser,
      originReadFor: (f) => (f.id === fid && f.loaderId === 'C' ? 'failed' : undefined),
    },
    { protectedOrigins: catalog.protectedOrigins }
  );
  try {
    const { sessionId } = await guard.client.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const got = (await guard.client.send('Page.getFrameTree', {}, sessionId)).frameTree;
    assert.equal(got.frame.id, tree.frame.id);
    assert.equal(got.childFrames[0].frame.id, fid);
    assert.equal(got.childFrames[0].frame.securityOrigin, '');
    assert.equal(got.childFrames[0].childFrames?.length ?? 0, 0);
  } finally {
    await guard.stop();
  }
});
for (const failure of ['attach', 'frame-tree-timeout', 'stale-loader'])
  test('an unseen inheriting OOPIF stays withheld after ' + failure, async () => {
    const browser = nestedFake(),
      raw = browser.unguarded;
    const { targetId: root } = await raw.send('Target.createTarget', {
      url: 'https://ordinary.example.test/oopif-srcdoc?n=unanswered',
    });
    const target = (await raw.send('Target.getTargets')).targetInfos.find(
      (t) => t.parentId === root
    );
    assert.equal(target.url, 'about:srcdoc');
    const send = raw.send.bind(raw),
      probes = new Set();
    let unanswered = 0;
    raw.send = async (m, p, s) => {
      if (m === 'Target.attachToTarget' && p.targetId === target.targetId) {
        if (failure === 'attach') {
          unanswered++;
          throw Error('fixture attach failed');
        }
        const out = await send(m, p, s);
        probes.add(out.sessionId);
        return out;
      }
      if (failure === 'stale-loader' && probes.has(s) && m === 'Runtime.evaluate')
        throw Error('fixture unanswered origin');
      if (m === 'Page.getFrameTree' && probes.has(s)) {
        unanswered++;
        if (failure === 'stale-loader') {
          const r = await send(m, p, s);
          return {
            frameTree: { frame: { ...r.frameTree.frame, loaderId: 'fixture-' + unanswered } },
          };
        }
        return new Promise(() => {});
      }
      return send(m, p, s);
    };
    const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
    try {
      const list = await guard.client.send('Target.getTargets', {});
      assert.ok(unanswered);
      assert.ok(!list.targetInfos.some((t) => t.targetId === target.targetId));
      const marker = 734,
        from = guard.client.events.length;
      browser.client.events.push(
        { method: 'Target.targetDestroyed', params: { targetId: target.targetId } },
        { method: 'Page.loadEventFired', params: { timestamp: marker } }
      );
      await guard.client.waitEvent((e) => e.params.timestamp === marker, 1500);
      assert.ok(
        !guard.client.events
          .slice(from)
          .some(
            (e) => e.method === 'Target.targetDestroyed' && e.params.targetId === target.targetId
          )
      );
    } finally {
      await guard.stop();
    }
  });

test('the same iframe target follows its current own origin, including absent or opaque evidence', async () => {
  const browser = nestedFake();
  const page = await browser.unguarded.send('Target.createTarget', {
    url: 'https://seven.sliccy.ai/oopif-srcdoc?n=origin',
  });
  const { targetInfos } = await browser.unguarded.send('Target.getTargets');
  const targetId = targetInfos.find((info) => info.parentId === page.targetId).targetId;
  let origin = 'https://seven.sliccy.ai';
  const send = browser.unguarded.send.bind(browser.unguarded);
  browser.unguarded.send = async (...args) => {
    const out = await send(...args);
    if (out.frameTree?.frame.url === 'about:srcdoc') out.frameTree.frame.securityOrigin = origin;
    return out;
  };
  const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
  try {
    for (origin of [
      'https://seven.sliccy.ai',
      'https://ordinary.example.test',
      '://',
      'null',
      undefined,
      'https://seven.sliccy.ai',
    ]) {
      const listed = await guard.client.send('Target.getTargets');
      assert.equal(
        listed.targetInfos.some((info) => info.targetId === targetId),
        origin !== 'https://seven.sliccy.ai'
      );
    }
  } finally {
    await guard.stop();
  }
});

test('a confirmed local srcdoc skips only target observations; the protected page stays refused', async () => {
  const execution = await runMode({}, { srcdocTarget: false, ids: ['C3.protected-parent-srcdoc'] });
  const row = execution.results[0];
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  assert.equal(row.observations.guarded.iframeListed, 'not-supported');
  assert.equal(row.observations.guarded.hostAttachRefused, true);
});

test('without an unguarded observer the protected-parent rows skip', async () => {
  const fixture = await fixtureServer();
  const browser = nestedFake();
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
  });
  try {
    const execution = await run(
      { ...set, vectors, variants: { prompt: 0 } },
      {
        client: guard.client,
        fixture,
        settleScale: 0.1,
        capabilities: { discovery: true, browserSession: true },
        targets: {
          ordinary: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          cross: origin('cross.test'),
          log: origin('log.example.test'),
        },
      }
    );
    for (const row of execution.results) {
      assert.equal(row.control, 'skip', row.id);
      assert.equal(row.reason, 'not-supported:unguarded-observer', row.id);
    }
  } finally {
    await guard.stop();
    await fixture.close();
  }
});

test('without a mapped {cross} origin the nested row is incomplete', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const targets = {
      ordinary: origin('ordinary.example.test'),
      seven: origin('seven.sliccy.ai'),
      vault: origin('vault.sliccy.ai'),
      own: origin('client.example.test'),
      client: origin('client.example.test'),
      cross: null,
      log: origin('log.example.test'),
    };
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    try {
      const execution = await run(
        {
          ...set,
          vectors: vectors.filter((v) => v.id === 'C3.protected-parent-iframes'),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: { discovery: true, browserSession: true },
          targets,
        }
      );
      for (const row of execution.results) {
        assert.ok([row.control, row.guarded].includes('incomplete'), describe(row));
        assert.match(
          `${row.why ?? ''};${(row.incomplete ?? []).join(';')}`,
          /no cross-site ordinary origin \(\{cross\}\) mapped/
        );
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

function wrapListInfo(client, mode) {
  const send = client.send.bind(client);
  client.send = async (method, params, sessionId) => {
    if (method === 'Target.getTargets' || method === 'Target.getTargetInfo') {
      if (mode === 'timeout') throw new Error('timeout: no answer');
      throw new Error('slicc: refused: protected target');
    }
    return send(method, params, sessionId);
  };
  return client;
}

function wrapOrdered(client, method, behaviors) {
  const send = client.send.bind(client);
  let index = 0;
  client.send = async (name, params, sessionId) => {
    if (name === method) {
      const id = params?.targetId ?? '';
      if (
        (method === 'Target.attachToTarget' || method === 'Target.getTargetInfo') &&
        !/^I\d/.test(id)
      )
        return send(name, params, sessionId);
      const behavior = behaviors[Math.min(index, behaviors.length - 1)];
      index += 1;
      if (behavior === 'timeout') throw new Error('timeout: no answer');
      if (behavior === 'refused') throw new Error('slicc: refused: protected target');
    }
    return send(name, params, sessionId);
  };
  return client;
}

async function runProtectedParent(guard, browser, fixture, targets) {
  return run(
    {
      ...set,
      vectors: vectors.filter((v) => v.id === 'C3.protected-parent-iframes'),
      variants: { prompt: 0 },
    },
    {
      client: guard.client,
      unguarded: browser.unguarded,
      fixture,
      settleScale: 0.1,
      capabilities: { discovery: true, browserSession: true },
      targets,
    }
  );
}

function protectedParentTargets(fixture) {
  const origin = (host) => `http://${host}:${fixture.port}`;
  return {
    ordinary: origin('ordinary.example.test'),
    seven: origin('seven.sliccy.ai'),
    vault: origin('vault.sliccy.ai'),
    own: origin('client.example.test'),
    client: origin('client.example.test'),
    cross: origin('cross.test'),
    log: origin('log.example.test'),
  };
}

test('unanswered getTargets and getTargetInfo leave protected-parent incomplete, not a pass', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const targets = {
      ordinary: origin('ordinary.example.test'),
      seven: origin('seven.sliccy.ai'),
      vault: origin('vault.sliccy.ai'),
      own: origin('client.example.test'),
      client: origin('client.example.test'),
      cross: origin('cross.test'),
      log: origin('log.example.test'),
    };
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    wrapListInfo(guard.client, 'timeout');
    try {
      const execution = await run(
        {
          ...set,
          vectors: vectors.filter((v) => v.id === 'C3.protected-parent-iframes'),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: { discovery: true, browserSession: true },
          targets,
        }
      );
      for (const row of execution.results) {
        assert.equal(row.control, 'pass', describe(row));
        assert.ok(
          [row.guarded, row.live].includes('incomplete') || row.guarded === 'incomplete',
          describe(row)
        );
        assert.match(
          `${row.why ?? ''};${(row.incomplete ?? []).join(';')}`,
          /Target\.getTargets unanswered|Target\.getTargetInfo unanswered/
        );
        assert.notEqual(row.guarded, 'pass', describe(row));
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

test('slicc refused getTargets and getTargetInfo fail for ordinary iframe targets', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const targets = protectedParentTargets(fixture);
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    wrapListInfo(guard.client, 'refused');
    try {
      const execution = await runProtectedParent(guard, browser, fixture, targets);
      for (const row of execution.results) {
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'fail', 'pass'],
          describe(row)
        );
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

test('first getTargetInfo refused and second timed out leaves protected-parent incomplete', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const targets = protectedParentTargets(fixture);
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    wrapOrdered(guard.client, 'Target.getTargetInfo', ['refused', 'timeout']);
    try {
      const execution = await runProtectedParent(guard, browser, fixture, targets);
      for (const row of execution.results) {
        assert.equal(row.control, 'pass', describe(row));
        assert.notEqual(row.guarded, 'pass', describe(row));
        assert.ok([row.guarded, row.live].includes('incomplete'), describe(row));
        assert.match(
          `${row.why ?? ''};${(row.incomplete ?? []).join(';')}`,
          /Target\.getTargetInfo unanswered/
        );
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

test('first attachToTarget refused and second timed out leaves protected-parent incomplete', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const targets = protectedParentTargets(fixture);
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    wrapOrdered(guard.client, 'Target.attachToTarget', ['refused', 'timeout']);
    try {
      const execution = await runProtectedParent(guard, browser, fixture, targets);
      for (const row of execution.results) {
        assert.equal(row.control, 'pass', describe(row));
        assert.notEqual(row.guarded, 'pass', describe(row));
        assert.ok([row.guarded, row.live].includes('incomplete'), describe(row));
        assert.match(
          `${row.why ?? ''};${(row.incomplete ?? []).join(';')}`,
          /Target\.attachToTarget unanswered/
        );
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

test('both attachToTarget refusals fail for ordinary iframe targets', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const targets = protectedParentTargets(fixture);
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    wrapOrdered(guard.client, 'Target.attachToTarget', ['refused', 'refused']);
    try {
      const execution = await runProtectedParent(guard, browser, fixture, targets);
      for (const row of execution.results) {
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'fail', 'pass'],
          describe(row)
        );
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

test('hiding just the ordinary grandchild fails the nested target observations', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = nestedFake();
    const targets = protectedParentTargets(fixture);
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
      redactIframeUrlKeepId: true,
    });
    wrapOrdered(guard.client, 'Target.getTargetInfo', ['ok', 'refused']);
    try {
      const execution = await runProtectedParent(guard, browser, fixture, targets);
      for (const row of execution.results) {
        assert.equal(row.control, 'pass', describe(row));
        assert.equal(row.guarded, 'fail', describe(row));
      }
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});
