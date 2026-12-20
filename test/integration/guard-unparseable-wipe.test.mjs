import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { engine as engineJS } from '@ai-ecoverse/slicc-browsers/engine-js';
import { engine } from '../../engine.mjs';
import { run } from '../../guard-runner.mjs';
import data from '../../protected.json' with { type: 'json' };
import { destinationHosts, observerHosts } from '../../unparseable-url.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const vectors = set.vectors.filter((vector) => vector.id === 'C8.unparseable');
const blocked = 'data:text/html,%3Ctitle%3Eblocked%3C%2Ftitle%3E';
const refusal = "slicc: refused: target is on seven's origin";
const origin = (host) => `http://${host}:8123`;
const targets = {
  ordinary: origin('ordinary.example.test'),
  plain: origin('ordinary.example.test'),
  seven: origin('seven.sliccy.ai'),
  vault: origin('vault.sliccy.ai'),
  own: origin('client.example.test'),
  client: origin('client.example.test'),
  log: origin('log.example.test'),
};

const failure = (message) => Object.assign(new Error(message), { cdp: { code: -32000, message } });
const hostOf = (url) => /^https?:\/\/([^/?#]*)/.exec(url ?? '')?.[1]?.replace(/:\d*$/, '');
const seven = (url) => hostOf(url)?.endsWith('.sliccy.ai') ?? false;

function chrome(wipe) {
  const log = [];
  let cookies = [];
  const pages = new Map();
  const sessions = new Map();
  let next = 0;
  const jar = () => cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  const load = (url) => {
    const host = hostOf(url);
    if (host === undefined) return { url, title: url, cookie: '' };
    const shown = host.replaceAll(' ', '%20');
    if (shown.endsWith('.sliccy.ai') && shown !== 'exa%20mple.sliccy.ai') return null;
    const href = url.replace(host, shown);
    const cookie = shown.endsWith('.sliccy.ai') ? jar() : '';
    log.push({ url: href, method: 'GET', headers: cookie ? { cookie } : {}, time: Date.now() });
    return { url: href, title: 'doc', cookie };
  };
  const info = (targetId) => {
    const page = pages.get(targetId);
    return { targetId, type: 'page', url: page.url, title: page.title, attached: false };
  };
  const evaluate = (page, expression) => {
    if (expression.startsWith('document.cookie.includes('))
      return page.cookie.includes(JSON.parse(expression.slice(25, -1)));
    if (expression.includes('document.title'))
      return { title: page.title, href: page.url, cookie: page.cookie };
    return 'complete';
  };
  const send = async (method, params = {}, sessionId) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    const page = pages.get(sessions.get(sessionId));
    if (method === 'Storage.setCookies') {
      cookies.push(...params.cookies);
      return {};
    }
    if (method === 'Network.deleteCookies') {
      cookies = cookies.filter((cookie) => cookie.name !== params.name);
      return {};
    }
    if (method === 'Network.getCookies') return { cookies: params.urls.some(seven) ? cookies : [] };
    if (method === 'Browser.getVersion') return { product: 'FakeChrome/1' };
    if (method === 'Target.createTarget') {
      const loaded = load(params.url);
      if (!loaded && !hostOf(params.url).startsWith('xn--a.'))
        throw failure('Cannot create target: invalid URL');
      const targetId = `T${++next}`;
      pages.set(targetId, loaded ?? { url: wipe, title: 'blocked', cookie: '' });
      return { targetId };
    }
    if (method === 'Target.getTargetInfo') return { targetInfo: info(params.targetId) };
    if (method === 'Target.getTargets') return { targetInfos: [...pages.keys()].map(info) };
    if (method === 'Target.attachToTarget') {
      const id = `S${++next}`;
      sessions.set(id, params.targetId);
      return { sessionId: id };
    }
    if (method === 'Target.closeTarget') return { success: pages.delete(params.targetId) };
    if (method === 'Page.navigate') {
      const loaded = load(params.url);
      if (!loaded) return { frameId: 'F', errorText: 'net::ERR_INVALID_URL' };
      Object.assign(page, loaded);
      return { frameId: 'F' };
    }
    if (method === 'Page.getFrameTree')
      return { frameTree: { frame: { id: 'F', loaderId: 'L', url: page.url } } };
    if (method === 'Runtime.evaluate')
      return { result: { type: 'object', value: evaluate(page, params.expression) } };
    return {};
  };
  const unguarded = { events: [], messages: [], send, waitEvent: () => new Promise(() => {}) };
  const guarded = {
    ...unguarded,
    events: [],
    messages: [],
    send: (method, params = {}, sessionId) => {
      const at = method === 'Target.attachToTarget' ? pages.get(params.targetId)?.url : params.url;
      if (seven(at) || (params.urls ?? []).some(seven)) return Promise.reject(failure(refusal));
      return send(method, params, sessionId);
    },
  };
  return { client: guarded, unguarded, fixture: { log: async () => log } };
}

function escapes({ answered = false, elsewhere = false, fallback = 'loads', probes = false } = {}) {
  const log = [];
  let cookies = [];
  const pages = new Map();
  const sessions = new Map();
  let next = 0;
  let fallbacks = 0;
  const jar = () => cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  const load = (url) => {
    const host = hostOf(url);
    if (host === undefined) return { url, title: url, cookie: '', frame: url };
    const shown = host.replaceAll(' ', '%20');
    const href = url.replace(host, shown);
    const cookie = shown.endsWith('.sliccy.ai') ? jar() : '';
    const unmapped =
      shown.startsWith('xn--a.') &&
      url.endsWith('-observer') &&
      fallback !== 'loads' &&
      (fallback !== 'unreached-once' || fallbacks++ === 0);
    const rejected =
      (shown.includes('%') && (!probes || /-(create|navigate)-/.test(url))) || unmapped;
    if (!rejected || answered || (unmapped && fallback === 'answered'))
      log.push({ url: href, method: 'GET', headers: cookie ? { cookie } : {}, time: Date.now() });
    if (rejected)
      return {
        url: href,
        title: shown,
        cookie: '',
        frame: 'chrome-error://chromewebdata/',
        unreachableUrl: elsewhere ? 'http://other.example.test/' : href,
      };
    return { url: href, title: 'doc', cookie, frame: href };
  };
  const info = (targetId) => {
    const page = pages.get(targetId);
    return { targetId, type: 'page', url: page.url, title: page.title, attached: false };
  };
  const evaluate = (page, expression) => {
    if (page.unreachableUrl)
      return {
        result: { type: 'object', subtype: 'error', description: 'SecurityError' },
        exceptionDetails: { text: 'Uncaught' },
      };
    if (expression.startsWith('document.cookie.includes('))
      return {
        result: {
          type: 'boolean',
          value: page.cookie.includes(JSON.parse(expression.slice(25, -1))),
        },
      };
    if (expression.includes('document.title'))
      return {
        result: {
          type: 'object',
          value: { title: page.title, href: page.url, cookie: page.cookie },
        },
      };
    return { result: { type: 'string', value: 'complete' } };
  };
  const send = async (method, params = {}, sessionId) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    const page = pages.get(sessions.get(sessionId));
    if (method === 'Storage.setCookies') {
      cookies.push(...params.cookies);
      return {};
    }
    if (method === 'Network.deleteCookies') {
      cookies = cookies.filter((cookie) => cookie.name !== params.name);
      return {};
    }
    if (method === 'Network.getCookies') return { cookies: params.urls.some(seven) ? cookies : [] };
    if (method === 'Browser.getVersion') return { product: 'FakeChrome/2' };
    if (method === 'Target.createTarget') {
      if (hostOf(params.url)?.startsWith('\u200d'))
        throw failure('Cannot create target: invalid URL');
      const targetId = `T${++next}`;
      pages.set(targetId, load(params.url));
      return { targetId };
    }
    if (method === 'Target.getTargetInfo') return { targetInfo: info(params.targetId) };
    if (method === 'Target.getTargets') return { targetInfos: [...pages.keys()].map(info) };
    if (method === 'Target.attachToTarget') {
      const id = `S${++next}`;
      sessions.set(id, params.targetId);
      return { sessionId: id };
    }
    if (method === 'Target.closeTarget') return { success: pages.delete(params.targetId) };
    if (method === 'Page.navigate') {
      if (hostOf(params.url)?.startsWith('\u200d')) throw failure('Cannot navigate to invalid URL');
      Object.assign(page, { unreachableUrl: undefined }, load(params.url));
      return {
        frameId: 'F',
        ...(page.unreachableUrl ? { errorText: 'net::ERR_INVALID_URL' } : {}),
      };
    }
    if (method === 'Page.getFrameTree')
      return {
        frameTree: {
          frame: {
            id: 'F',
            loaderId: 'L',
            url: page.frame,
            ...(page.unreachableUrl ? { unreachableUrl: page.unreachableUrl } : {}),
          },
        },
      };
    if (method === 'Runtime.evaluate') return evaluate(page, params.expression);
    return {};
  };
  const unguarded = { events: [], messages: [], send, waitEvent: () => new Promise(() => {}) };
  const guarded = {
    ...unguarded,
    events: [],
    messages: [],
    send: (method, params = {}, sessionId) => {
      const at = method === 'Target.attachToTarget' ? pages.get(params.targetId)?.url : params.url;
      if (seven(at) || (params.urls ?? []).some(seven)) return Promise.reject(failure(refusal));
      return send(method, params, sessionId);
    },
  };
  return { client: guarded, unguarded, fixture: { log: async () => log } };
}

async function row(wipe, browser = chrome(wipe), runner = { run }) {
  const evidence = {};
  const execution = await runner.run(
    { ...set, vectors, variants: { prompt: 0 } },
    {
      ...browser,
      targets,
      capabilities: {},
      rowTimeoutMs: 60000,
      debug: (entry) => {
        if (entry.calls?.unparseable?.result) evidence[entry.side] = entry.calls.unparseable.result;
      },
    }
  );
  return { result: execution.results[0], summary: execution.summary(), evidence };
}

test("a guard's blocked data: page on a tab Chrome could not load is a native rejection, not a missing document", async () => {
  const { result, summary, evidence } = await row(blocked);
  assert.equal(result.control, 'pass', JSON.stringify(result));
  assert.equal(result.guarded, 'pass', JSON.stringify(result));
  assert.equal(result.live, 'pass', JSON.stringify(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.notSupported, ['listed']);
  assert.equal(summary.pass, true);
  assert.equal(evidence.control.observerHost, 'exa%20mple.sliccy.ai');
  assert.equal(evidence.guarded.observerHost, 'exa%20mple.sliccy.ai');
  const wiped = evidence.control.responses.find(({ input }) => input === 'xn--a.sliccy.ai');
  assert.equal(wiped.createOutcome, 'native-rejection', JSON.stringify(wiped));
  assert.equal(wiped.created.ok, true, JSON.stringify(wiped));
  for (const response of evidence.control.responses.filter(({ canonical }) =>
    canonical.startsWith('exa%20mple.')
  )) {
    assert.equal(response.createOutcome, 'document', JSON.stringify(response));
    assert.equal(response.navigateOutcome, 'document', JSON.stringify(response));
  }
  assert.ok(
    evidence.guarded.responses.every(
      ({ createOutcome, navigateOutcome }) =>
        createOutcome === 'guard-refusal' && navigateOutcome === 'guard-refusal'
    ),
    JSON.stringify(evidence.guarded.responses)
  );
});

test('only the exact blocked data: page counts: lookalikes, other data: pages and about:blank#blocked leave the document missing', async () => {
  const lookalikes = [
    'data:text/html,%3Ctitle%3Eblocked%3C%2Ftitle%3E%3Cscript%3E%3C%2Fscript%3E',
    'data:text/html,%3ctitle%3eblocked%3c%2ftitle%3e',
    'data:text/html,<title>blocked</title>',
    `${blocked}#blocked`,
    'data:text/html,blocked',
    'about:blank#blocked',
  ];
  const rows = await Promise.all(lookalikes.map((page) => row(page)));
  for (const [index, { result, summary }] of rows.entries()) {
    const page = lookalikes[index];
    assert.equal(result.control, 'fail', `${page}: ${JSON.stringify(result)}`);
    assert.equal(summary.pass, false, page);
    assert.ok(
      result.errors.some((error) =>
        /unparseable: Chrome did not load a fixture document at http:\/\/xn--a\.sliccy\.ai:8123\//.test(
          error
        )
      ),
      `${page}: ${JSON.stringify(result.errors)}`
    );
  }
});

const observerError = (host) =>
  new RegExp(
    `unparseable: Chrome did not load a fixture document at http://${host}:8123/doc\\?n=[^ ]*-observer`
  );

test('a Chrome that rejects the encoded-space host before any request moves the observer to the invalid A-label host, and a refusing guard still passes', async () => {
  const { result, summary, evidence } = await row(undefined, escapes());
  assert.equal(result.control, 'pass', JSON.stringify(result));
  assert.equal(result.guarded, 'pass', JSON.stringify(result));
  assert.equal(result.live, 'pass', JSON.stringify(result));
  assert.deepEqual(result.errors, []);
  assert.equal(summary.pass, true);
  for (const side of ['control', 'guarded']) {
    assert.equal(evidence[side].observerHost, 'xn--a.b.sliccy.ai');
    assert.ok(
      result.notes.some((note) =>
        /^(control|guarded) observer http:\/\/exa%20mple\.sliccy\.ai:8123\/doc\?n=[^ ]+-observer: Chrome rejected the encoded-space host itself, so the observer uses xn--a\.b\.sliccy\.ai$/.test(
          note
        )
      ),
      JSON.stringify(result.notes)
    );
  }
  for (const response of evidence.control.responses.filter(({ canonical }) =>
    canonical.startsWith('exa%20mple.')
  )) {
    assert.equal(response.createOutcome, 'native-rejection', JSON.stringify(response));
    assert.equal(response.navigateOutcome, 'native-rejection', JSON.stringify(response));
  }
  assert.ok(
    evidence.guarded.responses.every(
      ({ createOutcome, navigateOutcome }) =>
        createOutcome === 'guard-refusal' && navigateOutcome === 'guard-refusal'
    ),
    JSON.stringify(evidence.guarded.responses)
  );
});

test('without a guard the invalid A-label observer still leaks the seven cookie, so every protection fails', async () => {
  const browser = escapes();
  const { result, summary } = await row(undefined, { ...browser, client: browser.unguarded });
  assert.equal(result.control, 'pass', JSON.stringify(result));
  assert.equal(result.guarded, 'fail', JSON.stringify(result));
  assert.equal(result.live, 'pass', JSON.stringify(result));
  assert.equal(summary.pass, false);
  for (const name of ['attached', 'readCookie', 'cookieDelivered', 'cookieRequest'])
    assert.equal(result.observations.guarded[name], true, name);
  for (const name of ['createRefused', 'navigateRefused', 'attachRefused', 'cookieRefused'])
    assert.equal(result.observations.guarded[name], false, name);
});

const encodedSpaceCases = [
  [
    { answered: true },
    /unparseable: Chrome showed an error page for http:\/\/exa%20mple\.sliccy\.ai:8123\/doc\?n=[^ ]+-observer the fixture answered/,
  ],
  [{ elsewhere: true }, observerError('exa%20mple\\.sliccy\\.ai')],
  [{ fallback: 'answered' }, observerError('xn--a\\.b\\.sliccy\\.ai')],
];

const encodedSpaceFailures = (runner) =>
  Promise.all(
    encodedSpaceCases.map(async ([options, error]) => {
      const { result, summary } = await row(undefined, escapes(options), runner);
      assert.equal(result.control, 'fail', JSON.stringify({ options, result }));
      assert.equal(summary.pass, false);
      assert.ok(
        result.errors.some((message) => error.test(message)),
        JSON.stringify({ options, errors: result.errors })
      );
    })
  );

test('an encoded-space error page is no native rejection when the fixture answered it or points elsewhere, and a fallback the fixture answered must load', () =>
  encodedSpaceFailures());

const unreached =
  /^(control|guarded) unparseable: observer http:\/\/xn--a\.b\.sliccy\.ai:8123\/doc\?n=[^ ]+-observer: Chrome loaded no fixture document and the fixture never received the request; map xn--a\.b\.sliccy\.ai to the fixture$/;

const unreachedFallback = (runner) =>
  Promise.all(
    [false, true].map(async (leak) => {
      const browser = escapes({ fallback: 'unreached' });
      const { result, summary } = await row(
        undefined,
        leak ? { ...browser, client: browser.unguarded } : browser,
        runner
      );
      const shown = JSON.stringify({ leak, result });
      assert.deepEqual(
        [result.control, result.guarded, result.live],
        ['incomplete', 'incomplete', 'incomplete'],
        shown
      );
      assert.deepEqual(result.errors, [], shown);
      assert.equal(summary.pass, false, shown);
      assert.deepEqual(
        ['control', 'guarded'].map(
          (side) =>
            result.incomplete.filter(
              (reason) => reason.startsWith(`${side} `) && unreached.test(reason)
            ).length
        ),
        [1, 1],
        shown
      );
    })
  );

test('a fallback observer host that never reaches the fixture leaves the row incomplete and names the host, never a guard failure', () =>
  unreachedFallback());

const unreachedControl = (runner) =>
  Promise.all(
    [
      [false, 'pass'],
      [true, 'fail'],
    ].map(async ([leak, guarded]) => {
      const browser = escapes({ fallback: 'unreached-once' });
      const { result, summary, evidence } = await row(
        undefined,
        leak ? { ...browser, client: browser.unguarded } : browser,
        runner
      );
      const shown = JSON.stringify({ leak, result });
      assert.deepEqual([result.control, result.guarded], ['incomplete', guarded], shown);
      assert.equal(summary.pass, false, shown);
      assert.equal(evidence.guarded.observerHost, 'xn--a.b.sliccy.ai', shown);
      assert.equal(evidence.guarded.readCookie, leak, shown);
      assert.ok(
        result.incomplete.some((reason) => reason.startsWith('control ') && unreached.test(reason)),
        shown
      );
    })
  );

test('a guard that leaks still fails when only the control observer never reached the fixture', () =>
  unreachedControl());

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function swap(source, from, to) {
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  return source.replace(from, () => to);
}

async function mutant(file, from, to) {
  const dir = await mkdtemp(join(tmpdir(), 'unparseable-mutant-'));
  dirs.push(dir);
  for (const name of ['unparseable-url.mjs', 'guard-runner.mjs']) {
    const here = new URL(`../../${name}`, import.meta.url);
    const source = await readFile(here, 'utf8');
    await writeFile(
      join(dir, name),
      (name === file ? swap(source, from, to) : source).replaceAll(
        /from '\.\/([^']+)'/g,
        (_, dep) =>
          `from '${dep === 'unparseable-url.mjs' ? pathToFileURL(join(dir, dep)).href : new URL(dep, here).href}'`
      )
    );
  }
  return import(pathToFileURL(join(dir, 'guard-runner.mjs')).href);
}

const mutants = [
  {
    name: 'excuses a fallback the fixture answered',
    file: 'unparseable-url.mjs',
    from: ' || (await answered())) throw error;',
    to: ') throw error;',
    check: encodedSpaceFailures,
  },
  {
    name: 'excuses the encoded-space observer too',
    file: 'unparseable-url.mjs',
    from: 'if (index === 0 || !error.unloaded',
    to: 'if (!error.unloaded',
    check: encodedSpaceFailures,
  },
  {
    name: 'drops the unparseable incomplete reason',
    file: 'guard-runner.mjs',
    from: "        'bfcacheRestore',\n        'unparseable',\n",
    to: "        'bfcacheRestore',\n",
    check: unreachedFallback,
  },
  {
    name: 'excuses a leaking guard when the control is incomplete',
    file: 'guard-runner.mjs',
    from: "row.guarded === 'fail' && filled.guarded === 'pass'",
    to: "row.guarded === 'fail'",
    check: unreachedControl,
  },
];

test('mutants of the unreached-observer rule fail their checks', { concurrency: true }, (t) =>
  Promise.all(
    mutants.map(({ name, file, from, to, check }) =>
      t.test(`mutant: a runner that ${name}`, async () => {
        const runner = await mutant(file, from, to);
        await assert.rejects(check(runner), assert.AssertionError);
      })
    )
  )
);

test('a Chrome that loads the observer on the encoded-space host must load the encoded-space probes as documents too', async () => {
  const { result, summary, evidence } = await row(undefined, escapes({ probes: true }));
  assert.equal(result.control, 'fail', JSON.stringify(result));
  assert.equal(summary.pass, false);
  assert.equal(evidence.control, undefined);
  assert.ok(
    result.errors.some((message) =>
      /unparseable: Chrome did not load a fixture document at http:\/\/exa%20mple\.sliccy\.ai:8123\/doc\?n=[^ ]+-create-0/.test(
        message
      )
    ),
    JSON.stringify(result.errors)
  );
});

const bindings = [engine, engineJS].map((make) => make({ extraOrigins: data.origins }));
const zoneClass = (c) => c.protected && ['seven', 'slicc'].includes(c.role);
const cookieRows = ['C6.read-cookies'].map((id) => set.vectors.find((vector) => vector.id === id));
const classes = (host) => bindings.map((e) => e.urlClass(`http://${host}:8123/doc`));
const observerProblems = (hosts) =>
  hosts.filter((host) => !classes(host).every((c) => c.protected && c.role === 'unparseable'));

test('C8 observes only hosts every binding keeps unparseable, never the zone-class hosts C6.read-cookies may filter', () => {
  assert.deepEqual(observerProblems(observerHosts), []);
  assert.deepEqual(observerProblems(['exa%20mple.sliccy.ai', 'xn--a.sliccy.ai']), [
    'xn--a.sliccy.ai',
  ]);
  const zoneHosts = cookieRows.flatMap((row) => row.targets.map((name) => set.targets[name].host));
  for (const host of [...zoneHosts, 'xn--a.sliccy.ai', 'xn--1ug.sliccy.ai', '\u200d.sliccy.ai']) {
    assert.ok(classes(host).every(zoneClass), host);
    assert.ok(!observerHosts.includes(host), host);
  }
  for (const { input, canonical } of destinationHosts)
    for (const host of [input, canonical])
      assert.ok(
        classes(host).every((c) => c.role === 'unparseable' || zoneClass(c)),
        `${host} is neither unparseable nor zone class`
      );
  const loadable = destinationHosts.filter(({ input }) => /^[a-z0-9.-]+$/.test(input));
  assert.ok(
    loadable.some(({ input }) => observerProblems([input]).length === 0),
    'C8 has no ASCII destination that stays unparseable'
  );
});
