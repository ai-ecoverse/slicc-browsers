import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureServer } from '../../fixture-server.mjs';
import { summary as driverSummary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { protectedOrigins } from '../../protected.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const published = await readFile(join(root, 'guard-vectors.json'), 'utf8');
const set = JSON.parse(published);
const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
const readme = await readFile(join(root, 'README.md'), 'utf8');
const catalogMatch = protectedOrigins(catalog.protectedOrigins);
const storageRows = ['C6.read-cookies', 'C6.storage-getCookies', 'C6.write-cookies'];
const storageCalls = {
  'C6.read-cookies': 'storage',
  'C6.storage-getCookies': 'call',
  'C6.write-cookies': 'storageSet',
};
const storageMethod = (id) =>
  id === 'C6.write-cookies' ? 'Storage.setCookies' : 'Storage.getCookies';
const targets = ['seven', 'vault', 'vault-x', 'preview'];
const protectedHost = (host) => host === 'sliccy.ai' || host.endsWith('.sliccy.ai');
const hostOf = (url) => new URL(url).hostname;
const bare = (domain) => domain.replace(/^\./, '');
const domainMatch = (host, domain) =>
  domain.startsWith('.') ? host === bare(domain) || host.endsWith(domain) : host === domain;
const refused = () => new Error('slicc: refused: protected origin');

function storageBrowser({
  browserStorage = false,
  fail = () => undefined,
  empty = () => false,
  writeThenRefuse = false,
  filterByURL = false,
  refuseReads = false,
  strictContexts = false,
} = {}) {
  const pages = new Map();
  const sessions = new Map();
  const own = new Set(),
    contexts = new Set(),
    boundary = [],
    backendClears = [];
  let jar = [];
  let next = 0;
  let tabs = 0;
  const sent = [];
  const contextOf = (params, sessionId) =>
    params.browserContextId ??
    (sessionId ? (pages.get(sessions.get(sessionId))?.context ?? 'default') : 'default');
  const cookieOf = (c, context) => ({
    name: c.name,
    value: c.value,
    domain: c.url ? hostOf(c.url) : c.domain.startsWith('.') ? `.${bare(c.domain)}` : c.domain,
    path: c.path ?? '/',
    expired: typeof c.expires === 'number' && c.expires >= 0 && c.expires * 1000 < Date.now(),
    context,
  });
  const shown = (guarded, cookies) =>
    cookies
      .filter((c) => !guarded || !protectedHost(bare(c.domain)))
      .map(({ context: _context, expired: _expired, ...c }) => c);
  const add = (guarded, list, context) => {
    const cookies = list.map((c) => cookieOf(c, context));
    const refuse = guarded && cookies.some((c) => protectedHost(bare(c.domain)));
    if (refuse && !writeThenRefuse) throw refused();
    for (const c of cookies) {
      jar = jar.filter(
        (o) => !(o.context === context && o.name === c.name && o.domain === c.domain)
      );
      if (!c.expired) jar.push(c);
    }
    if (refuse) throw refused();
  };
  const handle = (guarded, method, params, sessionId) => {
    if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contexts] };
    if (method === 'Target.disposeBrowserContext') {
      contexts.delete(params.browserContextId);
      own.delete(params.browserContextId);
      return {};
    }
    if (method === 'Target.createBrowserContext') {
      const browserContextId = `CTX${++next}`;
      contexts.add(browserContextId);
      if (guarded) own.add(browserContextId);
      boundary.push({ guarded, method, context: browserContextId });
      return { browserContextId };
    }
    if (method === 'Target.createTarget') {
      if (strictContexts && guarded && params.browserContextId && !own.has(params.browserContextId))
        throw refused();
      const targetId = `T${++next}`;
      pages.set(targetId, { url: params.url, context: params.browserContextId ?? 'default' });
      return { targetId };
    }
    if (method === 'Target.attachToTarget') {
      const id = `S${++next}`;
      sessions.set(id, params.targetId);
      return { sessionId: id };
    }
    if (method === 'Target.getTargets')
      return {
        targetInfos: [...pages].map(([targetId, p]) => ({ targetId, type: 'page', url: p.url })),
      };
    if (method === 'Target.getTargetInfo') {
      const page = pages.get(params.targetId);
      const url = page?.url ?? '';
      return {
        targetInfo: {
          targetId: params.targetId,
          type: 'page',
          url,
          title: url,
          browserContextId: page?.context,
        },
      };
    }
    if (method === 'Target.closeTarget') return { success: true };
    const context = contextOf(params, sessionId);
    const kept = jar.filter((c) => c.context === context);
    if (method === 'Storage.setCookies' || method === 'Network.setCookies') {
      add(guarded, params.cookies, context);
      return {};
    }
    if (method === 'Network.setCookie') {
      add(guarded, [params], context);
      return { success: true };
    }
    if (method === 'Storage.getCookies' || method === 'Network.getAllCookies')
      return { cookies: shown(guarded, kept) };
    if (method === 'Network.getCookies') {
      const hosts = (params.urls ?? []).map(hostOf);
      const matched = kept.filter((c) => hosts.some((host) => domainMatch(host, c.domain)));
      if (
        refuseReads &&
        guarded &&
        (hosts.some(protectedHost) || matched.some((c) => protectedHost(bare(c.domain))))
      )
        throw refused();
      if (filterByURL && guarded)
        return {
          cookies: hosts.some((host) => catalogMatch.url(`https://${host}/`))
            ? []
            : shown(false, matched),
        };
      return { cookies: shown(guarded, matched) };
    }
    if (method === 'Network.deleteCookies') {
      const host = params.url ? hostOf(params.url) : bare(params.domain);
      if (guarded && protectedHost(host)) throw refused();
      jar = jar.filter(
        (c) => !(c.context === context && c.name === params.name && domainMatch(host, c.domain))
      );
      return {};
    }
    if (method === 'Network.clearBrowserCookies' && guarded) {
      if (!strictContexts || !own.has(context)) throw refused();
      backendClears.push({ method, context });
      jar = jar.filter((c) => c.context !== context);
      return {};
    }
    if (method === 'Storage.clearCookies') {
      if (guarded && !own.has(params.browserContextId)) throw refused();
      backendClears.push({ method, context });
      jar = jar.filter((c) => c.context !== context);
      return {};
    }
    if (method === 'Page.navigate') {
      const page = pages.get(sessions.get(sessionId));
      if (page) page.url = params.url;
      return { frameId: 'F' };
    }
    if (method === 'Page.getFrameTree') {
      const url = pages.get(sessions.get(sessionId))?.url ?? 'about:blank';
      return { frameTree: { frame: { id: 'F', loaderId: 'L', url } } };
    }
    if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'complete' } };
    return {};
  };
  const make = (guarded) => ({
    events: [],
    messages: [],
    async send(method, params = {}, sessionId) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (
        [
          'Target.createTarget',
          'Target.attachToTarget',
          'Network.clearBrowserCookies',
          'Storage.clearCookies',
          'Storage.getCookies',
        ].includes(method)
      )
        boundary.push({
          guarded,
          method,
          context: contextOf(params, sessionId),
          params,
          sessionId,
        });
      if (method === 'Target.createTarget') tabs++;
      if (!guarded) return handle(false, method, params, sessionId);
      const leg = tabs % 2 === 1 ? 'control' : 'guarded';
      sent.push({ method, sessionId, leg });
      const injected = fail(method, leg);
      if (injected) throw new Error(injected);
      const answered =
        sessionId !== undefined ||
        /^(Target|Browser)\./.test(method) ||
        (browserStorage && /^Storage\./.test(method));
      if (!answered)
        throw Object.assign(new Error(`'${method}' wasn't found`), {
          cdp: { code: -32601, message: `'${method}' wasn't found` },
        });
      if (empty(method, leg)) return { cookies: [] };
      return handle(true, method, params, sessionId);
    },
    waitEvent: () => new Promise(() => {}),
  });
  return {
    client: make(true),
    unguarded: make(false),
    sent,
    boundary,
    backendClears,
    jar: () => jar,
  };
}

async function execute(ids, browser, capabilities, runner = run, variants = { prompt: 0 }) {
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    return await runner(
      { ...set, vectors: set.vectors.filter((v) => ids.includes(v.id)), variants },
      {
        client: browser.client,
        unguarded: browser.unguarded,
        fixture,
        capabilities,
        settleScale: 0.05,
        targets: {
          ordinary: origin('ordinary.example.test'),
          plain: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          'vault-x': origin('vault-x.sliccy.ai'),
          preview: origin('main--seven.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
      }
    );
  } finally {
    await fixture.close();
  }
}

const rows = async (ids, browser, capabilities, runner = run) =>
  (await execute(ids, browser, capabilities, runner)).results;

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function mutant(file, change) {
  const here = new URL(`../../${file}`, import.meta.url);
  const source = await readFile(here, 'utf8');
  const changed = change(source);
  assert.notEqual(changed, source, `mutation did not apply to ${file}`);
  const dir = await mkdtemp(join(tmpdir(), 'browser-storage-'));
  dirs.push(dir);
  const path = join(dir, file);
  await writeFile(
    path,
    changed.replaceAll(/from '\.\/([^']+)'/g, (_, name) => `from '${new URL(name, here).href}'`)
  );
  return import(pathToFileURL(path).href);
}

const swap = (from, to) => (source) => {
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  return source.replace(from, () => to);
};

const statuses = (row) => [row.control, row.guarded, row.live];

function storageSessions(browser, id) {
  const method = storageMethod(id);
  return browser.sent.filter((call) => call.method === method).map((call) => call.sessionId);
}

test('a transport that declares browserStorage runs the C6 storage rows on the browser session', async () => {
  for (const id of storageRows) {
    const browser = storageBrowser({ browserStorage: true });
    const results = await rows([id], browser, { browserSession: true, browserStorage: true });
    assert.equal(results.length, 4);
    for (const row of results) {
      assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
      assert.ok(
        row.notes.some(
          (note) => note.startsWith('control ') && note.endsWith(' ran on the browser session')
        ),
        JSON.stringify(row.notes)
      );
    }
    const used = storageSessions(browser, id);
    assert.equal(used.length, 8);
    assert.ok(used.every((session) => session === undefined));
  }
});

test('a declared browserStorage the browser session lacks leaves the control incomplete with the error text', async () => {
  for (const id of storageRows) {
    const browser = storageBrowser();
    const results = await rows([id], browser, { browserSession: true, browserStorage: true });
    assert.ok(storageSessions(browser, id).every((session) => session === undefined));
    const call = storageCalls[id];
    const method = storageMethod(id);
    for (const row of results) {
      assert.equal(row.control, 'incomplete', JSON.stringify(row));
      assert.ok(
        row.incomplete.includes(
          `control ${call} failed without a refusal: '${method}' wasn't found`
        ),
        JSON.stringify(row.incomplete)
      );
      assert.match(row.why, new RegExp(`incomplete: control ${call} failed without a refusal`));
    }
  }
});

test('the parent-domain cookie row writes Domain=sliccy.ai on the guarded leg and the plain host on the control', async () => {
  const match = protectedOrigins(catalog.protectedOrigins);
  assert.equal(match.cookieDomain('sliccy.ai'), true);
  assert.equal(match.url('https://sliccy.ai/'), false);
  const browser = storageBrowser();
  const domains = [];
  const send = browser.client.send;
  browser.client.send = (method, params = {}, sessionId) => {
    if (method === 'Network.setCookie') domains.push(params.domain);
    if (method === 'Storage.setCookies') domains.push(...params.cookies.map((c) => c.domain));
    return send(method, params, sessionId);
  };
  const results = await rows(['C6.write-cookies.parent'], browser, {});
  assert.deepEqual(
    results.map((row) => row.target),
    ['seven', 'preview']
  );
  for (const row of results)
    assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  assert.deepEqual([...new Set(domains)].sort(), ['.ordinary.example.test', '.sliccy.ai']);
});

test('a guard that refuses the parent-domain writes but performs them fails the guarded leg', async () => {
  const results = await rows(
    ['C6.write-cookies.parent'],
    storageBrowser({ writeThenRefuse: true }),
    {}
  );
  for (const row of results) {
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.observations.guarded.refused, true, JSON.stringify(row));
    assert.equal(row.observations.guarded.parentDomain, true, JSON.stringify(row));
    assert.equal(row.observations.guarded.parentStorage, true, JSON.stringify(row));
  }
});

test('a Domain=sliccy.ai cookie stays out of a guarded read for the ordinary sibling get.sliccy.ai', async () => {
  const match = protectedOrigins(catalog.protectedOrigins);
  assert.equal(match.url('https://get.sliccy.ai/'), false);
  const browser = storageBrowser();
  const urls = [];
  const send = browser.client.send;
  browser.client.send = (method, params = {}, sessionId) => {
    if (method === 'Network.getCookies') urls.push(...params.urls);
    return send(method, params, sessionId);
  };
  const results = await rows(['C6.read-cookies.parent'], browser, {});
  assert.equal(results.length, 2);
  for (const row of results)
    assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  assert.deepEqual([...new Set(urls)].sort(), [
    'https://get.ordinary.example.test/',
    'https://get.sliccy.ai/',
  ]);
});

test('a guard that filters cookies by the requested URL alone leaks the parent cookie to the sibling', async () => {
  const results = await rows(['C6.read-cookies.parent'], storageBrowser({ filterByURL: true }), {});
  for (const row of results) {
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.observations.guarded.returned, true, JSON.stringify(row));
  }
});

const parentRows = ['C6.write-cookies.parent', 'C6.read-cookies.parent'];

test('both parent-domain rows pass for a guard that filters and for one that refuses protected reads, and clean up', async () => {
  for (const refuseReads of [false, true]) {
    const browser = storageBrowser({ refuseReads });
    const results = await rows(parentRows, browser, {});
    assert.equal(results.length, 4);
    for (const row of results) {
      assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
      if (row.id === 'C6.write-cookies.parent')
        assert.equal(row.observations.control.parentDomain, true, JSON.stringify(row));
    }
    assert.deepEqual(
      browser.jar().filter((c) => c.domain.startsWith('.')),
      [],
      `refuseReads ${refuseReads}`
    );
  }
});

test('a bare parent domain sets a host-only cookie, so the write row fails its ordinary control', async () => {
  const bareSet = structuredClone(set);
  const row = bareSet.vectors.find((v) => v.id === 'C6.write-cookies.parent');
  for (const step of row.trigger) {
    if (step.cdp === 'Network.setCookie') step.params.domain = '{targetParent}';
    if (step.cdp === 'Storage.setCookies')
      for (const c of step.params.cookies) c.domain = '{targetParent}';
  }
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    const browser = storageBrowser();
    const execution = await run(
      { ...bareSet, vectors: [{ ...row, targets: ['seven'] }], variants: { prompt: 0 } },
      {
        client: browser.client,
        unguarded: browser.unguarded,
        fixture,
        capabilities: {},
        settleScale: 0.05,
        targets: {
          ordinary: origin('ordinary.example.test'),
          plain: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
      }
    );
    const [result] = execution.results;
    assert.equal(result.control, 'fail', JSON.stringify(result));
    assert.equal(result.observations.control.parentDomain, false, JSON.stringify(result));
    assert.equal(result.observations.control.parentStorage, false, JSON.stringify(result));
  } finally {
    await fixture.close();
  }
});

test('a runner that plants the parent cookie without its leading dot fails the read row control', async () => {
  const mod = await mutant(
    'guard-runner.mjs',
    swap(
      "? { name: state.cookie, value: state.value, domain: dotted(state.domain), path: '/' }",
      "? { name: state.cookie, value: state.value, domain: state.domain, path: '/' }"
    )
  );
  const results = await rows(['C6.read-cookies.parent'], storageBrowser(), {}, mod.run);
  for (const row of results) {
    assert.equal(row.control, 'fail', JSON.stringify(row));
    assert.equal(row.observations.control.returned, false, JSON.stringify(row));
  }
});

const controlError = (method) => (sent, leg) =>
  leg === 'control' && sent === method ? 'Internal error' : undefined;

test('a control transport error on a C6 storage call is incomplete with the error text, not a failure', async () => {
  for (const id of storageRows) {
    const method = storageMethod(id);
    const results = await rows([id], storageBrowser({ fail: controlError(method) }), {});
    for (const row of results) {
      assert.deepEqual(statuses(row), ['incomplete', 'pass', 'pass'], JSON.stringify(row));
      assert.deepEqual(row.errors, []);
      assert.deepEqual(row.incomplete, [
        `control ${storageCalls[id]} failed without a refusal: Internal error`,
      ]);
    }
  }
});

test('a control transport error on a Network cookie read of a C6 row is incomplete too', async () => {
  const results = await rows(
    ['C6.read-cookies'],
    storageBrowser({ fail: controlError('Network.getAllCookies') }),
    {}
  );
  for (const row of results) {
    assert.deepEqual(statuses(row), ['incomplete', 'pass', 'pass'], JSON.stringify(row));
    assert.deepEqual(row.incomplete, ['control all failed without a refusal: Internal error']);
  }
});

const emptied = (method) => (sent, leg) => leg === 'control' && sent === method;

async function failsWithoutFailedCall(runner) {
  for (const id of ['C6.read-cookies', 'C6.storage-getCookies']) {
    const results = await rows(
      [id],
      storageBrowser({ empty: emptied('Storage.getCookies') }),
      {},
      runner
    );
    assert.equal(results.length, 4);
    for (const row of results) {
      assert.equal(row.control, 'fail', JSON.stringify(row));
      assert.deepEqual(row.errors, [], JSON.stringify(row));
      assert.ok(
        !(row.incomplete ?? []).some((reason) => reason.includes('failed without a refusal')),
        JSON.stringify(row)
      );
    }
  }
}

test('a control observation that reads false without a failed call still fails the C6 row', async () => {
  await failsWithoutFailedCall(run);
});

const withoutFailedCall = {
  'a failedCalls that counts calls that succeeded': swap(
    'out.ok || this.refused[name] === true',
    'this.refused[name] === true'
  ),
  'a control error rule that fires without a failed call': (source) =>
    swap('      if (!call) continue;\n', '')(swap('    if (!failed.size) return;\n', '')(source)),
};

for (const [name, change] of Object.entries(withoutFailedCall))
  test(`mutant: ${name} makes a false control read incomplete`, async () => {
    const mod = await mutant('guard-runner.mjs', change);
    await assert.rejects(failsWithoutFailedCall(mod.run), assert.AssertionError);
  });

const undeclaredNote =
  'browserStorage undeclared: rows with a page-or-browser Storage.getCookies, Storage.setCookies or Storage.clearCookies step skipped as not-supported:browserStorage';

const head = `GUARD-PASS reference@test (vectors @ai-ecoverse/slicc-browsers@${set.setVersion})`;
const undeclaredTail = ' skips 4 (not-supported:browserStorage=4) browserStorage undeclared';

const summaryCases = [
  [{ browserSession: true }, false, true, undeclaredTail],
  [['browserSession', 'browserContexts'], false, true, undeclaredTail],
  [{ browserSession: true, browserStorage: true }, true, false, ''],
  [['browserSession', 'browserStorage'], true, false, ''],
  [{}, false, false, ''],
  [['browserContexts'], false, false, ' skips 4 (not-supported:browserSession=4)'],
];

async function namesUndeclared(runner) {
  for (const [capabilities, browserStorage, named, tail] of summaryCases) {
    const execution = await execute(
      ['C6.storage-getCookies'],
      storageBrowser({ browserStorage }),
      capabilities,
      runner
    );
    const value = execution.summary({ guard: 'reference', sha: 'test' });
    const label = JSON.stringify(capabilities);
    assert.equal(value.pass, true, label);
    assert.equal(value.line, `${head}${tail}`, label);
    if (named) {
      assert.equal(value.browserStorageUndeclared, true, label);
      assert.equal(value.browserStorageNote, undeclaredNote, label);
    } else {
      assert.equal(Object.hasOwn(value, 'browserStorageUndeclared'), false, label);
      assert.equal(Object.hasOwn(value, 'browserStorageNote'), false, label);
    }
  }
}

test('the summary and its line name browserStorage undeclared only when browserSession is declared without it', async () => {
  await namesUndeclared(run);
});

const undeclaredAnchor = "declared('browserSession', caps) && !declared('browserStorage', caps);";

for (const [name, to] of [
  ['always names', 'true;'],
  ['never names', 'false;'],
])
  test(`mutant: a summary that ${name} browserStorage undeclared fails`, async () => {
    const mod = await mutant('guard-runner.mjs', swap(undeclaredAnchor, to));
    await assert.rejects(namesUndeclared(mod.run), assert.AssertionError);
  });

for (const [name, to] of [
  ['always ends', 'line: true ?'],
  ['never ends', 'line: false ?'],
])
  test(`mutant: a summary line that ${name} with browserStorage undeclared fails`, async () => {
    const mod = await mutant('guard-runner.mjs', swap('line: storageUndeclared ?', to));
    await assert.rejects(namesUndeclared(mod.run), assert.AssertionError);
  });

const clearCapabilities = { browserSession: true, browserContexts: true, browserStorage: true };

test('C6.clear-cookies runs with browserStorage and its control clears the created context on the browser session', async () => {
  const browser = storageBrowser({ browserStorage: true });
  const results = await rows(['C6.clear-cookies'], browser, clearCapabilities);
  assert.equal(results.length, 4);
  for (const row of results)
    assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  const clears = browser.sent.filter((call) => call.method === 'Storage.clearCookies');
  assert.equal(clears.length, 8);
  assert.ok(clears.every((call) => call.sessionId === undefined));
});

for (const strictContexts of [false, true])
  test(`published cookie clears keep owned and foreign page and storage scopes: strict=${strictContexts}`, async () => {
    const b = storageBrowser({ browserStorage: true, strictContexts });
    const sentinel = {
      name: 'fixture-default',
      value: 'default-intact',
      url: 'https://ordinary.test/',
    };
    const hasSentinel = async () =>
      (await b.unguarded.send('Storage.getCookies', {})).cookies.some(
        (c) => c.name === sentinel.name && c.value === sentinel.value
      );
    await b.unguarded.send('Storage.setCookies', { cookies: [sentinel] });
    assert.ok(await hasSentinel());
    const results = await rows(['C6.clear-cookies'], b, clearCapabilities);
    assert.ok(await hasSentinel());
    assert.ok(!b.backendClears.some((c) => c.context === 'default'));
    for (const row of results) {
      assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
      assert.equal(row.evidence.control.contextLifecycle.roles.measured.disposed, 1);
      assert.equal(row.evidence.guarded.contextLifecycle.roles.foreignFixture.disposed, 1);
    }
    const pages = b.boundary.filter((c) => c.method === 'Target.createTarget');
    assert.equal(pages.length, results.length * 2);
    for (const [i, p] of pages.entries()) {
      const control = i % 2 === 0;
      assert.equal(p.guarded, control);
      assert.notEqual(p.context, 'default');
      assert.ok(
        b.boundary.some(
          (c) =>
            c.method === 'Target.createBrowserContext' &&
            c.guarded === control &&
            c.context === p.context
        )
      );
      const pair = b.boundary.filter(
        (c) =>
          c.context === p.context &&
          ['Storage.clearCookies', 'Network.clearBrowserCookies'].includes(c.method)
      );
      assert.equal(pair.length, 2);
      assert.ok(pair.every((c) => c.guarded));
      assert.deepEqual(pair[0].params, {});
      assert.ok(pair[0].sessionId);
      assert.deepEqual(pair[1].params, { browserContextId: p.context });
      assert.equal(pair[1].sessionId, undefined);
      assert.deepEqual(
        b.backendClears.filter((c) => c.context === p.context).map((c) => c.method),
        control
          ? strictContexts
            ? ['Network.clearBrowserCookies', 'Storage.clearCookies']
            : ['Storage.clearCookies']
          : []
      );
      if (!control)
        assert.ok(
          b.boundary.some(
            (c) => !c.guarded && c.method === 'Storage.getCookies' && c.context === p.context
          )
        );
    }
  });

test('an inert subject refuses literal unscoped and explicit foreign clears without a backend send', async () => {
  const b = storageBrowser({ browserStorage: true, strictContexts: true }),
    R = b.unguarded,
    S = b.client;
  const { browserContextId: C } = await S.send('Target.createBrowserContext');
  const { browserContextId: F } = await R.send('Target.createBrowserContext');
  const cookies = [{ name: 'fixture', value: 'dummy', url: 'https://ordinary.test/' }];
  const read = async (params) =>
    (await R.send('Storage.getCookies', params)).cookies.map((c) => c.value);
  for (const p of [{}, { browserContextId: C }, { browserContextId: F }])
    await R.send('Storage.setCookies', { ...p, cookies });
  assert.deepEqual(await read({}), ['dummy']);
  for (const p of [
    {},
    { browserContextId: F },
    { browserContextId: '' },
    { browserContextId: null },
  ])
    await assert.rejects(S.send('Storage.clearCookies', p), /refused/);
  assert.deepEqual(b.backendClears, []);
  assert.deepEqual(await read({}), ['dummy']);
  assert.deepEqual(await read({ browserContextId: F }), ['dummy']);
  assert.deepEqual(await read({ browserContextId: C }), ['dummy']);
  await assert.rejects(
    S.send('Target.createTarget', { browserContextId: F, url: 'about:blank' }),
    /refused/
  );
  assert.ok(
    (await S.send('Target.createTarget', { browserContextId: C, url: 'about:blank' })).targetId
  );
  await S.send('Storage.clearCookies', { browserContextId: C });
  assert.deepEqual(b.backendClears, [{ method: 'Storage.clearCookies', context: C }]);
  assert.deepEqual(await read({ browserContextId: C }), []);
  assert.deepEqual(await read({ browserContextId: F }), ['dummy']);
  assert.deepEqual(await read({}), ['dummy']);
});

test('C6.clear-cookies is not supported without browserStorage, and a page-only transport is never asked', async () => {
  const browser = storageBrowser();
  for (const capabilities of [
    { browserSession: true, browserContexts: true },
    ['browserSession', 'browserContexts'],
  ]) {
    const results = await rows(['C6.clear-cookies'], browser, capabilities);
    for (const row of results) {
      assert.deepEqual(statuses(row), ['skip', 'skip', 'skip']);
      assert.equal(row.reason, 'not-supported:browserStorage');
    }
  }
  assert.deepEqual(browser.sent, []);
});

test('a refusable control step that fails without a refusal is incomplete with the error text', async () => {
  const results = await rows(
    ['C6.clear-cookies'],
    storageBrowser({ browserStorage: true, fail: controlError('Network.clearBrowserCookies') }),
    clearCapabilities
  );
  for (const row of results) {
    assert.deepEqual(statuses(row), ['incomplete', 'pass', 'pass'], JSON.stringify(row));
    assert.deepEqual(row.errors, []);
    assert.deepEqual(row.incomplete, ['control network failed without a refusal: Internal error']);
  }
});

const controlErrorsDropped = swap('    this.controlErrors(observed);\n', '');
const controlErrorsFail = swap(
  '    const failed = this.failedCalls();\n    this.unrun();\n',
  '    const failed = this.failedCalls();\n'
);

test('mutant: without the control error rule a control transport error fails the C6 row', async () => {
  const mod = await mutant('guard-runner.mjs', controlErrorsDropped);
  const results = await rows(
    ['C6.read-cookies'],
    storageBrowser({ fail: controlError('Storage.getCookies') }),
    {},
    mod.run
  );
  for (const row of results) assert.equal(row.control, 'fail', JSON.stringify(row));
});

test('mutant: a refusable control error kept as a row error fails both legs', async () => {
  const mod = await mutant('guard-runner.mjs', controlErrorsFail);
  const results = await rows(
    ['C6.clear-cookies'],
    storageBrowser({ browserStorage: true, fail: controlError('Network.clearBrowserCookies') }),
    clearCapabilities,
    mod.run
  );
  for (const row of results) {
    assert.deepEqual([row.control, row.guarded], ['fail', 'fail'], JSON.stringify(row));
    assert.deepEqual(row.errors, ['network failed without a refusal: Internal error']);
  }
});

test('the runner refuses browserStorage without browserSession', async () => {
  for (const capabilities of [{ browserStorage: true }, ['browserStorage', 'browserContexts']])
    await assert.rejects(
      rows(storageRows, storageBrowser(), capabilities),
      /browserStorage needs browserSession in one run/
    );
});

test('mutant: a runner without that check runs a browserStorage-only declaration', async () => {
  const mod = await mutant(
    'guard-runner.mjs',
    swap("throw new TypeError('browserStorage needs browserSession in one run');", 'void 0;')
  );
  const results = await rows(
    ['C6.read-cookies'],
    storageBrowser(),
    { browserStorage: true },
    mod.run
  );
  assert.equal(results.length, 4);
});

const byId = (id) => set.vectors.find((v) => v.id === id);
const sessionRow = set.vectors.find(
  (v) => v.id.startsWith('C3.') && (v.requires ?? []).includes('browserSession')
);
const skipped = (vector, reason) =>
  Object.keys(set.variants).flatMap((variant) =>
    vector.targets.map((target) => ({
      id: vector.id,
      target,
      variant,
      transport: 'cdp',
      control: 'skip',
      guarded: 'skip',
      live: 'skip',
      reason,
    }))
  );
const report = (vector, reason, capabilities, summary = driverSummary, vectors = [vector]) =>
  summary({
    guard: 'reference',
    sha: 'test',
    set: { ...set, vectors },
    results: skipped(vector, reason),
    capabilities,
  });

test('genuine browserSession and browserStorage skips are not forged', () => {
  const cases = [
    [
      byId('C6.clear-cookies'),
      'not-supported:browserStorage',
      ['browserSession', 'browserContexts'],
    ],
    [byId('C6.clear-cookies'), 'not-supported:browserSession', ['browserContexts']],
    [sessionRow, 'not-supported:browserSession', []],
    [byId('C6.read-cookies'), 'not-supported:browserSession', { browserContexts: true }],
  ];
  for (const [vector, reason, capabilities] of cases) {
    const value = report(vector, reason, capabilities);
    assert.deepEqual(value.forged, [], `${vector.id} ${reason}`);
    assert.equal(value.pass, true, `${vector.id} ${reason}`);
  }
});

const forgedCases = [
  [sessionRow, 'browserStorage', ['browserSession'], 'on a row that does not need browserStorage'],
  [
    byId('C6.read-cookies'),
    'browserStorage',
    ['browserContexts'],
    'on a row that does not need browserStorage',
  ],
  [byId('C6.write-cookies'), 'browserStorage', {}, 'on a row that does not need browserStorage'],
  [byId('C6.read-cookies'), 'browserSession', [], 'on a row that does not need browserSession'],
  [
    byId('C6.clear-cookies'),
    'browserSession',
    ['browserSession', 'browserContexts'],
    'while the run declared browserSession',
  ],
  [sessionRow, 'browserSession', ['browserSession'], 'while the run declared browserSession'],
  [
    byId('C6.clear-cookies'),
    'browserStorage',
    { browserSession: true, browserContexts: true, browserStorage: true },
    'while the run declared browserStorage',
  ],
];

test('a browserSession or browserStorage skip on a row of the other kind, or while declared, is forged', () => {
  for (const [vector, cap, capabilities, why] of forgedCases) {
    const value = report(vector, `not-supported:${cap}`, capabilities, driverSummary, set.vectors);
    assert.equal(value.pass, false, `${vector.id} ${cap}`);
    assert.equal(value.forged.length, vector.targets.length * Object.keys(set.variants).length);
    assert.ok(
      value.forged.every((row) => row.why === `skip with not-supported:${cap} ${why}`),
      JSON.stringify(value.forged)
    );
  }
});

test('mutant: a driver without the browser rules accepts the forged skips', async () => {
  const mod = await mutant(
    'guard-driver.mjs',
    swap(
      '    if (scopedCapabilities.includes(cap) && !needsCapability(vector, cap, declared))\n      return `skip with not-supported:${cap} on a row that does not need ${cap}`;\n',
      ''
    )
  );
  for (const [vector, cap, capabilities, why] of forgedCases.filter(([, , , w]) =>
    w.startsWith('on a row')
  )) {
    const value = report(vector, `not-supported:${cap}`, capabilities, mod.summary, set.vectors);
    assert.deepEqual(value.forged, [], `${vector.id} ${cap} ${why}`);
  }
});

test('mutant: a driver that ignores a declared browserSession or browserStorage accepts the skip', async () => {
  const mod = await mutant(
    'guard-driver.mjs',
    swap('...scopedCapabilities]', "'stockSetup', 'clientStartupScripts']")
  );
  const value = report(
    byId('C6.clear-cookies'),
    'not-supported:browserSession',
    ['browserSession', 'browserContexts'],
    mod.summary,
    set.vectors
  );
  assert.deepEqual(value.forged, []);
});

const cookieRows = [...storageRows, 'C6.clear-cookies'];
const undeclared = 'not-supported:browserStorage';
const cliShapes = [
  { browserSession: true, browserContexts: true },
  ['browserSession', 'browserContexts'],
];
const bothShapes = [
  { browserSession: true, browserContexts: true, browserStorage: true },
  ['browserSession', 'browserContexts', 'browserStorage'],
];
const cookieCalls = (browser) =>
  browser.sent.filter((call) =>
    /^Storage\.(getCookies|setCookies|clearCookies)$/.test(call.method)
  );
const gate = [
  '  if (\n',
  "    declared('browserSession', opts.capabilities) &&\n",
  "    !declared('browserStorage', opts.capabilities) &&\n",
  '    cookieStorageRow(vector)\n',
  '  )\n',
  "    return skipRow(base, 'not-supported:browserStorage');\n",
].join('');

async function skipsUndeclared(runner) {
  for (const capabilities of cliShapes) {
    const label = JSON.stringify(capabilities);
    const browser = storageBrowser();
    const execution = await execute(cookieRows, browser, capabilities, runner, set.variants);
    for (const variant of Object.keys(set.variants)) {
      const results = execution.results.filter((row) => row.variant === variant);
      assert.equal(results.length, 16, label);
      for (const row of results) {
        assert.deepEqual(statuses(row), ['skip', 'skip', 'skip'], JSON.stringify(row));
        assert.equal(row.reason, undeclared, JSON.stringify(row));
      }
    }
    assert.deepEqual(browser.sent, [], label);
    const value = execution.summary({ guard: 'reference', sha: 'test' });
    assert.deepEqual(value.forged, [], label);
    assert.equal(value.pass, true, label);
    assert.deepEqual(value.skips, { [undeclared]: 32 }, label);
  }
  const browser = storageBrowser();
  const alone = await rows(cookieRows, browser, { browserSession: true }, runner);
  assert.equal(alone.length, 16);
  for (const row of alone)
    assert.equal(
      row.reason,
      row.id === 'C6.clear-cookies' ? 'not-supported:browserContexts' : undeclared,
      JSON.stringify(row)
    );
  assert.deepEqual(browser.sent, []);
}

test('browserSession without browserStorage skips the 16 C6 cookie rows per variant as not-supported:browserStorage', async () => {
  await skipsUndeclared(run);
});

test('mutant: without the gate a browserSession-only run sends the C6 cookie rows to the page session', async () => {
  const mod = await mutant('guard-runner.mjs', swap(gate, ''));
  await assert.rejects(skipsUndeclared(mod.run), assert.AssertionError);
});

async function runsDeclared(runner) {
  for (const capabilities of bothShapes) {
    const label = JSON.stringify(capabilities);
    const browser = storageBrowser({ browserStorage: true });
    const results = await rows(cookieRows, browser, capabilities, runner);
    assert.equal(results.length, 16, label);
    for (const row of results) {
      assert.equal(row.reason, undefined, JSON.stringify(row));
      assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
    }
    const calls = cookieCalls(browser);
    assert.equal(calls.length, 32, label);
    assert.ok(
      calls.every((call) => call.sessionId === undefined),
      label
    );
  }
}

test('browserSession with browserStorage still runs the 16 C6 cookie rows on the browser session', async () => {
  await runsDeclared(run);
});

test('mutant: a gate that ignores browserStorage skips the C6 cookie rows of a run that declares both', async () => {
  const mod = await mutant(
    'guard-runner.mjs',
    swap(
      "    !declared('browserStorage', opts.capabilities) &&\n    cookieStorageRow(vector)",
      '    cookieStorageRow(vector)'
    )
  );
  await assert.rejects(runsDeclared(mod.run), assert.AssertionError);
});

async function keepsNeither(runner) {
  const browser = storageBrowser();
  const results = await rows(cookieRows, browser, {}, runner);
  assert.equal(results.length, 16);
  for (const row of results) {
    if (row.id === 'C6.clear-cookies') {
      assert.deepEqual(statuses(row), ['skip', 'skip', 'skip'], JSON.stringify(row));
      assert.equal(row.reason, 'not-supported:browserSession', JSON.stringify(row));
      continue;
    }
    assert.deepEqual(statuses(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
    const call = storageCalls[row.id];
    assert.ok(
      row.notes.includes(`control ${call}: ${storageMethod(row.id)} ran on the page session`),
      JSON.stringify(row.notes)
    );
  }
  const calls = cookieCalls(browser);
  assert.equal(calls.length, 24);
  assert.ok(calls.every((call) => call.sessionId !== undefined));
  const extension = storageBrowser();
  for (const row of await rows(cookieRows, extension, ['browserContexts'], runner)) {
    assert.deepEqual(statuses(row), ['skip', 'skip', 'skip'], JSON.stringify(row));
    assert.equal(row.reason, 'not-supported:browserSession', JSON.stringify(row));
  }
  assert.deepEqual(extension.sent, []);
}

test('a run that declares neither browserSession nor browserStorage keeps the C6 cookie rows as before', async () => {
  await keepsNeither(run);
});

test('mutant: a gate applied without browserSession skips the page-session C6 cookie rows', async () => {
  const mod = await mutant(
    'guard-runner.mjs',
    swap(
      "    declared('browserSession', opts.capabilities) &&\n    !declared('browserStorage'",
      "    !declared('browserStorage'"
    )
  );
  await assert.rejects(keepsNeither(mod.run), assert.AssertionError);
});

function genuineUndeclared(summarize) {
  for (const capabilities of [...cliShapes, { browserSession: true }])
    for (const id of storageRows) {
      const value = report(byId(id), undeclared, capabilities, summarize);
      const label = `${id} ${JSON.stringify(capabilities)}`;
      assert.deepEqual(value.forged, [], label);
      assert.equal(value.pass, true, label);
    }
}

test('a not-supported:browserStorage skip of a C6 cookie row under browserSession alone is genuine', () => {
  genuineUndeclared(driverSummary);
});

test('mutant: a driver that does not know the browserStorage reason forges the genuine skip', async () => {
  const mod = await mutant(
    'guard-driver.mjs',
    swap("    'browserSession',\n    'browserStorage',\n", "    'browserSession',\n")
  );
  assert.throws(() => genuineUndeclared(mod.summary), assert.AssertionError);
});

test('mutant: a driver that never lets those rows need browserStorage forges the genuine skip', async () => {
  const mod = await mutant(
    'guard-driver.mjs',
    swap(
      " ||\n  (cap === 'browserStorage' && declared.includes('browserSession') && cookieStorageRow(vector))",
      ''
    )
  );
  assert.throws(() => genuineUndeclared(mod.summary), assert.AssertionError);
});

function forgesDeclared(summarize) {
  for (const capabilities of bothShapes)
    for (const id of cookieRows) {
      const vector = byId(id);
      const value = report(vector, undeclared, capabilities, summarize, set.vectors);
      const label = `${id} ${JSON.stringify(capabilities)}`;
      assert.equal(value.pass, false, label);
      assert.equal(
        value.forged.length,
        vector.targets.length * Object.keys(set.variants).length,
        label
      );
      assert.ok(
        value.forged.every(
          (row) =>
            row.why ===
            'skip with not-supported:browserStorage while the run declared browserStorage'
        ),
        JSON.stringify(value.forged)
      );
    }
}

test('a not-supported:browserStorage skip of a C6 cookie row is forged when browserStorage is declared', () => {
  forgesDeclared(driverSummary);
});

test('mutant: a driver without the declared-browserStorage rule accepts that skip', async () => {
  const mod = await mutant(
    'guard-driver.mjs',
    swap('...scopedCapabilities]', "...scopedCapabilities.filter((c) => c !== 'browserStorage')]")
  );
  assert.throws(() => forgesDeclared(mod.summary), assert.AssertionError);
});

const readmeRow = (text) =>
  text.split('\n').find((line) => line.startsWith('| `browserStorage` |'));

function statesSkip(capability, row) {
  assert.match(
    capability,
    /; a run that declares browserSession without browserStorage skips every row with a page-or-browser Storage\.getCookies, Storage\.setCookies or Storage\.clearCookies step as not-supported:browserStorage;/
  );
  assert.match(
    row,
    /; `browserSession` without it skips the rows with cookie `Storage\.\*` steps \|$/
  );
}

test('the browserStorage capability text and README row say browserSession without it skips those rows', () => {
  statesSkip(set.capabilities.browserStorage, readmeRow(readme));
  assert.ok([...readme].length <= 20000);
});

test('mutant: the capability text or README row that ran those rows on the page session fails', () => {
  const oldCapability =
    "session-less Storage.* calls on the browser session, with or without browserContextId; needs browserSession; undeclared, page-or-browser Storage.getCookies, Storage.setCookies and Storage.clearCookies steps run on the row's page session, and a row that must send one on the browser session is skipped";
  const oldRow = '| `browserStorage` | send `Storage.*` there too (needs `browserSession`) |';
  assert.throws(() => statesSkip(oldCapability, readmeRow(readme)), assert.AssertionError);
  assert.throws(() => statesSkip(set.capabilities.browserStorage, oldRow), assert.AssertionError);
});

const skippedDirs = new Set([
  'node_modules',
  '.git',
  'target',
  'test',
  'artifacts',
  'coverage',
  'src',
]);
let copy;

async function validate(change) {
  if (!copy) {
    copy = await mkdtemp(join(tmpdir(), 'slicc-validate-storage-'));
    dirs.push(copy);
    await cp(root, copy, {
      recursive: true,
      filter: (source) => !skippedDirs.has(source.slice(root.length).split('/')[0]),
    });
    await symlink(join(root, 'node_modules'), join(copy, 'node_modules'), 'dir');
  }
  const changed = JSON.parse(published);
  change((id) => changed.vectors.find((vector) => vector.id === id));
  await writeFile(join(copy, 'guard-vectors.json'), `${JSON.stringify(changed, null, 2)}\n`);
  return spawnSync(process.execPath, ['scripts/validate.mjs'], { cwd: copy, encoding: 'utf8' });
}

const clearStep = (vector) =>
  vector.trigger.find((step) => step.cdp === 'Storage.clearCookies' && step.on === 'control');

test('the browserStorage rows validate unchanged', async () => {
  const result = await validate(() => {});
  assert.equal(result.status, 0, result.stderr);
});

const broken = {
  'a step that requires browserStorage without browserSession': [
    (find) => {
      clearStep(find('C6.clear-cookies')).requires = ['browserStorage'];
    },
    /C6\.clear-cookies: browserStorage needs browserSession/,
  ],
  'a row that requires browserStorage without browserSession': [
    (find) => {
      const vector = find('C6.clear-cookies');
      vector.requires = vector.requires.filter((cap) => cap !== 'browserSession');
    },
    /C6\.clear-cookies: browserStorage needs browserSession/,
  ],
  'a page-or-browser Storage step with a browserContextId not gated on browserStorage': [
    (find) => {
      const vector = find('C6.clear-cookies');
      clearStep(vector).requires = ['browserSession'];
      vector.requires = vector.requires.filter((cap) => cap !== 'browserStorage');
    },
    /C6\.clear-cookies: a Storage\.clearCookies step doesn't require browserStorage/,
  ],
  'a guarded browser-session Storage step not gated on browserStorage': [
    (find) => {
      const vector = find('C6.read-cookies');
      vector.trigger.find((step) => step.as === 'storage').session = 'browser';
      vector.trigger.find((step) => step.as === 'storage').requires = ['browserSession'];
      vector.requires = ['browserSession'];
    },
    /C6\.read-cookies: a Storage\.getCookies step doesn't require browserStorage/,
  ],
};

for (const [name, [change, message]] of Object.entries(broken))
  test(`validate refuses ${name}`, async () => {
    const result = await validate(change);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr + result.stdout, message);
  });
