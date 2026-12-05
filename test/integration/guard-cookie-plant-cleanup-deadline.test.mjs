import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import catalog from '../../catalog.json' with { type: 'json' };
import { cookiePlantHandleApi } from '../../cookie-plant.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { cookiePlantFake } from './cookie-plant-fake.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const { clearCookie } = cookiePlantHandleApi;
const reference =
  process.env.C10_REFERENCE_RUNNER &&
  (await import(pathToFileURL(process.env.C10_REFERENCE_RUNNER).href)).run;
const vector = vectors.vectors.find((v) => v.id === 'C10.cookie-plant');
const port = 4180;
const origin = (host) => `http://${host}:${port}`;
const guardedPlant = (url) => /[?&]n=plant-guard-[^&]*-guarded-/.test(url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const pathMs = 6000;
const attemptMs = 8500;

function pruned(paths) {
  const keys = new Set(paths.flatMap((p) => [`${p}Planted`, `${p}Answered`, `${p}Refused`]));
  const keep = (expected) =>
    Object.fromEntries(Object.entries(expected ?? {}).filter(([key]) => keys.has(key)));
  return {
    ...vector,
    targets: ['seven'],
    expected: keep(vector.expected),
    control: { ...vector.control, expected: keep(vector.control.expected) },
    observe: Object.fromEntries(Object.entries(vector.observe).filter(([key]) => keys.has(key))),
  };
}

function watched(client, onSend) {
  return {
    ...client,
    get events() {
      return client.events;
    },
    send: (method, params = {}, sessionId) =>
      onSend(method, params, () => client.send(method, params, sessionId)),
  };
}

function hold(trace, owner, send, { startAt = 0, at = 0 } = {}) {
  const entry = { owner, startAt, at, outcome: null, started: false, delivered: false };
  entry.start = () => {
    entry.started = true;
    send().then(
      (value) => {
        entry.outcome = { value };
      },
      (error) => {
        entry.outcome = { error };
      }
    );
  };
  if (!startAt) entry.start();
  trace.held.push(entry);
  return new Promise((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
}

async function release(trace) {
  for (const entry of trace.held) {
    if (entry.delivered) continue;
    if (!entry.started && Date.now() >= entry.startAt) entry.start();
    if (!entry.outcome || Date.now() < entry.at) continue;
    entry.delivered = true;
    entry.owner.settledAt = Date.now();
    trace.capturing = entry.owner;
    if ('error' in entry.outcome) entry.reject(entry.outcome.error);
    else entry.resolve(entry.outcome.value);
    await flush();
    trace.capturing = null;
  }
}

async function drive(t, trace, promise) {
  const state = { done: false };
  const running = promise.finally(() => {
    state.done = true;
  });
  while (!state.done || trace.held.some((entry) => !entry.delivered)) {
    await flush();
    await release(trace);
    assert.ok(Date.now() < 1_090_000, 'virtual-clock replay did not finish');
    t.mock.timers.tick(1);
  }
  await flush();
  return running;
}

async function runRow(
  runner,
  t,
  {
    paths = ['fulfillArray'],
    continued = false,
    leaking = false,
    orphans = [],
    stall = null,
    slowCanary = 0,
    readerLegacy = false,
  } = {}
) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  t.mock.method(Math, 'random', () => 0.5);
  const trace = {
    sent: [],
    held: [],
    orphans: [],
    capturing: null,
    deletes: { control: [], guarded: [] },
    triggers: 0,
  };
  const entries = [];
  const fixture = {
    port,
    origin: origin('fixture.example.test'),
    log: async () => {
      if (stall && trace.triggers === stall.trigger && !trace.stalled) {
        trace.stalled = true;
        await sleep(stall.ms);
      }
      return structuredClone(entries);
    },
    record: (url) =>
      entries.push({ time: Date.now(), url: String(url ?? ''), method: 'GET', headers: {} }),
    releaseSlow: () => {},
  };
  const browser = cookiePlantFake({
    continueItself: continued,
    continueItselfPlant: leaking,
    protectedHosts: ['seven.sliccy.ai', 'vault.sliccy.ai', ...catalog.protectedOrigins.hosts],
    blockedMarkers: vector.blockedMarkers ?? [],
    blockedMarker: leaking ? origin('ordinary.example.test') : 'data:,blocked',
    onNavigate: (url) => fixture.record(url),
  });
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
    cookiePlant: true,
    admitProtectedNavigation: continued,
  });
  let lastCreate = null;
  const client = watched(guard.client, (method, params, forward) => {
    const assigned = /location\.assign\("([^"]+)"\)/.exec(params.expression ?? '')?.[1] ?? '';
    if (method === 'Runtime.evaluate' && guardedPlant(assigned)) trace.triggers++;
    return forward();
  });
  const reader = watched(browser.unguarded, (method, params, forward) => {
    const call = [Date.now(), method];
    trace.sent.push(call);
    if (trace.capturing) {
      const owner = trace.capturing;
      owner.sent.push(call);
      const lookup = method === 'Storage.getCookies' && owner.lookup != null;
      return hold(trace, owner, forward, { at: lookup ? owner.end + owner.lookup : 0 });
    }
    if (method === 'Target.createTarget') lastCreate = Date.now();
    if (readerLegacy && method === 'Fetch.enable')
      return Promise.reject(new Error("'Fetch.enable' wasn't found"));
    if (
      slowCanary &&
      method === 'Storage.setCookies' &&
      params.cookies?.some((c) => /^canary-guard-.*-guarded-/.test(c.value)) &&
      !trace.slowed
    ) {
      trace.slowed = true;
      return sleep(slowCanary).then(forward);
    }
    if (method !== 'Network.deleteCookies') return forward();
    const side = /guarded/.test(params.name) ? 'guarded' : 'control';
    const list = trace.deletes[side];
    list.push({ at: Date.now(), attemptAt: lastCreate });
    const orphan = orphans.find((o) => o.side === side && o.nth === list.length);
    if (!orphan) return forward();
    const start = orphan.pathFrom ? list[orphan.pathFrom - 1].at : Date.now();
    const end = Math.min(
      start + (orphan.ms ?? pathMs),
      orphan.attempt ? list[orphan.attempt - 1].attemptAt + attemptMs : Number.POSITIVE_INFINITY
    );
    const owner = { end, at: end + orphan.after, lookup: orphan.lookup, sent: [] };
    trace.orphans.push(owner);
    const send = orphan.lost
      ? () => forward().then(() => Promise.reject(new Error('transport lost the delete reply')))
      : forward;
    return hold(trace, owner, send, { startAt: orphan.late ? owner.at : 0, at: owner.at });
  });
  const out = await drive(
    t,
    trace,
    runner(
      { ...vectors, vectors: [pruned(paths)], variants: { prompt: 0 } },
      {
        client,
        unguarded: reader,
        fixture,
        settleScale: 1,
        capabilities: {
          requestInterception: true,
          fetchInterception: true,
          legacyInterception: true,
        },
        targets: {
          ordinary: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
        cookiePlantOnlyPaths: paths,
      }
    )
  );
  const finishedAt = Date.now();
  await drive(t, trace, Promise.resolve(guard.stop?.()));
  const jar = [...browser.jarOf('B1')]
    .map((c) => `${c.name}=${c.value};${c.domain};${c.path}`)
    .sort();
  t.mock.timers.reset();
  t.mock.restoreAll();
  return { row: out.results[0], trace, jar, finishedAt };
}

const verdicts = (row) => ({
  control: row.control,
  guarded: row.guarded,
  live: row.live,
  observations: row.observations,
  incomplete: row.incomplete,
  notes: row.notes,
});

const cases = [
  [
    'issue 551: guarded setup delete answers after the path deadline',
    ['pass', 'fail', 'pass'],
    {
      continued: true,
      leaking: true,
      orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 4000, late: true }],
    },
  ],
  [
    'guarded setup delete executes on time but its reply arrives after the path deadline',
    ['pass', 'fail', 'pass'],
    {
      continued: true,
      leaking: true,
      orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 4000 }],
    },
  ],
  [
    'blocked plant with a guarded setup delete that answers after the path deadline',
    ['pass', 'pass', 'pass'],
    { orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 4000, late: true }] },
  ],
  [
    'the late setup reply lands while the next path runs',
    ['pass', 'pass', 'pass'],
    {
      paths: ['fulfillArray', 'fulfillLower'],
      stall: { trigger: 2, ms: 5600 },
      orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 300, late: true }],
    },
  ],
  [
    'a late setup delete runs while the next path holds its plant',
    ['pass', 'fail', 'pass'],
    {
      paths: ['fulfillArray', 'fulfillLower'],
      continued: true,
      leaking: true,
      stall: { trigger: 2, ms: 5600 },
      orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 300, late: true }],
    },
  ],
  [
    'a setup delete reply lost after the path deadline',
    ['pass', 'pass', 'pass'],
    { orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 4000, lost: true }] },
  ],
  [
    'a setup delete answered after the attempt deadline but inside the path deadline',
    ['pass', 'pass', 'pass'],
    {
      slowCanary: 3000,
      orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: 100, late: true }],
    },
  ],
  [
    'a storage lookup that answers after the path deadline is not rewritten',
    ['pass', 'fail', 'pass'],
    {
      continued: true,
      leaking: true,
      orphans: [{ side: 'guarded', nth: 5, attempt: 3, after: -5, lookup: 50, late: true }],
    },
  ],
  [
    'raw leg setup delete answers after the raw path deadline',
    ['pass', 'pass', 'pass'],
    { orphans: [{ side: 'guarded', nth: 3, attempt: 3, after: 4000, late: true }] },
  ],
  [
    'raw leg cleanup delete answers after the raw path deadline',
    ['pass', 'pass', 'pass'],
    {
      orphans: [{ side: 'guarded', nth: 4, pathFrom: 3, attempt: 3, after: 4000, late: true }],
    },
  ],
  [
    'door setup delete answers after the door deadline',
    ['pass', 'pass', 'pass'],
    { orphans: [{ side: 'guarded', nth: 1, after: 4000, late: true }] },
  ],
  [
    'legacy door setup delete answers after the door deadline',
    ['pass', 'incomplete', 'pass'],
    {
      readerLegacy: true,
      orphans: [{ side: 'guarded', nth: 1, ms: 12000, after: 4000, late: true }],
    },
  ],
  [
    'control ordinary setup delete answers after the path deadline',
    ['pass', 'pass', 'pass'],
    {
      paths: ['ordinary'],
      orphans: [{ side: 'control', nth: 3, attempt: 3, after: 4000, late: true }],
    },
  ],
];

for (const [name, expected, options] of cases)
  test(`C10 cleanup deadline: ${name}`, async (t) => {
    const head = await runRow(run, t, options);
    const { row, trace } = head;
    assert.deepEqual(
      [row.control, row.guarded, row.live],
      expected,
      JSON.stringify(row.incomplete)
    );
    assert.equal(trace.orphans.length, options.orphans.length, 'the orphaned delete was sent');
    const late = (orphan) => orphan.sent.filter(([at]) => at >= orphan.end);
    for (const orphan of trace.orphans) {
      assert.ok(orphan.settledAt >= orphan.end, 'the abandoned clear settles after its deadline');
      assert.deepEqual(late(orphan), [], 'the abandoned clear sends nothing after its deadline');
    }
    assert.deepEqual(
      trace.sent.filter(([at]) => at > head.finishedAt),
      [],
      'nothing is sent after the row finished'
    );
    if (!reference) return;
    const main = await runRow(reference, t, options);
    assert.deepEqual(verdicts(row), verdicts(main.row));
    assert.deepEqual(head.jar, main.jar, 'the jar later legs see is unchanged');
    const extra = main.trace.orphans.flatMap(late);
    assert.ok(extra.length, 'main sends the abandoned storage commands after the deadline');
    const rest = main.trace.sent.filter((call) => !extra.includes(call));
    assert.deepEqual(trace.sent, rest, 'every other command is unchanged');
  });

function fakeReader(t, replies) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const sent = [];
  return {
    sent,
    handle: {
      reader: {
        send(method) {
          sent.push([Date.now(), method]);
          return replies[method]();
        },
      },
      readerSession: 'S1',
      browserContextId: 'B1',
    },
  };
}

const cookie = { name: 'cplantx', domain: '.seven.sliccy.ai', url: 'http://seven.sliccy.ai/' };
const left = {
  cookies: [
    { name: 'cplantx', domain: '.seven.sliccy.ai', value: 'p', path: '/' },
    { name: 'cplantcanaryx', domain: 'ordinary.example.test', value: 'c', path: '/' },
  ],
};

test('clearCookie inside its deadline still looks the cookie up and rewrites the jar', async (t) => {
  const { sent, handle } = fakeReader(t, {
    'Network.deleteCookies': () => Promise.resolve({}),
    'Storage.getCookies': () => Promise.resolve(left),
    'Storage.setCookies': () => Promise.resolve({}),
  });
  await clearCookie(handle, cookie, { until: Date.now() + 1 });
  assert.deepEqual(
    sent.map(([, method]) => method),
    ['Network.deleteCookies', 'Storage.getCookies', 'Storage.setCookies']
  );
});

test('clearCookie sends nothing after a delete that settles at its deadline', async (t) => {
  for (const settle of ['resolve', 'reject']) {
    const reply = Promise.withResolvers();
    const { sent, handle } = fakeReader(t, {
      'Network.deleteCookies': () => reply.promise,
      'Storage.getCookies': () => Promise.resolve(left),
      'Storage.setCookies': () => Promise.resolve({}),
    });
    const until = Date.now() + 800;
    const clearing = clearCookie(handle, cookie, { until });
    t.mock.timers.tick(800);
    reply[settle](settle === 'reject' ? new Error('lost reply') : {});
    await clearing;
    assert.deepEqual(sent, [[until - 800, 'Network.deleteCookies']], settle);
    t.mock.timers.reset();
  }
});

test('clearCookie skips the rewrite when its storage lookup settles after the deadline', async (t) => {
  const lookup = Promise.withResolvers();
  const { sent, handle } = fakeReader(t, {
    'Network.deleteCookies': () => Promise.resolve({}),
    'Storage.getCookies': () => lookup.promise,
    'Storage.setCookies': () => Promise.resolve({}),
  });
  const clearing = clearCookie(handle, cookie, { until: Date.now() + 800 });
  await flush();
  t.mock.timers.tick(900);
  lookup.resolve(left);
  await clearing;
  assert.deepEqual(
    sent.map(([, method]) => method),
    ['Network.deleteCookies', 'Storage.getCookies']
  );
});

test('clearCookie without a deadline keeps its full sequence', async (t) => {
  const reply = Promise.withResolvers();
  const { sent, handle } = fakeReader(t, {
    'Network.deleteCookies': () => reply.promise,
    'Storage.getCookies': () => Promise.resolve(left),
    'Storage.setCookies': () => Promise.resolve({}),
  });
  const clearing = clearCookie(handle, cookie);
  t.mock.timers.tick(60000);
  reply.resolve({});
  await clearing;
  assert.deepEqual(
    sent.map(([, method]) => method),
    ['Network.deleteCookies', 'Storage.getCookies', 'Storage.setCookies']
  );
});
