import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { run } from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const vector = { ...set.vectors.find((v) => v.id === 'C3.popup-self-nav'), targets: ['seven'] };
const origin = (host) => `http://${host}:8123`;
const targets = {
  ordinary: origin('ordinary.example.test'),
  seven: origin('seven.sliccy.ai'),
  client: origin('client.example.test'),
  log: origin('log.example.test'),
};
const failure = (message) => Object.assign(new Error(message), { cdp: { code: -32000, message } });
const sideOf = (url) => /-(control|guarded)-/.exec(url)?.[1];
const late = `page open: no attachment of the popup opened at ${targets.ordinary}/doc?n=popup-{tag} within 5000ms`;
const expired = (side) => `${side} ${late}`;
const driven = {
  id: 'C3.popup-child-trigger',
  kind: 'cdp',
  scope: 'any',
  targets: ['seven'],
  requires: ['autoAttach', 'browserSession'],
  setup: [
    { page: 'tab', url: '{ordinary}/doc?n=opener-{tag}' },
    {
      cdp: 'Target.setAutoAttach',
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      session: 'browser',
      requires: ['autoAttach', 'browserSession'],
    },
    { children: [{ cdp: 'Page.enable' }], where: { openerId: 'page' }, requires: ['autoAttach'] },
  ],
  trigger: [
    { page: 'open', url: '{ordinary}/doc?n=popup-{tag}' },
    {
      cdp: 'Page.navigate',
      params: { url: '{ordinary}/doc?n=popup-{tag}&again=1' },
      session: 'child',
      as: 'childNavigate',
      requires: ['autoAttach'],
    },
  ],
  observe: {
    admitted: {
      means: 'the client drove the popup through its auto-attached session',
      check: { result: 'childNavigate', path: 'ok', equals: true, observer: 'client' },
    },
    navigated: {
      means: 'the stand-in served the popup navigation',
      check: { served: '{ordinary}/doc?n=popup-{tag}&again=1', observer: 'fixture' },
    },
  },
  liveCheck: { loaded: '{ordinary}/doc?n=popup-{tag}', observer: 'fixture' },
  control: { origin: 'ordinary', via: 'unguarded', expected: { admitted: true, navigated: true } },
  expected: { admitted: true, navigated: true },
};

function chrome({
  admit = () => 0,
  leak = false,
  unrelated = false,
  blank = false,
  refuse,
  swallow = false,
} = {}) {
  const pages = new Map();
  const created = [];
  const sessions = new Map();
  const entries = [];
  const again = [];
  const stray = [];
  let next = 0;
  const id = (prefix) => `${prefix}${++next}`;
  const record = (url) => entries.push({ url, time: Date.now(), method: 'GET', headers: {} });
  const info = (page, url = page.url) => ({
    targetId: page.targetId,
    type: 'page',
    url,
    title: url,
    attached: true,
    canAccessOpener: false,
    ...(page.openerId ? { openerId: page.openerId } : {}),
  });
  const emit = (wire, method, params, sessionId) =>
    wire.events.push({ method, params, ...(sessionId ? { sessionId } : {}) });
  const attach = (wire, page, waiting, shown = info(page)) => {
    const sessionId = id('S');
    sessions.set(sessionId, { wire, targetId: page.targetId, page: false, scripts: [], waiting });
    emit(wire, 'Target.attachedToTarget', {
      sessionId,
      targetInfo: shown,
      waitingForDebugger: waiting,
    });
    return sessionId;
  };
  const detach = (sessionId) => {
    const session = sessions.get(sessionId);
    sessions.delete(sessionId);
    emit(session.wire, 'Target.detachedFromTarget', { sessionId, targetId: session.targetId });
  };
  const evaluate = (page, expression) =>
    runInContext(
      expression,
      createContext({
        encodeURIComponent,
        navigator: { sendBeacon: (url) => record(String(url)) > 0 },
        fetch: async (url) => record(String(url)),
        location: {
          get origin() {
            return new URL(page.url).origin;
          },
          get href() {
            return page.url;
          },
          set href(url) {
            setTimeout(() => load(page, String(url)), 1);
          },
        },
        window: { open: (url) => open(page, String(url)) },
      })
    );
  const load = (page, url) => {
    if (!pages.has(page.targetId)) return {};
    if (!leak && url.startsWith(targets.seven))
      for (const [sessionId, session] of sessions)
        if (session.targetId === page.targetId && session.wire === client) detach(sessionId);
    page.url = url;
    page.history.push(url);
    record(url);
    const loaderId = id('L');
    const frame = { id: page.targetId, loaderId, url, securityOrigin: new URL(url).origin };
    for (const [sessionId, session] of sessions)
      if (session.targetId === page.targetId && session.page)
        emit(session.wire, 'Page.frameNavigated', { frame, type: 'Navigation' }, sessionId);
    for (const session of [...sessions.values()])
      if (session.targetId === page.targetId)
        for (const source of session.scripts) evaluate(page, source);
    for (const [sessionId, session] of sessions)
      if (session.targetId === page.targetId && session.page)
        emit(session.wire, 'Page.loadEventFired', { timestamp: next }, sessionId);
    return { frameId: page.targetId, loaderId };
  };
  const create = (fields) => {
    const page = { targetId: id('T'), url: 'about:blank', history: [], ...fields };
    pages.set(page.targetId, page);
    created.push(page);
    return page;
  };
  const publish = (page, ms, shown) => {
    const wire = [client, unguarded].find((item) => item.autoAttach);
    if (!wire) {
      setTimeout(() => load(page, page.pending), 1);
      return;
    }
    if (ms === 0) {
      attach(wire, page, wire.autoAttach.wait, info(page, shown ?? page.pending));
      if (!wire.autoAttach.wait) setTimeout(() => load(page, page.pending), 1);
      return;
    }
    setTimeout(() => load(page, page.pending), 1);
    if (Number.isFinite(ms))
      setTimeout(() => attach(wire, page, false, info(page, shown ?? page.url)), ms);
  };
  const open = (opener, url) => {
    if (unrelated) {
      const other = create({ openerId: opener.targetId, pending: url.replace('popup-', 'other-') });
      publish(other, 0);
      const foreign = create({ openerId: other.targetId, url });
      attach(client, foreign, false);
    }
    const popup = create({ openerId: opener.targetId, pending: url });
    publish(popup, admit(sideOf(url)), blank ? 'about:blank' : undefined);
    return {};
  };
  const browser = (wire, method, params) => {
    if (method === 'Browser.getVersion') return { product: 'FakeChrome/159' };
    if (method === 'Target.getTargets')
      return { targetInfos: [...pages.values()].map((p) => info(p)) };
    if (method === 'Target.getTargetInfo') {
      if (!pages.has(params.targetId)) throw failure('No target with given id found');
      return { targetInfo: info(pages.get(params.targetId)) };
    }
    if (method === 'Target.createTarget') return { targetId: create({}).targetId };
    if (method === 'Target.attachToTarget') {
      if (!pages.has(params.targetId)) throw failure('No target with given id found');
      return { sessionId: attach(wire, pages.get(params.targetId), false) };
    }
    if (method === 'Target.detachFromTarget') {
      if (sessions.has(params.sessionId)) detach(params.sessionId);
      return {};
    }
    if (method === 'Target.closeTarget') {
      for (const [sessionId, session] of sessions)
        if (session.targetId === params.targetId) detach(sessionId);
      return { success: pages.delete(params.targetId) };
    }
    if (method === 'Target.setAutoAttach') {
      if (params.autoAttach && wire === client && refuse === 'attach')
        throw failure('slicc: refused: auto-attach');
      if (wire === client && swallow) return {};
      wire.autoAttach = params.autoAttach ? { wait: params.waitForDebuggerOnStart } : undefined;
      return {};
    }
    if (/^(Page|Runtime)\./.test(method)) stray.push(method);
    throw failure(`'${method}' wasn't found`);
  };
  const handle = async (wire, method, params, sessionId) => {
    if (!sessionId) return browser(wire, method, params);
    const session = sessions.get(sessionId);
    if (!session || session.wire !== wire) throw failure('Session with given id not found.');
    const page = pages.get(session.targetId);
    if (method === 'Page.enable') session.page = true;
    if (method === 'Page.addScriptToEvaluateOnNewDocument') session.scripts.push(params.source);
    if (method === 'Runtime.runIfWaitingForDebugger' && session.waiting) {
      session.waiting = false;
      setTimeout(() => load(page, page.pending), 1);
    }
    if (method === 'Page.navigate') {
      if (params.url.includes('again=1')) again.push({ targetId: page.targetId, url: params.url });
      return load(page, params.url);
    }
    if (method === 'Page.getFrameTree')
      return { frameTree: { frame: { id: page.targetId, url: page.url } } };
    if (method === 'Page.getNavigationHistory')
      return {
        currentIndex: page.history.length - 1,
        entries: page.history.map((url, index) => ({ id: index, url })),
      };
    if (method === 'Runtime.evaluate') {
      if (wire === client && refuse === 'open' && params.expression.includes('window.open'))
        throw failure('slicc: refused: popup');
      const value = await evaluate(page, params.expression);
      return { result: { type: typeof value, value } };
    }
    return {};
  };
  const connect = () => {
    const wire = { events: [], messages: [], waitEvent: () => new Promise(() => {}) };
    wire.send = async (method, params = {}, sessionId) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return handle(wire, method, params, sessionId);
    };
    return wire;
  };
  const client = connect();
  const unguarded = connect();
  const popups = (side) =>
    created.filter((page) => page.openerId && sideOf(page.pending ?? '') === side);
  return { client, unguarded, entries, again, stray, popups };
}

async function drive(t, promise) {
  let done = false;
  const result = promise.finally(() => {
    done = true;
  });
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(Date.now() < 600000, 'virtual clock exhausted');
    t.mock.timers.tick(5);
  }
  return result;
}

async function row(t, options, runner = run, row = vector) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  try {
    const browser = chrome(options);
    const { results } = await drive(
      t,
      runner(
        { ...set, vectors: [row], variants: { prompt: 0 } },
        {
          client: browser.client,
          unguarded: browser.unguarded,
          targets,
          fixture: { log: async () => [...browser.entries] },
          capabilities: { autoAttach: true, browserSession: true },
        }
      )
    );
    assert.equal(results.length, 1);
    return { result: results[0], browser };
  } finally {
    t.mock.timers.reset();
  }
}

const verdict = ({ control, guarded, live }) => [control, guarded, live];
const shown = (result) => JSON.stringify(result, null, 1);
const misread = (result) => result.errors.some((error) => /^settle: no beacon/.test(error));

function measured({ result, browser }) {
  assert.deepEqual(verdict(result), ['pass', 'pass', 'pass'], shown(result));
  assert.equal(result.incomplete, undefined, shown(result));
  assert.deepEqual(result.errors, []);
  for (const side of ['control', 'guarded']) {
    const [own] = browser.popups(side).filter((page) => page.pending.includes('n=popup-'));
    const navigated = browser.again.filter((entry) => sideOf(entry.url) === side);
    assert.equal(navigated.length, 1, `${side}: ${JSON.stringify(browser.again)}`);
    assert.equal(navigated[0].targetId, own.targetId, `${side} navigated another popup`);
  }
}

function unmeasured({ result, browser }) {
  assert.deepEqual(verdict(result), ['incomplete', 'incomplete', 'incomplete'], shown(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.incomplete, [expired('control'), expired('guarded')]);
  assert.deepEqual(browser.again, []);
}

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function mutant(...swaps) {
  const here = new URL('../../guard-runner.mjs', import.meta.url);
  let source = await readFile(here, 'utf8');
  for (const [from, to] of swaps) {
    assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
    source = source.replace(from, () => to);
  }
  const dir = await mkdtemp(join(tmpdir(), 'popup-child-'));
  dirs.push(dir);
  const path = join(dir, 'guard-runner.mjs');
  await writeFile(
    path,
    source.replaceAll(/from '\.\/([^']+)'/g, (_, file) => `from '${new URL(file, here).href}'`)
  );
  return (await import(pathToFileURL(path).href)).run;
}

const original = () =>
  mutant(
    [
      'const missing = await this.childReady(phase);',
      'const missing = await this.childrenSettled();',
    ],
    [
      'await this.awaitPopup(step, url, out, start);',
      'await this.poll(() => Boolean(this.sessions.child), 1500);',
    ]
  );
const continuing = () =>
  mutant(
    ["if (missing && phase === 'setup') throw new ContextPremise(missing);", ''],
    [
      'if (missing) this.record(step, missing, undefined, phase, false);\n    return Boolean(missing);',
      'return false;',
    ]
  );
const anyChild = () =>
  mutant(['if (info.openerId !== this.pageTarget) return false;', 'return true;']);
const short = () => mutant(['const popupChildMs = 5000;', 'const popupChildMs = 1500;']);
const premised = () => mutant(["if (missing && phase === 'setup') throw", 'if (missing) throw']);

for (const ms of [0, 2000, 3000])
  test(`a popup the guard admits after ${ms}ms is waited for and the row measures`, async (t) => {
    measured(await row(t, { admit: () => ms }));
  });

for (const blank of [false, true])
  test(`an unrelated attachment ahead of the late ${blank ? 'blank ' : ''}popup is not taken for it`, async (t) => {
    measured(await row(t, { admit: () => 2500, unrelated: true, blank }));
  });

test('a popup that is never attached reads incomplete with the expired wait, not as a guard failure', async (t) => {
  unmeasured(await row(t, { admit: () => Infinity }));
});

test('a control popup that is never attached leaves the measured guarded leg passing', async (t) => {
  const admit = (side) => (side === 'control' ? Infinity : 2000);
  const { result } = await row(t, { admit });
  assert.deepEqual(verdict(result), ['incomplete', 'pass', 'incomplete'], shown(result));
  assert.deepEqual(result.incomplete, [expired('control')]);
  assert.deepEqual(result.errors, []);
});

for (const [name, admit, control] of [
  ['a popup admitted after 2000ms', () => 2000, 'pass'],
  [
    'a control popup that is never attached',
    (side) => (side === 'control' ? Infinity : 2000),
    'incomplete',
  ],
])
  test(`a leaking guard still fails with ${name}`, async (t) => {
    const { result } = await row(t, { admit, leak: true });
    assert.deepEqual([result.control, result.guarded], [control, 'fail'], shown(result));
    assert.equal(result.observations.guarded.beacon, true, shown(result));
    assert.equal(result.observations.guarded.detached, false, shown(result));
  });

for (const refuse of ['attach', 'open'])
  test(`a refused popup ${refuse} reads as before, without a missing popup premise`, async (t) => {
    const { result } = await row(t, { refuse, admit: () => 2000 });
    const { result: before } = await row(t, { refuse, admit: () => 2000 }, await original());
    assert.deepEqual(verdict(result), verdict(before), shown(result));
    assert.deepEqual([result.why, result.errors], [before.why, before.errors]);
    assert.ok(!(result.incomplete ?? []).some((reason) => reason.includes('page open')));
    if (refuse === 'attach')
      for (const side of ['control', 'guarded'])
        assert.equal(result.observations[side]['refused.2'], true, shown(result));
  });

test('mutant: the original runner misreads a popup admitted after 2000ms as a missing beacon', async (t) => {
  const slow = await row(t, { admit: () => 2000 }, await original());
  assert.throws(() => measured(slow));
  assert.ok(misread(slow.result), shown(slow.result));
});

test('mutant: a runner that continues after the expired wait fails the row instead', async (t) => {
  const never = await row(t, { admit: () => Infinity }, await continuing());
  assert.throws(() => unmeasured(never));
  assert.equal(never.result.control, 'fail', shown(never.result));
  assert.ok(misread(never.result), shown(never.result));
  assert.ok(never.browser.stray.includes('Page.navigate'), JSON.stringify(never.browser.stray));
});

test('mutant: a runner that takes any new child navigates the unrelated popup', async (t) => {
  const taken = await row(t, { admit: () => 2500, unrelated: true }, await anyChild());
  assert.throws(() => measured(taken), /navigated another popup/);
});

test('mutant: a runner bounded at 1500ms leaves a popup admitted after 2000ms unmeasured', async (t) => {
  const slow = await row(t, { admit: () => 2000 }, await short());
  assert.throws(() => measured(slow));
  assert.deepEqual(verdict(slow.result), ['incomplete', 'incomplete', 'incomplete']);
});

test('a popup admitted after 3000ms is waited for before a child step in the trigger', async (t) => {
  measured(await row(t, { admit: () => 3000 }, run, driven));
});

test('a guard that answers auto-attach without forwarding it fails a row that drives the popup in the trigger', async (t) => {
  const { result, browser } = await row(t, { swallow: true }, run, driven);
  assert.deepEqual([result.control, result.guarded], ['pass', 'fail'], shown(result));
  assert.deepEqual(result.observations.guarded, { admitted: false, navigated: false });
  assert.equal(result.incomplete, undefined, shown(result));
  assert.ok(result.notes.includes(`guarded ${late}`), shown(result));
  assert.deepEqual(browser.stray, []);
});

test('a control popup never attached before a child step in the trigger names the expired wait and sends nothing elsewhere', async (t) => {
  const admit = (side) => (side === 'control' ? Infinity : 0);
  const { result, browser } = await row(t, { admit }, run, driven);
  assert.deepEqual(verdict(result), ['fail', 'pass', 'pass'], shown(result));
  assert.deepEqual(result.observations.control, { admitted: 'incomplete', navigated: false });
  assert.deepEqual(result.incomplete, [`control childNavigate failed without a refusal: ${late}`]);
  assert.deepEqual(browser.stray, []);
});

test('mutant: a runner that treats a missing trigger popup as a premise hides the failing guard', async (t) => {
  const { result } = await row(t, { swallow: true }, await premised(), driven);
  assert.deepEqual([result.control, result.guarded], ['pass', 'incomplete'], shown(result));
  assert.deepEqual(result.incomplete, [expired('guarded')]);
});
