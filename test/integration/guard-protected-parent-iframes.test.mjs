import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { judge } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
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

function nestedFake({ srcdocTarget = true, rootLoader, ordinarySibling } = {}) {
  const tabs = new Map();
  const sessions = new Map();
  const connections = [];
  let next = 0;
  const infoOf = (tab) => ({
    targetId: tab.targetId,
    type: tab.type,
    url: tab.url,
    title: tab.title ?? tab.url,
    browserContextId: 'B1',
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
    if (method === 'Target.setDiscoverTargets') {
      conn.discover = Boolean(params.discover);
      return {};
    }
    if (method === 'Target.createTarget') {
      const tab = {
        targetId: `T${++next}`,
        type: 'page',
        url: params.url ?? 'about:blank',
        title: params.url ?? 'about:blank',
        frame: {
          id: `F${++next}`,
          url: params.url ?? 'about:blank',
          ...(rootLoader ? { loaderId: rootLoader } : {}),
        },
        children: [],
      };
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
    if (method === 'Page.enable' || method === 'Runtime.enable' || method === 'Page.navigate')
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
    if (method === 'Runtime.evaluate') {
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

for (const workerRules of [false, true])
  test(
    'a failed iframe target stays discoverable and attachable with sealed content, worker rules=' +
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
      let unreadable = true;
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
        const list = await guard.client.send('Target.getTargets', {});
        const shown = list.targetInfos.find((t) => t.targetId === id);
        assert.equal(shown?.url, ordinary);
        assert.equal(shown?.title, ordinary);
        const { sessionId } = await guard.client.send('Target.attachToTarget', {
          targetId: id,
          flatten: true,
        });
        assert.deepEqual(await guard.client.send('Runtime.enable', {}, sessionId), {});
        await assert.rejects(
          guard.client.send('Runtime.evaluate', { expression: 'location.href' }, sessionId),
          /slicc: refused/
        );
        unreadable = false;
        const released = await guard.client.send('Target.getTargetInfo', { targetId: id });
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

for (const failure of ['attach', 'frame-tree-timeout'])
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
      if (m === 'Page.getFrameTree' && probes.has(s)) {
        unanswered++;
        return new Promise(() => {});
      }
      return send(m, p, s);
    };
    const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
    try {
      const list = await guard.client.send('Target.getTargets', {});
      assert.ok(unanswered);
      assert.ok(!list.targetInfos.some((t) => t.targetId === target.targetId));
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
