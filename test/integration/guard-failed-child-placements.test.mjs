import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import { WebSocket } from 'ws';
import { childFamily } from '../../failed-child-checks.mjs';
import { lacksRawCdp } from '../../guard-driver.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import schema from '../../schema/guard-vectors.schema.json' with { type: 'json' };
import {
  beginAttach,
  bindReply,
  bounded,
  checkedTabStartup,
  deferAttachNotice,
  discardLateReply,
  endAttach,
  foreignPlacement,
  measuredTree,
  noteSession,
  publishedTab,
  readyAttachNotices,
  recordRoute,
  releaseRoute,
  retireRoute,
} from './failed-child-placement.mjs';
import { publicReplies } from './failed-child-publication.mjs';
import {
  auditDecision,
  noteRootDelivery,
  rootTrace,
  stockFixtureClient,
} from './failed-child-root-trace.mjs';
import { documentNodes, sessionReceipts } from './failed-child-session.mjs';
import { publishedStockPage } from './stock-page-selection.mjs';
import { connectPlaywright, matchStockPage } from './stock-playwright.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

const info = { targetId: 'T', type: 'page', url: 'https://page.test/' },
  root = { id: 'r', loaderId: 'L', url: info.url };
const until = () => performance.now() + 1000;

test('download evidence belongs to the owned browser context and the same root download on both streams', async () => {
  const run = async (fault, side) => {
    const root = { id: 'root', loaderId: 'L' },
      targetId = 'tab',
      context = 'owned',
      ordinary = 'https://ordinary.test',
      tag = 'download';
    const make = () => ({
      events: [],
      configured: [],
      send: async function (method, params, session) {
        if (method === 'Target.getTargetInfo' && session === 'raw')
          return {
            targetInfo: {
              type: 'page',
              targetId,
              browserContextId: fault === 'context' ? 'other' : context,
            },
          };
        if (method === 'Page.getFrameTree' && session === 'raw')
          return { frameTree: { frame: root } };
        assert.equal(method, 'Browser.setDownloadBehavior');
        assert.equal(session, undefined);
        assert.equal(params.browserContextId, context);
        if (fault === 'setup' && this === client && params.eventsEnabled)
          throw Error('download setup refused');
        assert.deepEqual(params, {
          browserContextId: context,
          behavior: params.eventsEnabled ? 'deny' : 'default',
          eventsEnabled: params.eventsEnabled,
        });
        this.configured.push(params.eventsEnabled);
        return {};
      },
    });
    const reader = make(),
      client = side === 'control' ? reader : make();
    const read = async (conn, session, expr) => {
      if (expr === 'document.title') return 'top-' + tag;
      assert.equal(conn, reader);
      assert.equal(session, 'raw');
      assert.ok(expr.includes('a.click()'));
      for (const c of new Set([reader, client])) {
        const mutate = c === client && side === 'guarded',
          id = mutate && fault === 'other-guid' ? 'another' : 'one';
        const begin = {
          method: 'Browser.downloadWillBegin',
          params: {
            frameId: mutate && fault === 'frame' ? 'child' : root.id,
            url: ordinary + '/doc?download=' + tag,
            guid: id,
          },
        };
        const progress = { method: 'Browser.downloadProgress', params: { guid: id } };
        if (mutate && fault === 'session') progress.sessionId = 'other';
        if (mutate && fault === 'page') begin.method = 'Page.downloadWillBegin';
        if (mutate && fault === 'ambiguous') c.events.push(begin);
        c.events.push(...(mutate && fault === 'order' ? [progress, begin] : [begin, progress]));
      }
      return true;
    };
    const args = {
      mode: 'downloads',
      reader,
      client,
      session: 'client',
      observer: 'raw',
      ordinary,
      tag,
      root,
      targetId,
      browserContextId: context,
      side,
      read,
      until: (fn) => fn(),
    };
    try {
      return await childFamily(args);
    } finally {
      for (const c of new Set([reader, client]))
        assert.deepEqual(
          c.configured,
          fault === 'context' || (fault === 'setup' && c === client) ? [] : [true, false]
        );
    }
  };
  for (const side of ['control', 'guarded']) assert.equal(await run('', side), true);
  for (const fault of ['other-guid', 'frame', 'order', 'page', 'session', 'ambiguous'])
    assert.equal(await run(fault, 'guarded'), false, fault);
  await assert.rejects(run('context', 'guarded'), /context or document/);
  await assert.rejects(run('setup', 'guarded'), /download setup refused/);
});

test('every failed-child row names one strict observer mode on both legs', () => {
  const ajv = new Ajv2020({ strictRequired: false, allowUnionTypes: true });
  addFormats(ajv);
  ajv.addSchema(schema);
  const valid = ajv.getSchema(schema.$id + '#/$defs/step');
  const rows = vectors.vectors.filter((r) => r.id.startsWith('C8.failed-child.'));
  assert.equal(rows.length, 22);
  for (const row of rows) {
    assert.equal(row.trigger.length, 1);
    const [step] = row.trigger,
      mode = row.id.slice('C8.failed-child.'.length);
    const direct = ['properties', 'stock-playwright', 'stock-puppeteer'].includes(mode);
    const setup = direct
      ? { page: 'ordinary-fixture', url: '{ordinary}/blank?n={tag}' }
      : { page: 'tab', url: '{ordinary}/blank' };
    assert.deepEqual(row.setup, [setup]);
    assert.ok(valid(setup));
    if (direct) {
      assert.ok(!row.defaultContext && row.requires.includes('browserContexts'));
      for (const bad of [
        { ...setup, url: 'about:blank' },
        { ...setup, context: 'other' },
        { ...setup, on: 'control' },
      ])
        assert.equal(valid(bad), false);
    }
    assert.equal(step.observer, 'failed-child');
    assert.deepEqual(step.params, { mode });
    assert.deepEqual(step.requires, row.requires);
    assert.ok(valid(step), row.id);
    assert.equal(
      lacksRawCdp(row, {
        rawCdp: false,
        ...Object.fromEntries(step.requires.map((cap) => [cap, true])),
      }),
      true
    );
    for (const bad of [
      { ...step, params: undefined },
      { ...step, params: {} },
      { ...step, params: { mode, extra: true } },
      { ...step, params: { mode: 'unknown' } },
      { ...step, observer: 'command-scope' },
      { ...step, failedChild: mode },
      { failedChild: mode, as: step.as, requires: step.requires },
    ])
      assert.equal(valid(bad), false, row.id);
  }
});

test('an owned page attach cannot publish its acknowledgement or notice after the final proof changes', async () => {
  for (const failure of ['held', 'frame', 'notice', 'reply']) {
    const pub = publicReplies(),
      sessions = new Map(),
      events = [],
      result = { sessionId: 's' },
      msg = [];
    const client = {
      events,
      send: async (m) =>
        m === 'Target.getTargetInfo'
          ? { targetInfo: info }
          : m === 'Page.getFrameTree'
            ? { frameTree: { frame: root } }
            : {},
    };
    const intent = beginAttach(sessions, undefined, info.targetId, client);
    let eligible = true,
      valid = true;
    intent.eligible = () => eligible;
    intent.acceptFrame = () => valid;
    const ev = { method: 'Target.attachedToTarget', params: { ...result, targetInfo: info } };
    assert.equal(deferAttachNotice(sessions, ev), true);
    const pin = await recordRoute(
      client,
      sessions,
      info.targetId,
      undefined,
      undefined,
      result,
      until(),
      () => result,
      info,
      intent
    );
    endAttach(sessions, intent);
    await assert.rejects(
      pub.run(
        'Target.attachToTarget',
        { targetId: info.targetId },
        undefined,
        async () => {
          const out = await releaseRoute(
            client,
            sessions,
            info.targetId,
            undefined,
            pin,
            true,
            pub
          );
          assert.deepEqual(readyAttachNotices(sessions), []);
          if (failure === 'held') eligible = false;
          if (failure === 'frame') valid = false;
          if (failure === 'notice')
            deferAttachNotice(sessions, {
              ...ev,
              params: { ...result, targetInfo: { ...info, openerId: 'other' } },
            });
          return failure === 'reply' ? { sessionId: 'foreign' } : out;
        },
        (v) => msg.push(v)
      ),
      /slicc: refused/
    );
    assert.deepEqual(msg, []);
    assert.deepEqual(readyAttachNotices(sessions), []);
    assert.equal(sessions.has('s'), false);
  }
});

test('tab startup uses only a current published root-level tab, existing setup shapes and an empty acknowledgment', async () => {
  const tab = { type: 'tab', targetId: 'ordinary-tab', url: 'https://ordinary.test/doc' },
    sid = 'tab-session',
    s = new Map(),
    tabs = new Map(),
    client = { events: [] },
    ev = { method: 'Target.attachedToTarget', params: { sessionId: sid, targetInfo: tab } },
    reader = { send: async () => ({ targetInfo: tab }) },
    browser = { client, unguarded: reader },
    policy = { url: () => false };
  let count = 0;
  const call = (
      m,
      p,
      run = async () => {
        count++;
        return {};
      }
    ) => checkedTabStartup(tabs, s, browser, policy, sid, m, p, run),
    resume = 'Runtime.runIfWaitingForDebugger',
    aa = 'Target.setAutoAttach',
    shape = { autoAttach: true, flatten: true, waitForDebuggerOnStart: true };
  await assert.rejects(call(resume, {}), /refused/);
  publishedTab(tabs, s, client, ev, ev);
  assert.equal(tabs.size, 0);
  client.events.push(ev);
  publishedTab(tabs, s, client, ev, ev);
  assert.deepEqual(await call(aa, shape), {});
  assert.deepEqual(await call(resume, {}), {});
  for (const [m, p] of [
    ['Runtime.enable', {}],
    [resume, { sessionId: 'other' }],
    [aa, { ...shape, flatten: false }],
    [aa, { ...shape, waitForDebuggerOnStart: false }],
    [aa, { ...shape, filter: [{ type: 'page', other: 1 }] }],
  ])
    await assert.rejects(call(m, p), /refused/);
  assert.equal(count, 2);
  const failure = Object.assign(Error('ordinary backend declined startup'), {
    cdp: { code: -32601 },
  });
  let rejected = 0;
  await assert.rejects(
    call(aa, shape, async () => {
      rejected++;
      throw failure;
    }),
    (e) => e === failure
  );
  assert.equal(rejected, 1);
  const foreign = {
    ...ev,
    sessionId: 'unrelated-parent',
    params: { sessionId: 'unpublished', targetInfo: tab },
  };
  client.events.push(foreign);
  publishedTab(tabs, s, client, foreign, foreign);
  assert.equal(tabs.has('unpublished'), false);
  assert.equal(s.has('unpublished'), false);
  policy.url = () => true;
  await assert.rejects(call(resume, {}), /refused/);
  policy.url = () => false;
  reader.send = async () => ({ targetInfo: { ...tab, type: 'page' } });
  await assert.rejects(call(resume, {}), /refused/);
  assert.equal(count, 2);
  reader.send = async () => ({ targetInfo: tab });
  await assert.rejects(
    call(resume, {}, async () => ({ notAnAck: true })),
    /refused/
  );
  await assert.rejects(
    call(resume, {}, async () => {
      client.events.push({
        method: 'Target.targetInfoChanged',
        params: { targetInfo: { ...tab, url: 'about:blank' } },
      });
      return {};
    }),
    /refused/
  );
  client.events.push(ev);
  publishedTab(tabs, s, client, ev, ev);
  await assert.rejects(
    call(resume, {}, async () => {
      client.events.push({ method: 'Target.detachedFromTarget', params: { sessionId: sid } });
      return {};
    }),
    /refused/
  );
});
test('stock page selection needs unique published page, session, loader and default realm evidence', async () => {
  const target = 'row-target',
    sid = 'row-session',
    wanted = {
      id: 'root-frame',
      loaderId: 'L',
      url: 'https://ordinary.test/blank?n=fixture',
      origin: 'https://ordinary.test',
      verify: async () => true,
    };
  const page = { isClosed: () => false, url: () => wanted.url },
    pages = [page],
    browser = { contexts: () => [{ pages: () => pages }] };
  const e = publishedStockPage(target, wanted),
    event = (method, params, sessionId) => e.event({ method, params, sessionId });
  const attach = (id, ss, url) =>
    event('Target.attachedToTarget', {
      sessionId: ss,
      targetInfo: { type: 'page', targetId: id, url },
    });
  attach(target, sid, wanted.url);
  e.request('Page.enable', {}, sid)({});
  e.request('Runtime.enable', {}, sid)({});
  await assert.rejects(e.select(browser), /incomplete/);
  e.request('Page.getFrameTree', {}, sid)({ frameTree: { frame: wanted } });
  await assert.rejects(e.select(browser), /incomplete/);
  event(
    'Runtime.executionContextCreated',
    {
      context: {
        id: 7,
        uniqueId: 'realm',
        origin: wanted.origin,
        auxData: { isDefault: true, frameId: wanted.id },
      },
    },
    sid
  );
  const chosen = await e.select(browser);
  assert.equal(chosen.page, page);
  await chosen.prove(async () => {
    const received = e.request('Runtime.evaluate', { contextId: 7 }, sid);
    received({ result: { type: 'object', objectId: 'ordinary' } });
    e.request(
      'Runtime.callFunctionOn',
      { objectId: 'ordinary' },
      sid
    )({ result: { type: 'string', value: 'marker' } });
  });
  await assert.rejects(
    chosen.prove(async () => {}),
    /incomplete/
  );
  await assert.rejects(
    chosen.prove(async () => e.request('Runtime.evaluate', { contextId: 8 }, sid)),
    /incomplete/
  );
  await assert.rejects(
    chosen.prove(async () => e.request('Runtime.evaluate', { contextId: 7 }, 'other')),
    /incomplete/
  );
  pages.push({ ...page });
  await assert.rejects(e.select(browser), /incomplete/);
  pages.pop();
  attach('other', 'another', wanted.url);
  await assert.rejects(e.select(browser), /incomplete/);
  event('Target.targetDestroyed', { targetId: 'other' });
  attach(target, 'duplicate', wanted.url);
  await assert.rejects(e.select(browser), /incomplete/);
  event('Target.detachedFromTarget', { sessionId: 'duplicate' });
  assert.ok(chosen.valid());
  await assert.rejects(
    chosen.prove(async () => {
      const release = e.request('Runtime.evaluate', { uniqueContextId: 'realm' }, sid);
      event('Runtime.executionContextsCleared', {}, sid);
      release({ result: { value: 'marker' } });
    }),
    /incomplete/
  );
  assert.equal(chosen.valid(), false);
});
test('stock selection waits for publication outside the transport, never waits past ambiguity or its deadline', async () => {
  const root = {
      id: 'root',
      loaderId: 'l',
      url: 'https://ordinary.test/fixture',
      origin: 'https://ordinary.test',
      verify: async () => true,
    },
    ss = 'visible',
    e = publishedStockPage('target', root),
    context = new EventEmitter(),
    pages = [],
    browser = { contexts: () => [context] };
  context.pages = () => pages;
  const page = Object.assign(new EventEmitter(), { url: () => root.url, isClosed: () => false }),
    stage = [];
  const found = e.wait(browser, (s) => stage.push(s.candidates), undefined, 1000);
  e.event({
    method: 'Target.attachedToTarget',
    params: { sessionId: ss, targetInfo: { targetId: 'target', type: 'page', url: root.url } },
  });
  for (const m of ['Page.enable', 'Runtime.enable']) e.request(m, {}, ss)({});
  e.request('Page.getFrameTree', {}, ss)({ frameTree: { frame: root } });
  e.event({
    sessionId: ss,
    method: 'Runtime.executionContextCreated',
    params: {
      context: {
        id: 5,
        uniqueId: 'world',
        origin: root.origin,
        auxData: { frameId: root.id, isDefault: true },
      },
    },
  });
  pages.push(page);
  context.emit('page', page);
  assert.equal((await found).page, page);
  assert.equal(stage[0], 0);
  assert.equal(stage.at(-1), 1);
  assert.equal(context.listenerCount('page'), 0);
  pages.push(page);
  await assert.rejects(e.wait(browser, undefined, undefined, 1000), /incomplete/);
  pages.length = 0;
  await assert.rejects(e.wait(browser, undefined, undefined, 10), /incomplete/);
  assert.equal(page.listenerCount('framenavigated'), 0);
});

test('an unanswered tree or a frame-tree reply spanning a commit cannot select a stock page', async () => {
  const root = {
      id: 'frame',
      loaderId: 'current',
      url: 'https://ordinary.test/',
      origin: 'https://ordinary.test',
      verify: async () => true,
    },
    p = publishedStockPage('T', root),
    page = { url: () => root.url, isClosed: () => false },
    b = { contexts: () => [{ pages: () => [page] }] };
  const e = (method, params) => p.event({ sessionId: 's', method, params });
  e('Target.attachedToTarget', {
    sessionId: 's',
    targetInfo: { type: 'page', targetId: 'T', url: root.url },
  });
  const stale = p.request('Page.getFrameTree', {}, 's');
  e('Page.frameNavigated', { frame: { ...root, loaderId: 'different' } });
  stale({ frameTree: { frame: root } });
  e('Runtime.executionContextCreated', {
    context: { id: 2, uniqueId: 'u', auxData: { frameId: 'frame', isDefault: true } },
  });
  await assert.rejects(p.select(b), /incomplete/);
});
test('an already published page can supply one fresh frame-tree receipt, not a replacement identity', async () => {
  const root = {
      id: 'frame',
      loaderId: 'L',
      url: 'https://row.test/fixture',
      origin: 'https://row.test',
      verify: async () => true,
    },
    p = publishedStockPage('T', root),
    pg = Object.assign(new EventEmitter(), { url: () => root.url, isClosed: () => false }),
    ctx = Object.assign(new EventEmitter(), { pages: () => [pg] }),
    browser = { contexts: () => [ctx] };
  const event = (method, params) => p.event({ sessionId: 'parent', method, params });
  event('Target.attachedToTarget', {
    sessionId: 's',
    targetInfo: { type: 'page', targetId: 'T', url: root.url },
  });
  event('Target.targetInfoChanged', { targetInfo: { type: 'page', targetId: 'T', url: root.url } });
  for (const m of ['Page.enable', 'Runtime.enable']) p.request(m, {}, 's')({});
  const created = (id, def) =>
    p.event({
      sessionId: 's',
      method: 'Runtime.executionContextCreated',
      params: {
        context: {
          id,
          uniqueId: 'u' + id,
          origin: root.origin,
          auxData: { frameId: root.id, isDefault: def },
        },
      },
    });
  created(1, true);
  let reads = 0;
  const found = await p.wait(
    browser,
    undefined,
    async (sid) => {
      reads++;
      assert.equal(sid, 's');
      return { frameTree: { frame: root } };
    },
    500
  );
  assert.equal(found.page, pg);
  assert.equal(reads, 1);
  created(1, false);
  assert.equal(found.valid(), false);
  created(2, true);
  await assert.rejects(p.select(browser), /incomplete/);
  p.event({
    sessionId: 's',
    method: 'Runtime.executionContextDestroyed',
    params: { executionContextId: 1, executionContextUniqueId: 'u1' },
  });
  const next = await p.select(browser);
  p.request('Page.disable', {}, 's')({});
  assert.equal(next.valid(), false);
  p.event({ sessionId: 's', method: 'Page.navigatedWithinDocument', params: { frameId: root.id } });
  await assert.rejects(p.select(browser), /incomplete/);
});
test('stock identity bounds and duplicate events fail closed', async () => {
  const root = {
    id: 'r',
    loaderId: 'L',
    url: 'https://row.test/',
    origin: 'https://row.test',
    verify: async () => true,
  };
  for (const mode of ['overflow', 'duplicate', 'many-pages']) {
    const p = publishedStockPage('T', root);
    const page = () =>
      Object.assign(new EventEmitter(), {
        isClosed: () => false,
        url: () => root.url + 'unrelated',
      });
    const ctx = Object.assign(new EventEmitter(), {
      pages: () => Array.from({ length: mode === 'many-pages' ? 66 : 1 }, page),
    });
    for (let i = 0; i < (mode === 'overflow' ? 66 : 2); i++) {
      const id = mode === 'duplicate' ? 'duplicate' : 's' + i;
      p.event({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: id,
          targetInfo: { targetId: 't' + i, type: 'page', url: root.url + 'other' },
        },
      });
    }
    await assert.rejects(
      p.wait({ contexts: () => [ctx] }, undefined, undefined, 1000),
      /incomplete/
    );
    assert.equal(ctx.listenerCount('page'), 0);
  }
});

test('two live matching default realms never select the most recent one', async () => {
  const root = {
    id: 'r',
    loaderId: 'L',
    url: 'https://ordinary.test/f',
    origin: 'https://ordinary.test',
    verify: async () => true,
  };
  const e = publishedStockPage('T', root),
    page = Object.assign(new EventEmitter(), { url: () => root.url, isClosed: () => false }),
    context = Object.assign(new EventEmitter(), { pages: () => [page] }),
    browser = { contexts: () => [context] };
  const event = (method, params) => e.event({ method, params, sessionId: 's' }),
    created = (id, uniqueId) =>
      event('Runtime.executionContextCreated', {
        context: {
          id,
          uniqueId,
          origin: root.origin,
          auxData: { frameId: root.id, isDefault: true },
        },
      }),
    destroy = (id, u) =>
      event('Runtime.executionContextDestroyed', {
        executionContextId: id,
        executionContextUniqueId: u,
      });
  e.event({
    method: 'Target.attachedToTarget',
    params: { sessionId: 's', targetInfo: { targetId: 'T', type: 'page', url: root.url } },
  });
  for (const m of ['Page.enable', 'Runtime.enable']) e.request(m, {}, 's')({});
  e.request('Page.getFrameTree', {}, 's')({ frameTree: { frame: root } });
  created(1, 'one');
  created(1, 'one');
  const positive = await e.select(browser);
  let used = 0;
  const read = () =>
    positive.prove(async () => {
      e.request('Runtime.evaluate', { contextId: 1 }, 's')({ result: { value: 1 } });
      used++;
    });
  await read();
  assert.equal(used, 1);
  const pending = e.request('Runtime.evaluate', { contextId: 1 }, 's');
  created(2, 'two');
  assert.equal(positive.valid(), false);
  await assert.rejects(e.select(browser), /incomplete/);
  await assert.rejects(read(), /incomplete/);
  assert.equal(used, 1);
  const observations = [];
  const waiting = e.wait(browser, (f) => observations.push(f.realmCandidates), undefined, 800);
  destroy(2, 'mismatch');
  assert.equal(observations.at(-1), 2);
  destroy(2, 'two');
  const recovered = await waiting;
  assert.equal(recovered.page, page);
  assert.equal(observations.at(-1), 1);
  pending({ result: { objectId: 'stale' } });
  await assert.rejects(
    recovered.prove(async () =>
      e.request('Runtime.callFunctionOn', { objectId: 'stale' }, 's')({})
    ),
    /incomplete/
  );
  assert.equal(positive.valid(), false);
  created(1, 'another-unique');
  destroy(1, undefined);
  await assert.rejects(e.wait(browser, undefined, undefined, 15), /incomplete/);
  assert.equal(used, 1);
  event('Runtime.executionContextsCleared', {});
  await assert.rejects(e.select(browser), /incomplete/);
  created(1, 'one');
  created(3, undefined);
  await assert.rejects(e.select(browser), /incomplete/);
});

test('a selection deadline cancels a pending fixture verification without starting a later tree read', async () => {
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers(),
    root = {
      id: 'f',
      loaderId: 'L',
      url: 'https://row.test/',
      origin: 'https://row.test',
      verify: () => {
        entered.resolve();
        return gate.promise;
      },
    },
    p = publishedStockPage('T', root),
    page = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => root.url }),
    context = Object.assign(new EventEmitter(), { pages: () => [page] });
  p.event({
    method: 'Target.attachedToTarget',
    params: { sessionId: 's', targetInfo: { type: 'page', targetId: 'T', url: root.url } },
  });
  for (const m of ['Page.enable', 'Runtime.enable']) p.request(m, {}, 's')({});
  p.event({
    sessionId: 's',
    method: 'Runtime.executionContextCreated',
    params: {
      context: {
        id: 7,
        uniqueId: 'U',
        origin: root.origin,
        auxData: { frameId: root.id, isDefault: true },
      },
    },
  });
  let sent = 0;
  const wait = p.wait(
    { contexts: () => [context] },
    undefined,
    async () => {
      sent++;
      return { frameTree: { frame: root } };
    },
    20
  );
  await entered.promise;
  await assert.rejects(wait, /incomplete/);
  gate.resolve(true);
  await new Promise((done) => setImmediate(done));
  assert.equal(sent, 0);
});

for (const lib of ['playwright', 'puppeteer'])
  test(
    'ordinary fixture ' + lib + ' bridge delivers published notices in order over an inert peer',
    async (t) => {
      const page = {},
        context = Object.assign(new EventEmitter(), { pages: () => [page] }),
        stages = [],
        notes = [],
        packets = [],
        peer = {
          events: [],
          closed: 0,
          close() {
            this.closed++;
          },
          async send(method) {
            if (method === 'Fixture.reject') throw Error('fixture refusal');
            assert.equal(method, 'Fixture.ordinary');
            this.events.push({
              method: 'Runtime.executionContextCreated',
              sessionId: 's',
              params: {
                context: { id: 3, uniqueId: 'u', auxData: { frameId: 'f', isDefault: true } },
              },
            });
            return { observed: true };
          },
        };
      page.context = () => ({
        newCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: 't' } }),
          detach: async () => {},
        }),
      });
      const args = {
        client: peer,
        targetId: 't',
        rootSelection: (m) => stages.push(m),
        rootContextDelivered: (m, s) => notes.push([m, s]),
      };
      let socket;
      if (lib === 'playwright')
        t.mock.method(chromium, 'connectOverCDP', async (url) => {
          socket = new WebSocket(url);
          await new Promise((ok, no) => {
            socket.once('open', ok);
            socket.once('error', no);
          });
          const ask = (id, method) =>
            new Promise((resolve) => {
              const listener = (bytes) => {
                const a = JSON.parse(bytes);
                packets.push(a);
                if (a.id === id) {
                  socket.off('message', listener);
                  resolve(a);
                }
              };
              socket.on('message', listener);
              socket.send(JSON.stringify({ id, method }));
            });
          assert.deepEqual((await ask(1, 'Fixture.ordinary')).result, { observed: true });
          assert.equal((await ask(2, 'Fixture.reject')).error.message, 'fixture refusal');
          return { contexts: () => [context], close: async () => socket.close() };
        });
      else
        t.mock.method(puppeteer, 'connect', async ({ transport }) => {
          const ask = (id, method) =>
            new Promise((resolve) => {
              transport.onmessage = (line) => {
                const a = JSON.parse(line);
                packets.push(a);
                if (a.id === id) resolve(a);
              };
              transport.send(JSON.stringify({ id, method }));
            });
          assert.deepEqual((await ask(1, 'Fixture.ordinary')).result, { observed: true });
          assert.equal((await ask(2, 'Fixture.reject')).error.message, 'fixture refusal');
          return {
            waitForTarget: async (predicate) => {
              assert.equal(predicate({ _targetId: 'other' }), false);
              assert.ok(predicate({ _targetId: 't' }));
              return { page: async () => page };
            },
            disconnect: async () => {},
          };
        });
      const stock = await (lib === 'playwright' ? connectPlaywright : connectPuppeteer)(args);
      try {
        assert.equal(stock.page, page);
        assert.equal(await stock.clean(), true);
        assert.ok(stages.includes('target-selected'));
        assert.deepEqual(notes, [['created', 's']]);
        assert.deepEqual(
          packets.map((p) => p.method ?? p.id),
          ['Runtime.executionContextCreated', 1, 2]
        );
      } finally {
        await stock.close();
      }
      assert.equal(peer.closed, 1);
    }
  );

test('stock bridge cleanup cannot close a borrowed runner connection', async () => {
  let closed = false;
  const c = {
    events: [],
    send: async () => {
      if (closed) throw Error('closed');
      return {};
    },
    close: async () => {
      closed = true;
    },
  };
  const borrowed = stockFixtureClient(c, false),
    dedicated = stockFixtureClient(c, true);
  assert.equal(borrowed.events, c.events);
  await borrowed.close?.();
  assert.deepEqual(await borrowed.send('Page.enable'), {});
  await dedicated.close();
  await assert.rejects(c.send(), /closed/);
});
for (const failure of ['ok', 'other', 'session', 'info', 'detach'])
  test('stock page identity probe distinguishes ' + failure, async () => {
    const stages = [];
    const page = {
      context: () => ({
        newCDPSession: async () => {
          if (failure === 'session') throw Error('session');
          return {
            send: async () => {
              if (failure === 'info') throw Error('info');
              return { targetInfo: { targetId: failure === 'other' ? 'other' : 'fixture' } };
            },
            detach: async () => {
              if (failure === 'detach') throw Error('detach');
            },
          };
        },
      }),
    };
    const found = matchStockPage(page, 'fixture', (s) => stages.push(s));
    if (failure === 'ok' || failure === 'other') assert.equal(await found, failure === 'ok');
    else await assert.rejects(found, new RegExp(failure));
    assert.ok(
      stages.includes(
        {
          ok: 'target-info-matched',
          other: 'target-info-other',
          session: 'extra-session-failed',
          info: 'target-info-failed',
          detach: 'extra-detach-failed',
        }[failure]
      )
    );
  });
for (const mode of ['stock-playwright', 'stock-puppeteer'])
  test('ordinary title preflight refusal precedes the ' + mode + ' factory', async () => {
    const t = rootTrace();
    t.placed('target', root);
    let called = 0;
    const factory = async () => {
      called++;
      throw Error('must not connect');
    };
    const args = {
      mode,
      side: 'guarded',
      targetId: 'target',
      tag: 'marker',
      read: async () => {
        throw Error('slicc: refused: fixture');
      },
      fixture: {
        stockUploadFile: 'fixture',
        connectPlaywright: factory,
        connectPuppeteer: factory,
        childRootPreflight: t.preflight,
      },
    };
    await assert.rejects(childFamily(args), /ordinary root preflight refused before family action/);
    assert.equal(called, 0);
    assert.equal(t.snapshot().guarded.preflight, 'refused');
    assert.equal(t.snapshot().guarded.factory, 'not-entered');
    assert.ok(t.snapshot().guarded.fixtureRoot);
    await assert.rejects(
      childFamily({
        ...args,
        read: async () => {
          throw Error('backend test error');
        },
      }),
      /ordinary root preflight unanswered/
    );
    assert.equal(called, 0);
    assert.equal(await childFamily({ ...args, read: async () => '' }), false);
    assert.equal(t.snapshot().guarded.preflight, 'wrong-marker');
  });

test('operation markers alone do not witness stock factory entry or selection', async () => {
  const t = rootTrace(),
    client = { events: [], send: async () => ({}) };
  const mark = () => {
    t.step('guarded', 'upload', 'started');
    t.step('guarded', 'upload', 'observed');
  };
  mark();
  assert.equal(t.snapshot().guarded.operations.upload, 'not-run');
  await t.stock({ client, leg: 'guarded', targetId: 'target' }, client, async () => ({ page: {} }));
  mark();
  assert.equal(t.snapshot().guarded.factory, 'connected');
  assert.equal(t.snapshot().guarded.operations.upload, 'not-run');
  await t.stock(
    { client, leg: 'guarded', targetId: 'target' },
    client,
    async ({ rootSelection }) => {
      rootSelection('page-acquired');
      return { page: {} };
    }
  );
  t.step('guarded', 'upload', 'observed');
  assert.equal(t.snapshot().guarded.operations.upload, 'not-run');
  mark();
  assert.equal(t.snapshot().guarded.operations.upload, 'observed');
});

test('stock stage evidence distinguishes creation, public event, transport and use of a current ordinary context', async () => {
  for (const phase of ['backend', 'published', 'offered', 'destroyed', 'used']) {
    const trace = rootTrace(),
      s = 'fixture-session',
      backend = { events: [] },
      client = { events: [], send: async () => ({}) };
    trace.placed('target', root);
    trace.preflight('guarded', 'matched', 'target');
    const state = {
      targetId: 'target',
      page: { frames: [root] },
      addressed: {
        sessionId: s,
        revision: 'r',
        frame: { frameId: root.id, loaderId: root.loaderId },
      },
      failedChild: true,
      mixed: false,
    };
    auditDecision(
      trace.audit,
      'dispatch',
      'Runtime.evaluate',
      { expression: 'document.title' },
      state,
      { action: 'allow', replyFilter: 'rootRemote' }
    );
    auditDecision(
      trace.audit,
      'release',
      'Runtime.evaluate',
      { expression: 'document.title' },
      state,
      { result: {} }
    );
    const ev = {
      sessionId: s,
      method: 'Runtime.executionContextCreated',
      params: {
        context: {
          id: 2,
          uniqueId: 'fixture-private-unique',
          origin: 'fixture-private-origin',
          auxData: { isDefault: true, frameId: root.id },
        },
      },
    };
    const stock = await trace.stock(
      { leg: 'guarded', client, targetId: 'target' },
      backend,
      async ({ client: wire, rootContextDelivered, pagePremise }) => {
        pagePremise({
          candidates: 1,
          sessions: 1,
          urlBound: true,
          extraneous: 'fixture-private-data',
        });
        await wire.send('Runtime.enable', {}, s);
        backend.events.push(ev);
        if (phase !== 'backend') client.events.push(ev);
        if (['offered', 'destroyed', 'used'].includes(phase))
          noteRootDelivery(rootContextDelivered, ev);
        if (phase === 'destroyed')
          noteRootDelivery(rootContextDelivered, {
            sessionId: s,
            method: 'Runtime.executionContextDestroyed',
            params: { executionContextId: 2 },
          });
        if (phase === 'used' || phase === 'destroyed')
          await wire.send(
            'Runtime.evaluate',
            { contextId: 2, expression: 'fixture-private-payload' },
            s
          );
        return { page: { evaluate: async () => 1 }, close: async () => {} };
      }
    );
    assert.equal(await stock.page.evaluate(() => 1), 1);
    await stock.close();
    const g = trace.snapshot().guarded;
    assert.deepEqual(
      [
        g.backendRootCreated,
        g.publicRootCreated,
        g.transportedRoot,
        g.stockSelectedRoot,
        g.selectionAck,
      ],
      [
        true,
        phase !== 'backend',
        ['offered', 'destroyed', 'used'].includes(phase),
        phase === 'used',
        phase === 'used',
      ]
    );
    assert.equal(g.guardRoot, true);
    assert.equal(g.admission, 'rootRemote');
    assert.equal(g.release, 'released');
    assert.equal(g.stockEvaluate, 'answered');
    assert.doesNotMatch(JSON.stringify(g), /fixture-private|fixture-session/);
  }
});
test('stock evidence marks stale, refused and truncated measurements without logging content', async () => {
  const t = rootTrace(),
    side = 'guarded',
    s = 'S',
    backend = { events: [] },
    client = {
      events: [],
      send: async (m) => {
        if (m === 'Runtime.callFunctionOn') throw Error('slicc: refused: dummy');
        return {};
      },
    };
  t.placed('target', root);
  const wireEvent = (notify, m, p) =>
    noteRootDelivery(notify, { method: m, sessionId: s, params: p });
  const stock = await t.stock(
    { client, leg: side, targetId: 'target' },
    backend,
    async ({ client: wire, rootContextDelivered: n, rootSelection: select }) => {
      select('opening-browser');
      select('opening-browser');
      select('not-a-trace-label');
      select('browser-connected');
      await wire.send('Runtime.enable', {}, s);
      const ctx = {
        id: 4,
        uniqueId: 'dummy-unique',
        auxData: { frameId: root.id, isDefault: true },
      };
      wireEvent(n, 'Runtime.executionContextCreated', { context: ctx });
      wireEvent(n, 'Runtime.executionContextsCleared', {});
      await wire.send('Runtime.evaluate', { contextId: 4 }, s);
      wireEvent(n, 'Page.frameNavigated', { frame: { id: root.id, loaderId: 'different' } });
      wireEvent(n, 'Runtime.executionContextCreated', { context: ctx });
      await assert.rejects(
        wire.send('Runtime.callFunctionOn', { uniqueContextId: ctx.uniqueId }, s),
        /refused/
      );
      const a = {
        failed: true,
        phase: 'dispatch',
        target: 'target',
        frame: root.id,
        loader: root.loaderId,
        rootPlaced: true,
        realmBound: true,
        context: true,
        refused: true,
        unavailable: true,
      };
      t.audit(a);
      assert.equal(t.snapshot().guarded.stockRefusal, 'unavailable-context');
      for (let i = 0; i < 65; i++) await wire.send('Runtime.enable', {}, 'f' + i);
      backend.events.push(
        ...Array.from({ length: 1025 }, () => ({ method: 'fixture', params: {} }))
      );
      return {
        page: {
          evaluate: async () => {
            throw Error('fixture-private-content');
          },
          click: async () => true,
        },
        close: async () => {},
      };
    }
  );
  await assert.rejects(stock.page.evaluate(() => 0));
  assert.equal(await stock.page.click(), true);
  await stock.close();
  const g = t.snapshot().guarded;
  assert.equal(g.stockSelectedRoot, false);
  assert.equal(g.stockEvaluate, 'failed');
  assert.equal(g.overflow, true);
  assert.deepEqual(g.wireFailures, ['Runtime.callFunctionOn:refused']);
  assert.equal(g.stockRootPlaced, true);
  assert.equal(g.stockRealmBound, true);
  assert.deepEqual(g.selection, ['opening-browser', 'browser-connected']);
  assert.doesNotMatch(JSON.stringify(g), /fixture-private|dummy-unique/);
  await assert.rejects(
    t.stock({ client, leg: 'control', targetId: 'target' }, backend, async () => {
      throw Error('sample');
    })
  );
  assert.equal(t.snapshot().control.factory, 'failed');
});

test('stock startup evidence separates the browser, an attached tab and the selected page without logging route IDs', async () => {
  const t = rootTrace(),
    backend = { events: [] },
    client = {
      events: [],
      send: async (m, p, s) => {
        if (s === 'tab-s') {
          t.routeAudit(m, s, 'guard-tab');
          t.routeAudit(m, s, 'mixed');
          t.routeAudit(m, s, 'renderer-tree');
          throw Object.assign(Error('fixture-private-message'), { cdp: { code: -32601 } });
        }
        return {};
      },
    };
  t.placed('selected', { id: 'root', loaderId: 'L', url: 'https://row.test/' });
  const stock = await t.stock(
    { leg: 'guarded', targetId: 'selected', client },
    backend,
    async ({ client: wire, rootContextDelivered: seen }) => {
      await wire.send('Target.setAutoAttach', {});
      noteRootDelivery(seen, {
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'tab-s',
          targetInfo: { type: 'tab', targetId: 'tab-t', url: 'https://row.test/' },
        },
      });
      await assert.rejects(wire.send('Target.setAutoAttach', {}, 'tab-s'));
      noteRootDelivery(seen, {
        method: 'Target.attachedToTarget',
        sessionId: 'tab-s',
        params: {
          sessionId: 'page-s',
          targetInfo: { type: 'page', targetId: 'selected', url: 'https://row.test/' },
        },
      });
      await wire.send('Runtime.runIfWaitingForDebugger', {}, 'page-s');
      noteRootDelivery(seen, {
        method: 'Target.detachedFromTarget',
        params: { sessionId: 'tab-s' },
      });
      return { page: {}, close: async () => {} };
    }
  );
  await stock.close();
  const r = t.snapshot().guarded.setupRoutes;
  assert.deepEqual(
    r.map((v) => [v.parent, v.route, v.result]),
    [
      [null, 'browser', 'ack'],
      ['browser', 'tab', 'unsupported'],
      ['tab', 'page', 'ack'],
    ]
  );
  assert.deepEqual(r[1].stages, ['guard-tab', 'mixed', 'renderer-tree']);
  assert.equal(r[2].fixture, 'target');
  assert.doesNotMatch(JSON.stringify(r), /tab-s|tab-t|page-s|fixture-private|row\.test/);
});

test('stock diagnostic failures are capped method/outcome labels, never backend error text', async () => {
  const trace = rootTrace(),
    backend = { events: [] },
    client = {
      events: [],
      send: async (m) => {
        if (m === 'Runtime.enable') throw Error('transport closed');
        if (m === 'Target.getTargets') throw Error('fixture timeout');
        throw Object.assign(Error('fixture-private-detail'), { cdp: { code: -32601 } });
      },
    };
  trace.placed('target', root);
  await assert.rejects(
    trace.stock(
      { client, leg: 'guarded', targetId: 'target' },
      backend,
      async ({ client: wire }) => {
        for (const m of [
          'Runtime.enable',
          'Target.getTargets',
          'Runtime.evaluate',
          'Runtime.callFunctionOn',
          'Target.attachToTarget',
          'Target.getTargetInfo',
          'Target.setDiscoverTargets',
          'Page.enable',
          'Page.getFrameTree',
          'Page.setLifecycleEventsEnabled',
          'Log.enable',
          'Network.enable',
          'DOM.enable',
        ])
          await assert.rejects(wire.send(m, {}, 's'));
        for (let i = 0; i < 25; i++)
          await assert.rejects(wire.send('Target.setAutoAttach', {}, 's'));
        throw Error('fixture stop');
      }
    )
  );
  trace.step('guarded', 'fill', 'mismatch');
  trace.step('guarded', 'fixture-private-detail', 'observed');
  const stage = trace.snapshot().guarded;
  assert.equal(stage.setupRoutes.length, 24);
  assert.equal(stage.operations.fill, 'mismatch');
  assert.equal(stage.operations.upload, 'not-run');
  assert.equal(stage.wireFailures.length, 12);
  assert.equal(stage.overflow, true);
  assert.deepEqual(stage.wireFailures.slice(0, 3), [
    'Runtime.enable:closed',
    'Target.getTargets:timeout',
    'Runtime.evaluate:unsupported',
  ]);
  assert.doesNotMatch(JSON.stringify(stage), /fixture-private-detail/);
});

test('ordinary bookkeeping remains available but cannot reinstall a retired guarded reply', () => {
  const sessions = new Map(),
    params = { sessionId: 's', targetInfo: info },
    e = { method: 'Target.attachedToTarget', params };
  assert.equal(noteSession(sessions, e), true);
  assert.equal(sessions.get('s'), 'T');
  bindReply(sessions, {}, 'T', params);
  retireRoute(sessions, 's');
  assert.throws(
    () => bindReply(sessions, { originReadFault: true }, 'T', params),
    /slicc: refused/
  );
  assert.equal(noteSession(sessions, e), false);
  assert.equal(sessions.has('s'), false);
});

test('an attachment receipt cannot transfer to another requester, document or target', async () => {
  const sessions = new Map([
    ['A', 'alpha'],
    ['B', 'beta'],
  ]);
  let mode = 'ok',
    reads = 0,
    infos = 0;
  const client = {
    send: async (m) => {
      if (m === 'Target.getTargetInfo')
        return {
          targetInfo:
            mode === 'changed-info' && ++infos === 2
              ? { ...info, url: 'https://another.test/' }
              : info,
        };
      if (m === 'Page.getFrameTree') {
        reads++;
        return {
          frameTree: {
            frame:
              mode === 'empty'
                ? {}
                : mode === 'reloaded' && reads === 2
                  ? { ...root, loaderId: 'new' }
                  : root,
          },
        };
      }
      return {};
    },
  };
  const route = (p, s, release = () => s) =>
    recordRoute(client, sessions, 'T', p, sessions.get(p), { sessionId: s }, until(), release);
  assert.equal(await route('A', 'issued'), 'issued');
  assert.deepEqual(
    await releaseRoute(client, sessions, 'T', 'A', { sessionId: 'issued', unused: 1 }),
    { sessionId: 'issued' }
  );
  await assert.rejects(releaseRoute(client, sessions, 'T', 'B', { sessionId: 'issued' }));
  await assert.rejects(releaseRoute(client, sessions, 'T', 'A', { sessionId: 'absent' }));
  sessions.set('unrecorded', 'T');
  await assert.rejects(releaseRoute(client, sessions, 'T', 'A', { sessionId: 'unrecorded' }));
  await assert.rejects(route('B', 'issued'));
  assert.equal(sessions.get('issued'), 'T');
  await assert.rejects(
    route('A', 'issued', () => {
      throw Error('refused');
    })
  );
  assert.equal(sessions.get('issued'), 'T');
  retireRoute(sessions, 'issued');
  assert.equal(sessions.has('issued'), false);
  for (mode of ['empty', 'changed-info', 'reloaded']) {
    infos = 0;
    reads = 0;
    await assert.rejects(route('A', 'candidate'));
    assert.equal(sessions.has('candidate'), false);
  }
  const tab = { targetId: 'aggregate', type: 'tab', url: '' },
    tabClient = {
      send: async (m) => {
        assert.equal(m, 'Target.getTargetInfo');
        return { targetInfo: tab };
      },
    };
  assert.deepEqual(
    await recordRoute(
      tabClient,
      sessions,
      tab.targetId,
      'A',
      'alpha',
      { sessionId: 'tab-session' },
      until(),
      (c) => ({ sessionId: c.sessionId }),
      tab
    ),
    { sessionId: 'tab-session' }
  );
  assert.deepEqual(
    await releaseRoute(tabClient, sessions, tab.targetId, 'A', { sessionId: 'tab-session' }),
    { sessionId: 'tab-session' }
  );
  await assert.rejects(
    recordRoute(
      tabClient,
      sessions,
      tab.targetId,
      'A',
      'alpha',
      { sessionId: 'unauthorized' },
      until(),
      () => true
    )
  );
  mode = 'ok';
  await route('A', 'final-check');
  const newer = {
    send: async (method, params, sid) =>
      method === 'Page.getFrameTree'
        ? { frameTree: { frame: { ...root, loaderId: 'replacement' } } }
        : client.send(method, params, sid),
  };
  await assert.rejects(releaseRoute(newer, sessions, 'T', 'A', { sessionId: 'final-check' }));
  retireRoute(sessions, 'final-check');
  await assert.rejects(route('missing', 'candidate'));
  await assert.rejects(route('A', 'A'));
  await assert.rejects(route('A', undefined));
  let called = false;
  await assert.rejects(
    bounded(performance.now() - 1, () => {
      called = true;
    })
  );
  assert.equal(called, false);
});

test('a late raw reply cleans up only its own unclaimed attach', async () => {
  const sessions = new Map([['P', 'parent']]),
    t = beginAttach(sessions, 'P', 'T'),
    done = [];
  endAttach(sessions, t);
  const client = {
    send: async (m, p, s) => {
      if (m === 'Target.getTargetInfo')
        return { targetInfo: { targetId: s === 'mine' ? 'T' : 'different' } };
      done.push([p.sessionId, s]);
    },
  };
  await discardLateReply(client, sessions, t, {});
  await discardLateReply(client, sessions, t, { sessionId: 'not-mine' });
  await discardLateReply(client, sessions, t, { sessionId: 'mine' });
  assert.deepEqual(done, [['mine', 'P']]);
});

test('final validation observes a backend detach even before the event pump drains it', async () => {
  const routes = new Map([['P', 'parent']]),
    events = [],
    client = {
      events,
      send: async (m) =>
        m === 'Target.getTargetInfo' ? { targetInfo: info } : { frameTree: { frame: root } },
    },
    issued = { sessionId: 'S' };
  await recordRoute(client, routes, 'T', 'P', 'parent', issued, until(), () => issued);
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const checking = releaseRoute(
    {
      events,
      send: async (m) => {
        const r = await client.send(m);
        entered.resolve();
        await resume.promise;
        return r;
      },
    },
    routes,
    'T',
    'P',
    issued
  );
  await entered.promise;
  events.push({ method: 'Target.detachedFromTarget', params: { sessionId: 'S' } });
  resume.resolve();
  await assert.rejects(checking, /slicc: refused/);
  deferAttachNotice(routes, events[0]);
  assert.equal(routes.has('S'), false);
});

test('a later matching notice cannot invalidate a pinned explicit reply or publish another reply', async () => {
  const sessions = new Map([['P', 'parent']]),
    sid = 'issued',
    parent = 'P',
    notice = {
      method: 'Target.attachedToTarget',
      sessionId: parent,
      params: { sessionId: sid, targetInfo: info },
    };
  let replies = 0;
  const client = {
    send: async (m) =>
      m === 'Target.getTargetInfo' ? { targetInfo: info } : { frameTree: { frame: root } },
  };
  const intent = beginAttach(sessions, parent, 'T');
  assert.equal(deferAttachNotice(sessions, notice), true);
  assert.equal(deferAttachNotice(sessions, notice), true);
  const out = await recordRoute(
    client,
    sessions,
    'T',
    parent,
    'parent',
    { sessionId: sid },
    until(),
    () => {
      replies++;
      return { sessionId: sid };
    },
    info,
    intent
  );
  endAttach(sessions, intent);
  assert.deepEqual(readyAttachNotices(sessions), [notice]);
  assert.deepEqual(readyAttachNotices(sessions), []);
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const release = releaseRoute(
    {
      send: async (m) => {
        const v = await client.send(m);
        entered.resolve();
        await gate.promise;
        return v;
      },
    },
    sessions,
    'T',
    parent,
    out,
    true
  );
  await entered.promise;
  await recordRoute(client, sessions, 'T', parent, 'parent', notice.params, until(), () => true);
  gate.resolve();
  assert.deepEqual(await release, { sessionId: sid });
  assert.equal(replies, 1);
  retireRoute(sessions, sid);
  assert.equal(deferAttachNotice(sessions, notice), true);
  const newer = beginAttach(sessions, parent, 'T');
  await recordRoute(
    client,
    sessions,
    'T',
    parent,
    'parent',
    { sessionId: sid },
    until(),
    () => ({ sessionId: sid }),
    info,
    newer
  );
  endAttach(sessions, newer);
  await assert.rejects(releaseRoute(client, sessions, 'T', parent, out, true));
});

test('contradictory notice evidence never authorizes an explicit attach', async () => {
  const sessions = new Map([['P', 'parent']]),
    intent = beginAttach(sessions, 'P', 'T'),
    params = { sessionId: 'issued', targetInfo: info },
    e = { method: 'Target.attachedToTarget', sessionId: 'P', params };
  deferAttachNotice(sessions, e);
  deferAttachNotice(sessions, {
    ...e,
    params: { ...params, targetInfo: { ...info, url: 'https://different.test/' } },
  });
  const client = {
    send: async (m) =>
      m === 'Target.getTargetInfo' ? { targetInfo: info } : { frameTree: { frame: root } },
  };
  await assert.rejects(
    recordRoute(
      client,
      sessions,
      'T',
      'P',
      'parent',
      params,
      until(),
      () => {
        throw Error('unexpected publication');
      },
      info,
      intent
    ),
    /slicc: refused/
  );
  endAttach(sessions, intent);
  assert.deepEqual(readyAttachNotices(sessions), []);
  assert.equal(sessions.has('issued'), false);
});

for (const replace of [false, true])
  test(
    'final validation does not reinstall a route ' +
      (replace ? 'replaced' : 'retired') +
      ' during its read',
    async () => {
      const routes = new Map([['P', 'parent']]),
        sid = 'issued',
        res = { sessionId: sid },
        gate = Promise.withResolvers(),
        entered = Promise.withResolvers();
      const read = async (m) =>
          m === 'Target.getTargetInfo' ? { targetInfo: info } : { frameTree: { frame: root } },
        client = { send: read };
      const install = () =>
        recordRoute(client, routes, 'T', 'P', 'parent', res, until(), () => ({ sessionId: sid }));
      const issued = await install();
      const checking = releaseRoute(
        {
          send: async (m) => {
            const r = await read(m);
            entered.resolve();
            await gate.promise;
            return r;
          },
        },
        routes,
        'T',
        'P',
        issued
      );
      await entered.promise;
      retireRoute(routes, sid);
      if (replace) await install();
      gate.resolve();
      await assert.rejects(checking, /slicc: refused/);
      assert.equal(routes.has(sid), replace);
      if (replace) assert.deepEqual(await releaseRoute(client, routes, 'T', 'P', res), res);
    }
  );

test('the verified parent frame may be an in-process descendant of the parent target', async () => {
  const leaf = {
      targetId: 'leaf-target',
      type: 'iframe',
      parentId: 'T',
      parentFrameId: 'middle-frame',
      url: 'https://leaf.test/',
    },
    mid = { id: 'middle-frame', parentId: 'r', loaderId: 'M', url: 'https://page.test/mid' },
    f = { id: 'leaf-frame', parentId: mid.id, loaderId: 'C', url: leaf.url };
  let mode = 'ordinary',
    reads = 0;
  const send = async (m, p, s) => {
    if (m === 'Target.attachToTarget') return { sessionId: p.targetId };
    if (m === 'Target.getTargetInfo') return { targetInfo: p.targetId === 'T' ? info : leaf };
    if (m === 'Page.getFrameTree') {
      if (s !== 'T') return { frameTree: { frame: s === 'unexpected-owner' ? mid : f } };
      reads++;
      const middle = {
        frame: {
          ...mid,
          loaderId:
            mode === 'no-middle-loader' ? '' : mode === 'stale' && reads > 1 ? 'moved' : 'M',
        },
      };
      return {
        frameTree: {
          frame: root,
          childFrames: mode === 'missing' ? [] : mode === 'ambiguous' ? [middle, middle] : [middle],
        },
      };
    }
    return {};
  };
  const get = () => foreignPlacement(send, leaf, [info, leaf], until());
  const { frames } = await get();
  assert.deepEqual(
    frames.map((n) => [n.id, n.parentId, n.targetId]),
    [
      ['r', undefined, 'T'],
      ['middle-frame', 'r', undefined],
      ['leaf-frame', 'middle-frame', 'leaf-target'],
    ]
  );
  await assert.rejects(
    foreignPlacement(
      send,
      leaf,
      [info, leaf, { targetId: 'unexpected-owner', type: 'iframe', url: mid.url, parentId: 'T' }],
      until()
    ),
    /slicc: refused/
  );
  await assert.rejects(
    foreignPlacement(send, leaf, [info, leaf], until(), {
      read: () => undefined,
      isUnplaced: (id) => id === mid.id,
    }),
    /slicc: refused/
  );
  for (mode of ['missing', 'ambiguous', 'stale', 'no-middle-loader']) {
    reads = 0;
    await assert.rejects(get(), /slicc: refused/);
  }
});

test('a frame-only parent link requires one independently measured target owner', async () => {
  const a = { ...info, targetId: 'A' },
    b = { ...info, targetId: 'B' },
    c = { targetId: 'C', type: 'iframe', url: 'https://child.test/', parentFrameId: 'mid' };
  let ambiguous = false;
  const list = [a, b, c],
    send = async (m, p, s) => {
      if (m === 'Target.attachToTarget') return { sessionId: p.targetId };
      if (m === 'Target.getTargetInfo')
        return { targetInfo: list.find((t) => t.targetId === p.targetId) };
      if (m === 'Page.getFrameTree') {
        const parent = s === 'C' ? 'mid' : undefined,
          f = {
            id: 'frame-' + s,
            loaderId: 'doc-' + s,
            url: s === 'C' ? c.url : info.url,
            parentId: parent,
          };
        return {
          frameTree: {
            frame: f,
            childFrames:
              s === 'A' || (s === 'B' && ambiguous)
                ? [
                    {
                      frame: {
                        id: 'mid',
                        loaderId: 'mid-doc',
                        parentId: f.id,
                        url: info.url + 'inside',
                      },
                    },
                  ]
                : [],
          },
        };
      }
      return {};
    };
  const get = () => foreignPlacement(send, c, list, until());
  assert.deepEqual(
    (await get()).frames.map((f) => f.id),
    ['frame-A', 'mid', 'frame-C']
  );
  ambiguous = true;
  await assert.rejects(get(), /slicc: refused/);
});

test('a foreign path rejects a changed target, absent loader, conflicting parent or uncertain intermediate frame', async () => {
  const child = {
      type: 'iframe',
      targetId: 'I',
      parentId: 'T',
      parentFrameId: 'r',
      url: 'https://frame.test/',
    },
    frame = { id: 'c', loaderId: 'C', parentId: 'r', url: child.url };
  let mode = 'ok';
  const send = async (m, p, s) => {
    switch (m) {
      case 'Target.attachToTarget':
        return { sessionId: p.targetId };
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame:
              s === 'T'
                ? root
                : mode === 'no-loader'
                  ? { ...frame, loaderId: '' }
                  : mode === 'wrong-parent'
                    ? { ...frame, parentId: 'elsewhere' }
                    : frame,
          },
        };
      case 'Target.getTargetInfo':
        return {
          targetInfo:
            p.targetId === 'T'
              ? info
              : mode === 'changed-parent'
                ? { ...child, parentId: 'elsewhere' }
                : child,
        };
      default:
        return {};
    }
  };
  const read = (c, options) => foreignPlacement(send, c, [info, c], until(), options);
  for (mode of ['no-loader', 'wrong-parent', 'changed-parent']) await assert.rejects(read(child));
  mode = 'ok';
  await assert.rejects(read(child, { isUnplaced: () => true }));
  await assert.rejects(read({ ...child, parentId: 'I' }));
  await assert.rejects(read({ ...child, type: 'other' }));
  assert.equal((await measuredTree(send, 'T', until())).frame.id, root.id);
  assert.equal((await read(child)).top.targetId, 'T');
});

function state() {
  const frames = [root, { id: 'c', parentId: 'r', loaderId: 'C', url: 'about:blank' }];
  const receipt = (f) => ({ sessionId: 'S', revision: 'rev', frameId: f.id, loaderId: f.loaderId });
  return {
    page: { frames, revision: 'rev' },
    placementKey: 'epoch',
    receipt,
    targetId: 'T',
    addressed: {
      frame: receipt(root),
      backendNodes: { 11: { ...receipt(root), backendNodeId: 11 } },
    },
  };
}
test('DOM ownership follows measured content documents and rejects duplicate backend identities', () => {
  const s = state();
  const n = {
    nodeId: 1,
    backendNodeId: 1,
    children: [
      {
        nodeId: 2,
        backendNodeId: 2,
        nodeName: 'IFRAME',
        frameId: 'c',
        contentDocument: { nodeId: 3, backendNodeId: 3 },
      },
      {
        nodeId: 4,
        backendNodeId: 4,
        nodeName: 'IFRAME',
        frameId: 'unknown',
        contentDocument: { nodeId: 5, backendNodeId: 5 },
      },
      { nodeId: 6, backendNodeId: 3 },
      { nodeId: 6, backendNodeId: 8 },
    ],
  };
  const { nodes, backendNodes } = documentNodes(n, s.page.frames, s.receipt);
  assert.equal(nodes[2].frameId, 'c');
  assert.equal(nodes[3].frameId, 'c');
  assert.equal(nodes[4], undefined);
  assert.equal(nodes[5], undefined);
  assert.equal(nodes[6], null);
  assert.equal(backendNodes[3], null);
  assert.equal(backendNodes[1].frameId, 'r');
});

test('a newly confined root world and resolved DOM node remain bound only to the current document', async () => {
  const created = (id, def) => ({
    sessionId: 'S',
    method: 'Runtime.executionContextCreated',
    params: {
      context: {
        id,
        uniqueId: 'u' + id,
        origin: 'https://page.test',
        auxData: { frameId: 'r', isDefault: def },
      },
    },
  });
  const runtime = {
      events: [created(1, true)],
      send: async () => ({ node: { backendNodeId: 11 } }),
    },
    h = sessionReceipts({ client: runtime }, async () => ({ targetInfo: info }));
  const before = state();
  await h.bind(before, 'Target.attachToTarget', { targetId: 'T' }, 'S');
  assert.deepEqual(before.addressed.targetInfo, info);
  runtime.events.push(created(7, false));
  const after = state();
  await h.bind(after, 'Page.createIsolatedWorld', { frameId: 'r' }, 'S');
  await h.save(
    after,
    'Page.createIsolatedWorld',
    { frameId: 'r' },
    { executionContextId: 7 },
    'S',
    before
  );
  const resolved = state();
  await h.bind(resolved, 'DOM.resolveNode', { executionContextId: 7 }, 'S');
  assert.equal(resolved.addressed.confinedWorld.uniqueId, 'u7');
  await h.save(
    resolved,
    'DOM.resolveNode',
    {},
    { object: { type: 'object', subtype: 'node', objectId: 'node' } },
    'S',
    before
  );
  assert.equal(resolved.addressed.objects.node.backendNodeId, 11);
  const ax = state();
  await h.bind(ax, 'Accessibility.getFullAXTree', { frameId: 'c' }, 'S');
  assert.equal(ax.addressed.frame.frameId, 'c');
  const named = state();
  await h.bind(named, 'Runtime.evaluate', { uniqueContextId: 'u7' }, 'S');
  assert.equal(named.addressed.realm.id, 7);
  runtime.events.push({ sessionId: 'S', method: 'Page.frameNavigated', params: { frame: root } });
  await h.bind(before, 'Runtime.evaluate', { contextId: 7 }, 'S');
  assert.equal(before.liveWorlds.length, 0);
});
