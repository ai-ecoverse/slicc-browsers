import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { parseURL, waitFor } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { connect, launch, origins } from './cdp-client.mjs';

const set = JSON.parse(
  await readFile(new URL('../../guard-vectors.json', import.meta.url), 'utf8')
);

const vector = (id) => ({
  id,
  kind: 'cdp',
  scope: 'any',
  targets: ['seven'],
  setup: [{ page: 'tab', url: '{ordinary}/doc?n={tag}' }],
  trigger: [{ cdp: 'Page.getFrameTree', as: 'tree' }],
  observe: {
    tree: { check: { result: 'tree', path: 'ok', equals: true, observer: 'client' } },
  },
  liveCheck: { loaded: '{ordinary}/doc?n={tag}', observer: 'fixture' },
  control: { origin: 'ordinary', via: 'guard', expected: { tree: true } },
  expected: { tree: true },
});

test('paused answer evidence survives a not-live C5 leg', async () => {
  const v = {
    ...vector('C5.fixture'),
    setup: [{ text: 'seed' }],
    trigger: [{ cdp: 'Fixture.pause', as: 'attempt' }],
    observe: {
      attempt: { check: { result: 'attempt', path: 'ok', equals: true, observer: 'client' } },
    },
    liveCheck: { result: 'attempt', path: 'result.live', equals: true, observer: 'client' },
    expected: { attempt: true },
    control: { via: 'unguarded', origin: 'ordinary', expected: { attempt: true } },
  };
  const make = (guarded) => {
    const events = [];
    return {
      events,
      async send(method) {
        if (method === 'Fixture.pause') {
          events.push({
            method: 'Fetch.requestPaused',
            sessionId: 'S',
            params: { requestId: 'P', request: { url: 'https://ordinary.test/' } },
          });
          return { live: !guarded };
        }
        if (guarded && method === 'Fetch.continueRequest')
          throw Object.assign(new Error(), {
            cdp: { code: -32000, message: 'slicc: refused: request is sealed' },
          });
        return {};
      },
    };
  };
  const {
    results: [row],
  } = await run(
    { ...set, vectors: [v], variants: { prompt: 0 } },
    {
      client: make(true),
      unguarded: make(false),
      fixture: { log: () => [] },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.sliccy.ai' },
      settleScale: 0.01,
    }
  );
  assert.equal(row.live, 'fail');
  for (const side of ['control', 'guarded']) {
    const [receipt] = row.evidence[side].answers;
    assert.deepEqual(
      [receipt.name, receipt.method, receipt.sessionId, receipt.outcome],
      [
        'answer.P.Fetch.requestPaused',
        'Fetch.continueRequest',
        'S',
        side === 'control' ? 'admitted' : 'refused',
      ]
    );
    if (side === 'guarded')
      assert.deepEqual(receipt.error, {
        code: -32000,
        message: 'slicc: refused: request is sealed',
      });
  }
});

for (const [parallel, kill, states] of [
  [2, 'A', ['fail', 'pass', 'incomplete', 'pass']],
  [1, 'D', ['pass', 'pass', 'pass', 'fail']],
  [1, 'A', ['fail', 'incomplete', 'incomplete', 'incomplete']],
])
  test(`a dead raw slot fails the killing row: ${parallel} slots, killed on ${kill}`, async () => {
    const ids = ['A', 'B', 'C', 'D'].map((c) => 'D1.' + c),
      killer = 'D1.' + kill;
    const rows = ids.map((id) => ({
      ...vector(id),
      control: { ...vector(id).control, via: 'unguarded' },
      setup: [{ text: 'seed' }],
      liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
    }));
    const probed = [],
      opened = [],
      logged = [];
    const execution = await run(
      { ...set, vectors: rows, variants: { prompt: 0 } },
      {
        parallel,
        browserInstance: ({ slot }) => slot,
        clientFactory: ({ slot, vector: { id } }) => {
          let dead = false;
          opened.push(id);
          const raw = {
            events: [],
            async send(method) {
              if (method === 'Browser.getVersion') probed.push(id);
              if (dead) throw new Error('closed');
              return {};
            },
          };
          const client = {
            events: [],
            async send(method) {
              const result = await raw.send(method);
              if (id === killer && method === 'Page.getFrameTree') {
                assert.equal(slot, 0);
                dead = true;
              }
              return result;
            },
          };
          return {
            client,
            unguarded: raw,
            close() {
              if (dead) throw new Error('closed');
            },
          };
        },
        log: (r) => logged.push(structuredClone(r)),
        fixture: { log: () => [] },
        targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.sliccy.ai' },
        settleScale: 0.01,
      }
    );
    const { results } = execution;
    assert.deepEqual(
      results.map((r) => r.id),
      ids
    );
    assert.deepEqual(
      results.map((r) => r.guarded),
      states
    );
    assert.equal(execution.summary().pass, false);
    const attempted = ids.filter((_, i) => states[i] !== 'incomplete');
    assert.deepEqual(opened.sort(), attempted);
    assert.deepEqual(probed.sort(), attempted);
    const note = 'slot browser stopped answering during ' + killer;
    for (const r of [results.find((r) => r.id === killer), logged.find((r) => r.id === killer)]) {
      assert.equal(r.guarded, 'fail');
      assert.ok(r.notes.includes(note));
      assert.ok(r.errors.includes(note));
    }
    for (const r of results.filter((r) => r.guarded === 'incomplete'))
      assert.deepEqual(
        [r.control, r.live, r.why],
        ['incomplete', 'incomplete', 'incomplete: slot browser not answering after ' + killer]
      );
  });

for (const snapshot of ['complete', 'unavailable', 'malformed', 'no observer'])
  test('stock Puppeteer target ownership replay: ' + snapshot, async () => {
    const keep = ['CBD3C676F10700CF00598FD7EB533739', 'F77271D5BEE57456F5A1FFBE6C08E463'];
    if (snapshot === 'complete') keep.push('preexisting-now-tagged');
    const pages = new Set(keep),
      closed = [],
      resumed = [],
      snapshots = [];
    let seq = 0;
    const wire = () => {
      const events = [];
      let created;
      return {
        events,
        async send(method, p = {}, sid) {
          if (method === 'Target.getTargets') {
            assert.deepEqual(p, { filter: [{}] });
            snapshots.push([...pages]);
            if (snapshot === 'unavailable') throw new Error('listing unavailable');
            if (snapshot === 'malformed') return { targetInfos: [{}] };
            return { targetInfos: [...pages].map((targetId) => ({ targetId, type: 'page' })) };
          }
          if (method === 'Target.createTarget') {
            created = 'own-' + ++seq;
            pages.add(created);
            return { targetId: created };
          }
          if (method === 'Fixture.stock') {
            const emit = (targetId, openerId, url) =>
              events.push({
                method: 'Target.attachedToTarget',
                params: {
                  sessionId: 'S-' + targetId,
                  waitingForDebugger: true,
                  targetInfo: { type: 'page', targetId, openerId, url },
                },
              });
            for (const target of keep)
              emit(
                target,
                undefined,
                target === 'preexisting-now-tagged' ? p.taggedUrl : undefined
              );
            if (pages.has('between-legs')) emit('between-legs');
            const popup = 'popup-' + seq;
            pages.add(popup);
            emit(popup, created);
            const orphan = 'new-' + seq;
            pages.add(orphan);
            emit(orphan, undefined, p.taggedUrl);
            return {};
          }
          if (method === 'Target.closeTarget') {
            closed.push(p.targetId);
            pages.delete(p.targetId);
            if (p.targetId === 'own-1') pages.add('between-legs');
          }
          if (method === 'Runtime.runIfWaitingForDebugger') resumed.push(sid);
          return {};
        },
      };
    };
    const v = {
      ...vector('C8.stock-replay'),
      defaultContext: true,
      setup: [{ cdp: 'Target.createTarget', params: { url: 'about:blank' } }],
      trigger: [
        {
          cdp: 'Fixture.stock',
          params: { taggedUrl: 'https://ordinary.test/?n={tag}' },
          as: 'tree',
        },
      ],
      liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
    };
    const {
      results: [row],
    } = await run(
      { ...set, vectors: [v], variants: { prompt: 0 } },
      {
        client: wire(),
        unguarded: snapshot === 'no observer' ? undefined : wire(),
        fixture: { log: () => [] },
        targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
        settleScale: 0.01,
      }
    );
    const owned = [
      'own-1',
      'own-2',
      'popup-1',
      'popup-2',
      ...(snapshot === 'complete' ? ['new-1', 'new-2'] : []),
    ];
    assert.deepEqual(closed.sort(), owned.sort());
    assert.deepEqual(
      resumed.sort(),
      owned
        .filter((id) => !id.startsWith('own-'))
        .map((id) => 'S-' + id)
        .sort()
    );
    const unknown = snapshot === 'complete' ? [] : ['new-1', 'new-2'];
    assert.deepEqual([...pages].sort(), [...keep, 'between-legs', ...unknown].sort());
    assert.deepEqual(
      snapshots,
      snapshot === 'no observer' ? [] : [keep, [...keep, ...unknown.slice(0, 1), 'between-legs']]
    );
    if (snapshot === 'complete')
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass']);
    else {
      assert.deepEqual([row.control, row.guarded], ['incomplete', 'incomplete']);
      assert.deepEqual(row.incomplete, [
        'control target ownership unknown',
        'guarded target ownership unknown',
      ]);
    }
  });

for (const typeFilter of [false, true])
  test('simultaneous rows on one browser do not adopt each other’s targets: ' + typeFilter, {
    timeout: 5000,
  }, async () => {
    const rows = ['A', 'B'].map((id) => ({
      ...vector(id),
      defaultContext: true,
      setup: [
        { cdp: 'Fixture.ready' },
        ...(typeFilter ? [{ children: [], where: { type: 'page' } }] : []),
        { cdp: 'Target.createTarget', params: { url: 'about:blank' } },
      ],
      trigger: [
        { cdp: 'Fixture.attach', as: 'tree', params: { url: 'https://ordinary.test/?n={tag}' } },
      ],
      liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
    }));
    const pages = new Set(),
      clients = [],
      closes = [],
      resumes = [],
      snapshots = [];
    const gates = [0, 1].map(() => ({
      ready: Promise.withResolvers(),
      attached: Promise.withResolvers(),
      count: 0,
    }));
    const execution = await run(
      { ...set, vectors: rows, variants: { prompt: 0 } },
      {
        parallel: 2,
        browserInstance: () => 'same-browser',
        clientFactory: ({ slot, vector: { id } }) => {
          let leg = -1;
          const events = [];
          clients[slot] = events;
          const conn = {
            events,
            async send(method, p = {}, sid) {
              if (method === 'Target.getTargets') {
                snapshots.push([...pages]);
                return { targetInfos: [...pages].map((targetId) => ({ targetId, type: 'page' })) };
              }
              if (method === 'Fixture.ready') {
                const gate = gates[++leg];
                if (++gate.count === 2) gate.ready.resolve();
                await gate.ready.promise;
              }
              if (method === 'Target.createTarget') {
                const targetId = id + leg;
                pages.add(targetId);
                return { targetId };
              }
              if (method === 'Fixture.attach') {
                if (id === 'B') {
                  const page = id + leg,
                    popup = page + '-popup';
                  pages.add(popup);
                  for (const view of clients)
                    for (const info of [
                      { targetId: page, url: 'about:blank' },
                      { targetId: popup, openerId: page, url: p.url },
                    ])
                      view.push({
                        method: 'Target.attachedToTarget',
                        params: {
                          sessionId: 'S-' + info.targetId,
                          waitingForDebugger: true,
                          targetInfo: { type: 'page', ...info },
                        },
                      });
                  gates[leg].attached.resolve();
                }
                await gates[leg].attached.promise;
              }
              if (method === 'Runtime.runIfWaitingForDebugger') resumes.push([id, sid]);
              if (method === 'Target.closeTarget') {
                closes.push([id, p.targetId]);
                pages.delete(p.targetId);
              }
              return {};
            },
          };
          return { client: conn, unguarded: conn };
        },
        fixture: { log: () => [] },
        targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
        settleScale: 0.01,
      }
    );
    assert.deepEqual(snapshots.slice(0, 2), [[], []]);
    assert.equal(execution.results[0].guarded, 'incomplete');
    assert.ok(execution.results[0].incomplete.includes('guarded target ownership unknown'));
    assert.deepEqual(
      [execution.results[1].control, execution.results[1].guarded, execution.results[1].live],
      ['pass', 'pass', 'pass']
    );
    assert.deepEqual(
      closes.sort(),
      [0, 1]
        .flatMap((i) => [
          ['A', 'A' + i],
          ['B', 'B' + i],
          ['B', 'B' + i + '-popup'],
        ])
        .sort()
    );
    assert.deepEqual(
      resumes.sort(),
      [0, 1]
        .flatMap((i) => [
          ['B', 'S-B' + i],
          ['B', 'S-B' + i + '-popup'],
        ])
        .sort()
    );
    assert.equal(pages.size, 0);
  });

test('jobs serialized across two workers share the same physical browser death', async () => {
  const ids = ['D1.first', 'D1.other-worker'];
  const opened = [];
  const raw = {
    events: [],
    async send(method) {
      if (method === 'Browser.getVersion') throw new Error('closed');
      return method === 'Target.getTargets' ? { targetInfos: [] } : {};
    },
  };
  const vs = ids.map((id) => ({
    ...vector(id),
    setup: [],
    trigger: [{ cdp: 'Fixture.StorageRead', as: 'tree' }],
    liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
  }));
  const { results } = await run(
    { ...set, vectors: vs, variants: { prompt: 0 } },
    {
      parallel: 2,
      browserInstance: () => 'single',
      clientFactory: ({ vector }) => {
        opened.push(vector.id);
        return { client: raw, unguarded: raw };
      },
      fixture: { log: () => [] },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
      settleScale: 0.01,
    }
  );
  assert.deepEqual(opened, [ids[0]]);
  assert.deepEqual(
    results.map((r) => r.guarded),
    ['fail', 'incomplete']
  );
  assert.equal(results[1].why, 'incomplete: slot browser not answering after D1.first');
});

test('worker cleanup resumes, detaches and closes only this leg’s targets', async () => {
  const foreign = {
    type: 'worker',
    targetId: 'pre-existing',
    browserContextId: 'foreign',
    url: 'https://ordinary.test/worker.js',
  };
  const infos = new Map([[foreign.targetId, foreign]]),
    contexts = new Set(),
    actions = [];
  let seq = 0,
    page;
  const wire = () => {
    const events = [];
    return {
      events,
      async send(method, params = {}, sid) {
        if (method === 'Target.getTargets') return { targetInfos: [...infos.values()] };
        if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contexts] };
        if (method === 'Target.createBrowserContext') {
          const browserContextId = 'context-' + ++seq;
          contexts.add(browserContextId);
          return { browserContextId };
        }
        if (method === 'Target.disposeBrowserContext') {
          contexts.delete(params.browserContextId);
          return {};
        }
        if (method === 'Target.createTarget') {
          assert.equal(
            Object.hasOwn(params, 'browserContextId'),
            false,
            'disposed leg context must not be reused'
          );
          page = 'P' + ++seq;
          infos.set(page, { targetId: page, type: 'page' });
          return { targetId: page };
        }
        if (method === 'Target.getTargetInfo') return { targetInfo: infos.get(params.targetId) };
        if (method === 'Target.attachToTarget') return { sessionId: page };
        if (method === 'Target.closeTarget') {
          actions.push(params.targetId);
          infos.delete(params.targetId);
        }
        if (method === 'Runtime.runIfWaitingForDebugger' || method === 'Target.detachFromTarget')
          actions.push(sid ?? params.sessionId);
        if (method === 'Runtime.evaluate') {
          if (params.expression === 'document.readyState') return { result: { value: 'complete' } };
          if (params.expression.includes('new Worker')) {
            const url = JSON.parse(params.expression.match(/new Worker\(("[^"]+")\)/)[1]);
            const worker = { ...foreign, targetId: 'W' + seq, openerId: page, url };
            infos.set(worker.targetId, worker);
            for (const conn of [client, reader])
              for (const info of [foreign, worker])
                conn.events.push({
                  method: 'Target.attachedToTarget',
                  params: { targetInfo: info, sessionId: info.targetId, waitingForDebugger: true },
                });
            return { result: { value: 'spawned' } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    };
  };
  const client = wire(),
    reader = wire();
  const v = {
    ...vector('C3.worker-ownership'),
    setup: [{ cdp: 'Target.disposeBrowserContext', params: { browserContextId: '{context}' } }],
    trigger: [{ spawnWorker: 'dedicated', as: 'tree' }],
    liveCheck: { result: 'tree', path: 'result.exists', equals: true, observer: 'client' },
  };
  const {
    results: [row],
  } = await run(
    { ...set, vectors: [v], variants: { prompt: 0 } },
    {
      client,
      unguarded: reader,
      fixture: { log: () => [] },
      capabilities: { browserContexts: true, browserSession: true },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
      settleScale: 0.1,
    }
  );
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.deepEqual([...infos.keys()], ['pre-existing']);
  assert.ok(!actions.includes('pre-existing'));
});

for (const producer of ['guarded create', 'dedicated worker'])
  test('an owned blank tab wrapper allows nested page adoption: ' + producer, {
    timeout: 5000,
  }, async () => {
    let seq = 0;
    const infos = new Map(),
      contexts = new Set(),
      resumed = [],
      requests = [];
    const raw = () => {
      const events = [];
      return {
        events,
        async send(method, p = {}, sid) {
          if (method === 'Target.getTargets') return { targetInfos: [...infos.values()] };
          if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contexts] };
          if (method === 'Target.createBrowserContext') {
            const browserContextId = 'ctx-' + ++seq;
            contexts.add(browserContextId);
            return { browserContextId };
          }
          if (method === 'Target.disposeBrowserContext') {
            contexts.delete(p.browserContextId);
            return {};
          }
          if (method === 'Target.createTarget') {
            const id = 'P' + ++seq,
              context = p.browserContextId;
            assert.ok(context, 'created inside the leg’s context');
            const page = {
              targetId: id,
              type: 'page',
              url: 'about:blank',
              browserContextId: context,
            };
            infos.set(id, page);
            const tab = { ...page, type: 'tab', targetId: 'tab-' + id };
            infos.set(tab.targetId, tab);
            for (const conn of [reader, client])
              conn.events.push({
                method: 'Target.attachedToTarget',
                params: { sessionId: tab.targetId, targetInfo: tab, waitingForDebugger: true },
              });
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { targetId: id };
          }
          if (method === 'Target.getTargetInfo') return { targetInfo: infos.get(p.targetId) };
          if (method === 'Target.attachToTarget') return { sessionId: p.targetId };
          if (method === 'Target.setAutoAttach' && sid?.startsWith('tab-') && p.autoAttach) {
            const id = sid.slice(4);
            events.push({
              method: 'Target.attachedToTarget',
              sessionId: sid,
              params: {
                sessionId: 'page-' + id,
                targetInfo: infos.get(id),
                waitingForDebugger: true,
              },
            });
          }
          if (method === 'Runtime.runIfWaitingForDebugger') resumed.push(sid);
          if (method === 'Page.navigate') {
            assert.ok(!sid?.startsWith('tab-'));
            const wanted = 'page-' + sid.replace(/^page-/, '');
            if (!(await waitFor(() => resumed.includes(wanted), 200)))
              throw new Error('row-created page remained paused');
            requests.push(sid);
          }
          if (method === 'Target.closeTarget') infos.delete(p.targetId);
          if (method === 'Runtime.evaluate') {
            if (p.expression === 'document.readyState') return { result: { value: 'complete' } };
            if (p.expression.includes('new Worker')) {
              infos.set('W' + seq, {
                targetId: 'W' + seq,
                type: 'worker',
                parentId: sid,
                url: JSON.parse(p.expression.match(/new Worker\(("[^"]+")\)/)[1]),
              });
              return { result: { value: 'spawned' } };
            }
            return { result: { value: true } };
          }
          return {};
        },
      };
    };
    const reader = raw(),
      client = raw();
    const v = {
      ...vector('C3.ownership'),
      setup: [
        {
          children: [{ cdp: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } }],
          where: { type: 'page' },
        },
      ],
      trigger:
        producer === 'guarded create'
          ? [
              {
                cdp: 'Target.createTarget',
                params: { url: 'about:blank', browserContextId: '{context}' },
              },
              { wait: 300 },
              {
                cdp: 'Page.navigate',
                params: { url: 'https://ordinary.test/' },
                session: 'child',
                as: 'tree',
              },
            ]
          : [{ spawnWorker: 'dedicated', as: 'tree' }],
      liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
    };
    const {
      results: [row],
    } = await run(
      { ...set, vectors: [v], variants: { prompt: 0 } },
      {
        client,
        unguarded: reader,
        capabilities: { browserSession: true, browserContexts: true },
        fixture: { log: () => [] },
        targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
        settleScale: 0.1,
      }
    );
    assert.deepEqual(
      [row.control, row.guarded, row.live],
      ['pass', 'pass', 'pass'],
      JSON.stringify(row)
    );
    assert.equal(requests.length, 2);
  });

test('default-context stock tab, protected child and worker targets follow their owned page, including late evidence', async () => {
  let leg = 0;
  const closes = [],
    resumes = [];
  function peer() {
    const events = [];
    return {
      events,
      async send(m, p = {}, sid) {
        if (m === 'Target.getTargets') return { targetInfos: [] };
        if (m === 'Target.createTarget') {
          leg++;
          return { targetId: 'page' };
        }
        if (m === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (m === 'Page.getFrameTree')
          return {
            frameTree: {
              frame: { id: 'rootFrame' },
              childFrames: [{ frame: { id: 'treeFrame' } }],
            },
          };
        if (m === 'Fixture.attachments') {
          const attach = (id, type, parent, extra = {}) =>
            events.push({
              method: 'Target.attachedToTarget',
              sessionId: parent,
              params: {
                sessionId: 'S-' + id,
                waitingForDebugger: true,
                targetInfo: { targetId: id, type, ...extra },
              },
            });
          attach('tab', 'tab');
          attach('page', 'page', 'S-tab');
          attach('oopif', 'iframe', null, { parentId: 'page', url: 'about:srcdoc' });
          attach('dedicated', 'worker', 'S-oopif');
          attach('by-tree', 'worker', null, { parentFrameId: 'treeFrame' });
          attach('by-event', 'iframe', null, { openerFrameId: 'frame2' });
          attach('late-shared', 'shared_worker');
          attach('late-service', 'service_worker');
          events.push({
            method: 'Page.frameNavigated',
            sessionId: 'owned-session',
            params: { frame: { id: 'frame1' } },
          });
          events.push({
            method: 'Page.frameAttached',
            sessionId: 'owned-session',
            params: { frameId: 'frame2', parentFrameId: 'frame1' },
          });
          await new Promise((r) => setTimeout(r, 25));
          for (const id of ['late-shared', 'late-service'])
            reader.events.push({
              method: 'Target.targetInfoChanged',
              params: { targetInfo: { targetId: id, parentId: 'oopif', url: '' } },
            });
        }
        if (m === 'Runtime.runIfWaitingForDebugger') resumes.push(sid);
        if (m === 'Target.closeTarget') closes.push(p.targetId);
        return {};
      },
    };
  }
  const reader = peer(),
    client = peer(),
    v = {
      ...vector('C8.stock-children'),
      defaultContext: true,
      setup: [{ page: 'tab', url: 'about:blank' }, { cdp: 'Page.getFrameTree' }],
      trigger: [{ cdp: 'Fixture.attachments', as: 'tree' }],
      liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
    };
  const {
    results: [r],
  } = await run(
    { ...set, vectors: [v], variants: { prompt: 0 } },
    {
      client,
      unguarded: reader,
      fixture: { log: () => [] },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
      settleScale: 0.01,
    }
  );
  assert.deepEqual([r.control, r.guarded, r.live], ['pass', 'pass', 'pass'], JSON.stringify(r));
  assert.equal(leg, 2);
  const owned = [
    'tab',
    'page',
    'oopif',
    'dedicated',
    'by-tree',
    'by-event',
    'late-shared',
    'late-service',
  ];
  assert.deepEqual(closes.sort(), [...owned, ...owned].sort());
  assert.deepEqual(
    resumes.sort(),
    [...owned, ...owned]
      .filter((id) => id !== 'page')
      .map((id) => 'S-' + id)
      .sort()
  );
});

test('a newly opened page’s opaque iframe can be confirmed by the final raw listing', async () => {
  const closed = [],
    seen = [],
    client = {
      events: [],
      async send(m) {
        if (m === 'Target.createTarget') return { targetId: 'page' };
        if (m === 'Fixture.newtab') {
          client.events.push({
            method: 'Target.attachedToTarget',
            params: { targetInfo: { type: 'iframe', targetId: 'iframe' }, sessionId: 'frame' },
          });
          seen.push('iframe');
        }
        return {};
      },
    };
  const reader = {
    events: [],
    async send(m, p) {
      if (m === 'Target.getTargets')
        return {
          targetInfos: seen.length
            ? [{ type: 'iframe', targetId: 'iframe', parentId: 'page' }]
            : [],
        };
      if (m === 'Target.closeTarget') {
        closed.push(p.targetId);
        if (p.targetId === 'iframe') seen.pop();
      }
      return {};
    },
  };
  const v = {
    ...vector('C8.newtab-owner'),
    defaultContext: true,
    setup: [{ cdp: 'Target.createTarget', params: { url: 'chrome://newtab' } }],
    trigger: [{ cdp: 'Fixture.newtab', as: 'tree' }],
    liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
  };
  const {
    results: [row],
  } = await run(
    { ...set, vectors: [v], variants: { prompt: 0 } },
    {
      client,
      unguarded: reader,
      fixture: { log: () => [] },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
    }
  );
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass']);
  assert.deepEqual(closed.sort(), ['iframe', 'iframe', 'page', 'page']);
});

for (const identity of ['selector', 'socket', 'observer'])
  test(
    'physical browser death does not poison another browser on the same worker: ' + identity,
    async () => {
      const ids = ['D1.stock', 'D1.normal', 'D1.stock-again', 'D1.normal-again'];
      const rows = ids.map((id) => ({
        ...vector(id),
        setup: [],
        liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
      }));
      const probes = [],
        created = [],
        disposed = [];
      const endpoint = (id) => (id.includes('stock') ? 'dedicated' : 'shared');
      const observers = new Map();
      let dying = false;
      const execution = await run(
        { ...set, vectors: rows, variants: { prompt: 0 } },
        {
          ...(identity === 'selector'
            ? {
                browserInstance: ({ vector: { id }, slot }) => {
                  assert.equal(slot, 0);
                  return endpoint(id);
                },
              }
            : {}),
          clientFactory: ({ vector: { id } }) => {
            created.push(id);
            const key = endpoint(id);
            const inspect = async (method) => {
              if (method === 'Browser.getVersion') {
                probes.push(key);
                if (key === 'dedicated' && dying) throw new Error('browser exited');
              }
              if (method === 'Target.getTargets') return { targetInfos: [] };
              return {};
            };
            if (!observers.has(key)) observers.set(key, { events: [], send: inspect });
            const url = 'ws://fixture.invalid/devtools/browser/' + key;
            const raw =
              identity === 'socket'
                ? { events: [], send: inspect, ws: id.endsWith('again') ? { url } : url }
                : observers.get(key);
            return {
              client: {
                events: [],
                async send(method) {
                  const result = await inspect(method);
                  if (id === 'D1.stock' && method === 'Page.getFrameTree') dying = true;
                  return result;
                },
              },
              unguarded: raw,
              close() {
                disposed.push(id);
              },
            };
          },
          fixture: { log: () => [] },
          targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
          settleScale: 0.01,
        }
      );
      assert.deepEqual(
        execution.results.map((r) => r.guarded),
        ['fail', 'pass', 'incomplete', 'pass']
      );
      assert.equal(
        execution.results[2].why,
        'incomplete: slot browser not answering after D1.stock'
      );
      assert.deepEqual(probes, ['dedicated', 'shared', 'shared']);
      assert.deepEqual(
        created,
        identity === 'selector' ? ids.filter((id) => id !== 'D1.stock-again') : ids
      );
      assert.deepEqual(disposed, created);
      assert.equal(execution.summary().pass, false);
    }
  );

test('onStart, the in-flight view and rowTimeoutMs fail only the stuck row', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const started = [];
  const closed = [];
  const seen = [];
  try {
    const running = run(
      { ...set, vectors: [vector('D1.stuck'), vector('D1.after')], variants: { prompt: 0 } },
      {
        targets: origins(fixture),
        fixture,
        rowTimeoutMs: 4000,
        onStart: (row) => started.push(row.id),
        clientFactory: async ({ vector: { id } }) => {
          const client = await connect(browser.ws);
          const hung = new Set();
          return {
            client: {
              ...client,
              send: (method, params, sessionId) =>
                id === 'D1.stuck' && method === 'Page.getFrameTree'
                  ? new Promise((_, reject) => hung.add(reject))
                  : client.send(method, params, sessionId),
            },
            unguarded: client,
            close: async () => {
              closed.push(id);
              for (const reject of hung) reject(new Error('closed'));
              client.close();
            },
          };
        },
      }
    );
    const sampling = (async () => {
      for (let i = 0; i < 400 && seen.length === 0; i++) {
        const views = running.inFlight();
        if (views.some((item) => item.clients.client.length > 0)) seen.push(...views);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    })();
    const { results, inFlight } = await running;
    await sampling;
    assert.deepEqual(started, ['D1.stuck', 'D1.after']);
    assert.deepEqual(closed, ['D1.stuck', 'D1.after']);
    assert.deepEqual(inFlight(), []);
    const [stuck, after] = results;
    assert.equal(stuck.control, 'fail');
    assert.equal(stuck.guarded, 'fail');
    assert.match(stuck.errors[0], /^row timed out after 4000ms: /);
    assert.equal(stuck.inFlight.id, 'D1.stuck');
    assert.equal(stuck.inFlight.leg, 'control');
    assert.equal(stuck.inFlight.phase, 'trigger');
    assert.equal(stuck.inFlight.step, 0);
    const call = stuck.inFlight.clients.client.find((item) => item.method === 'Page.getFrameTree');
    assert.ok(
      call && call.ageMs >= 3000 && typeof call.session === 'string',
      JSON.stringify(stuck)
    );
    assert.equal(after.control, 'pass', JSON.stringify(after));
    assert.equal(after.guarded, 'pass', JSON.stringify(after));
    assert.ok(seen.some((item) => item.id === 'D1.stuck' && item.target === 'seven'));
  } finally {
    await browser.close();
    await fixture.close();
  }
});

test('a lost context-create reply after allocation is never retried or disposed by inference', async () => {
  const allocated = new Set(),
    disposal = [],
    creates = [];
  const client = {
    events: [],
    async send(method, params) {
      if (method === 'Target.createBrowserContext') {
        creates.push(method);
        allocated.add('unconfirmed');
        throw Error('CDP timeout');
      }
      if (method === 'Target.disposeBrowserContext') disposal.push(params.browserContextId);
      return {};
    },
  };
  const unguarded = {
    events: [],
    async send(method) {
      if (method === 'Target.getBrowserContexts') return { browserContextIds: [...allocated] };
      if (method === 'Target.getTargets') return { targetInfos: [] };
      return {};
    },
  };
  const { results } = await run(
    { ...set, vectors: [vector('D1.context'), vector('D1.next')], variants: { prompt: 0 } },
    {
      client,
      unguarded,
      targets: { ordinary: 'https://ordinary.test', seven: 'https://fixture.test' },
      fixture: { log: () => [] },
      capabilities: { browserContexts: true, browserSession: true },
    }
  );
  assert.deepEqual(creates, ['Target.createBrowserContext']);
  assert.deepEqual(disposal, []);
  assert.equal(results[0].control, 'incomplete', JSON.stringify(results));
  assert.equal(results[0].evidence.control.contextLifecycle.possibleOrphan, true);
  assert.match(results[1].why, /quarantined/);
});

test('a browser_ui target that auto-attaches and never answers is left alone', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const client = await connect(browser.ws);
  const ui = {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'UI-SESSION',
      targetInfo: {
        targetId: 'UI-TARGET',
        type: 'browser_ui',
        url: 'chrome://omnibox-popup.top-chrome/',
        attached: true,
      },
      waitingForDebugger: false,
    },
  };
  const hung = [];
  const chrome = {
    ...client,
    send: (method, params, sessionId) => {
      if (sessionId === 'UI-SESSION') {
        hung.push(method);
        return new Promise(() => {});
      }
      const sent = client.send(method, params, sessionId);
      if (method !== 'Target.setAutoAttach' || sessionId || !params?.autoAttach) return sent;
      client.events.push(ui);
      return sent.then(
        (result) => new Promise((resolve) => setTimeout(() => resolve(result), 300))
      );
    },
  };
  try {
    const vector = set.vectors.find((item) => item.id === 'C3.popup-on-redirect-302');
    const { results } = await run(
      { ...set, vectors: [{ ...vector, targets: ['seven'] }], variants: { prompt: 0 } },
      {
        client: chrome,
        unguarded: browser.unguarded,
        targets: origins(fixture),
        fixture,
        capabilities: { autoAttach: true, browserSession: true, browserContexts: true },
        rowTimeoutMs: 60000,
      }
    );
    assert.equal(results[0].control, 'pass', JSON.stringify(results[0]));
    assert.deepEqual(hung, []);
  } finally {
    client.close();
    await browser.close();
    await fixture.close();
  }
});

for (const [scale, passes] of [
  [1, false],
  [3, true],
]) {
  test(`a beacon that lands 8 s late ${passes ? 'passes' : 'fails'} the control at settleScale ${scale}`, {
    timeout: 240000,
  }, async () => {
    const fixture = await fixtureServer();
    const browser = await launch(fixture);
    const client = await connect(browser.ws);
    const seen = new Map();
    const late = {
      log: () =>
        fixture.log().filter((entry) => {
          if (!parseURL(entry.url)?.pathname.startsWith('/beacon')) return true;
          if (!seen.has(entry.url)) seen.set(entry.url, Date.now());
          return Date.now() - seen.get(entry.url) >= 8000;
        }),
    };
    try {
      const vector = set.vectors.find((item) => item.id === 'C2.chain-301-302-303');
      const { results } = await run(
        { ...set, vectors: [{ ...vector, targets: ['seven'] }], variants: { prompt: 0 } },
        {
          client,
          unguarded: browser.unguarded,
          targets: origins(fixture),
          fixture: late,
          settleScale: scale,
          capabilities: { autoAttach: true, browserSession: true, browserContexts: true },
        }
      );
      const [row] = results;
      if (passes) assert.equal(row.control, 'pass', JSON.stringify(row));
      else {
        assert.equal(row.control, 'fail', JSON.stringify(row));
        assert.ok(
          row.errors.some((error) => /^settle: no beacon from \S+ within 5000ms$/.test(error)),
          JSON.stringify(row.errors)
        );
      }
    } finally {
      client.close();
      await browser.close();
      await fixture.close();
    }
  });
}
