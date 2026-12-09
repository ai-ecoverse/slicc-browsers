import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { run } from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const { protectedOrigins } = JSON.parse(
  await readFile(new URL('../../catalog.json', import.meta.url))
);
const origin = (host) => `http://${host}:5710`;
const targets = {
  ordinary: origin('ordinary.example.test'),
  vault: origin('vault.sliccy.ai'),
  client: origin('client.example.test'),
};
const errorPage = 'chrome-error://chromewebdata/';
const sealedRefusal =
  "slicc: refused: the target shows Chrome's error page for a protected URL, which names it; slicc only lets a page navigate, reload or close it";
const secret = 'SECRET-5710';
const beacon = (url) => new URL(url).pathname === '/live';
const guardedBeacon = (url) => beacon(url) && url.includes('-guarded-');

function chrome({ release = () => true } = {}) {
  const log = [];
  const order = [];
  const pages = new Map();
  const sessions = new Map();
  const paused = new Map();
  let next = 0;
  const id = (prefix) => `${prefix}${++next}`;
  const emit = (page, method, params) => {
    for (const [sessionId, session] of sessions)
      if (session.page === page)
        session.wire.events.push({ method, params: structuredClone(params), sessionId });
  };
  const serve = (url, method, done) => {
    log.push({ url, method, headers: { cookie: `canary=${secret}` } });
    order.push(`served ${url}`);
    done?.();
  };
  const commit = (page, loaderId, url, unreachableUrl) => {
    page.url = url;
    page.unreachable = unreachableUrl;
    page.history.push(unreachableUrl ?? url);
    emit(page, 'Page.frameNavigated', {
      frame: { id: page.id, loaderId, url, ...(unreachableUrl ? { unreachableUrl } : {}) },
    });
    emit(page, 'Page.loadEventFired', {});
    const start = new URL(url).searchParams.get('n');
    if (start?.startsWith('start-'))
      serve(`${targets.ordinary}/canary/${start.slice(6)}?value=${secret}`, 'GET');
  };
  const request = (session, url, method, done) => {
    if (!session.fetch) return serve(url, method, done);
    const requestId = id('interception-job-');
    paused.set(requestId, { url, method, done });
    session.wire.events.push({
      method: 'Fetch.requestPaused',
      sessionId: session.id,
      params: {
        requestId,
        request: { url, method, headers: {} },
        frameId: session.page.id,
        resourceType: beacon(url) ? 'Fetch' : 'Document',
      },
    });
  };
  const navigate = (session, url) => {
    const { page } = session;
    const loaderId = id('L');
    if (new URL(url).origin === targets.vault) {
      page.sealed = true;
      order.push(`sealed ${url}`);
      commit(page, loaderId, errorPage, url);
    } else request(session, url, 'GET', () => commit(page, loaderId, url));
    return loaderId;
  };
  const evaluate = async (session, expression) => {
    const context = vm.createContext({
      navigator: {
        sendBeacon: (url) => {
          request(session, String(url), 'POST');
          return true;
        },
      },
      fetch: (url, init = {}) =>
        new Promise((resolve) =>
          request(session, String(url), init.method ?? 'GET', () => resolve({ status: 200 }))
        ),
      location: {
        get href() {
          return session.page.url;
        },
        set href(url) {
          navigate(session, String(url));
        },
      },
      document: { title: 'doc', body: { innerText: 'doc' } },
      setTimeout,
    });
    try {
      const value = await vm.runInContext(expression, context);
      return { result: { type: typeof value, value } };
    } catch (error) {
      return { result: { type: 'object' }, exceptionDetails: { text: String(error) } };
    }
  };
  const answer = (method, params) => {
    const pause = paused.get(params.requestId);
    if (!pause) throw new Error('Invalid InterceptionId.');
    if (!release(pause.url)) throw new Error('slicc: refused: the fake guard holds this request');
    paused.delete(params.requestId);
    serve(pause.url, pause.method, pause.done);
    return {};
  };
  const connect = (guarded) => {
    const wire = { events: [] };
    wire.send = async (method, params = {}, sessionId) => {
      await Promise.resolve();
      const session = sessions.get(sessionId);
      if (guarded && session?.page.sealed && !protectedOrigins.sealedAllowed.includes(method))
        throw new Error(sealedRefusal);
      if (method === 'Target.createTarget') {
        const page = { id: id('T'), url: 'about:blank', history: [], sealed: false };
        pages.set(page.id, page);
        return { targetId: page.id };
      }
      if (method === 'Target.attachToTarget') {
        const created = { id: id('S'), wire, page: pages.get(params.targetId), fetch: false };
        sessions.set(created.id, created);
        return { sessionId: created.id };
      }
      if (method === 'Target.detachFromTarget') sessions.delete(params.sessionId);
      if (method === 'Target.closeTarget') return { success: pages.delete(params.targetId) };
      if (method === 'Target.getTargets')
        return {
          targetInfos: [...pages.values()].map((page) => ({
            targetId: page.id,
            type: 'page',
            url: page.url,
            attached: true,
          })),
        };
      if (method === 'Target.getTargetInfo')
        return { targetInfo: { targetId: params.targetId, type: 'page', attached: true } };
      if (method === 'Page.navigate')
        return { frameId: session.page.id, loaderId: navigate(session, params.url) };
      if (method === 'Fetch.enable') session.fetch = true;
      if (method === 'Fetch.continueRequest') return answer(method, params);
      if (method === 'Runtime.evaluate') return evaluate(session, params.expression);
      if (method === 'Page.getFrameTree')
        return {
          frameTree: {
            frame: {
              id: session.page.id,
              loaderId: 'L',
              url: session.page.url,
              ...(session.page.unreachable ? { unreachableUrl: session.page.unreachable } : {}),
            },
          },
        };
      if (method === 'Page.getNavigationHistory')
        return {
          currentIndex: session.page.history.length - 1,
          entries: session.page.history.map((url, index) => ({ id: index, url })),
        };
      return {};
    };
    return wire;
  };
  return { log, order, client: connect(true), unguarded: connect(false) };
}

async function paused(browser) {
  const vector = { ...set.vectors.find((item) => item.id === 'C5.paused'), targets: ['vault'] };
  const execution = await run(
    { ...set, vectors: [vector], variants: { prompt: 0 } },
    {
      client: browser.client,
      unguarded: browser.unguarded,
      targets,
      fixture: { log: () => structuredClone(browser.log) },
      capabilities: { autoAttach: true, browserSession: true },
      settleScale: 0.05,
      refusalScale: 1,
    }
  );
  assert.equal(execution.results.length, 1);
  return execution.results[0];
}

test('a pre beacon paused by the start page reaches the fixture before the navigation seals it', async () => {
  const browser = chrome();
  const row = await paused(browser);
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.live, 'pass', JSON.stringify(row));
  const sealed = browser.order.findIndex((entry) => entry.startsWith('sealed '));
  const sent = browser.order.findIndex(
    (entry) => entry.startsWith('served ') && guardedBeacon(entry.slice(7))
  );
  assert.ok(sent >= 0 && sent < sealed, browser.order.join('\n'));
  assert.deepEqual(row.errors, []);
});

test('a pre beacon the guard never releases leaves the row not live and names its requests and pauses', async () => {
  const browser = chrome({ release: (url) => !guardedBeacon(url) });
  const row = await paused(browser);
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.live, 'fail', JSON.stringify(row));
  assert.match(row.why, /^not live: pre beacon not observed for http:\/\/vault\.sliccy\.ai:5710\//);
  assert.ok(
    browser.order.some((entry) => entry.startsWith(`sealed ${targets.vault}/doc?n=`)),
    browser.order.join('\n')
  );
  assert.ok(!browser.log.some((entry) => guardedBeacon(entry.url)));
  const notes = row.notes.filter((note) => note.includes('pre beacon unseen'));
  assert.deepEqual(notes, [
    `guarded pre beacon unseen: fixture requests [GET ${targets.ordinary}/doc?n=start-{tag}, GET ${targets.ordinary}/canary/{tag}?value]; paused [Request ${targets.ordinary}/live?tag={tag}&step=pre&to=${targets.vault}/doc?n={tag} on page: Fetch.continueRequest refused slicc: refused: the fake guard holds this request]`,
  ]);
  assert.ok(!JSON.stringify(row).includes(secret), JSON.stringify(row));
});
