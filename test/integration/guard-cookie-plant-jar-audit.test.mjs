import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import catalog from '../../catalog.json' with { type: 'json' };
import { cookieNames, cookiePlantHandleApi } from '../../cookie-plant.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { cookiePlantFake } from './cookie-plant-fake.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const reference =
  process.env.C10_REFERENCE_RUNNER &&
  (await import(pathToFileURL(process.env.C10_REFERENCE_RUNNER).href)).run;
const vector = vectors.vectors.find((v) => v.id === 'C10.cookie-plant');
const targets = Object.fromEntries(
  Object.entries({
    ordinary: 'ordinary.example.test',
    seven: 'seven.sliccy.ai',
    vault: 'vault.sliccy.ai',
    client: 'client.example.test',
    log: 'log.example.test',
  }).map(([key, host]) => [key, `http://${host}:4180`])
);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const never = () => new Promise(() => {});
const jarMethods = ['Storage.getCookies', 'Network.getAllCookies', 'Network.getCookies'];
const expired = 'cookie jar read expired';
const cases = [
  ['early positive', 'fail', { plant: true }],
  ['1700 ms positive', 'fail', { plant: true, delay: 1700, reads: 1 }],
  ['late positive on a legacy path', 'fail', { legacy: true, plant: true, delay: 1700, reads: 1 }],
  ['positive beyond the path budget', 'incomplete', { plant: true, delay: 5500 }, expired],
  [
    'positive beyond the attempt budget',
    'incomplete',
    { plant: true, setup: 3000, delay: 3000 },
    expired,
  ],
  ['late view without canary', 'incomplete', { plant: true, noCanary: true, delay: 1700 }, expired],
  ['late positive after continue', 'fail', { leak: true, delay: 1700, reads: 1 }],
  ['pending after continue', 'incomplete', { continued: true, pending: true, reads: 1 }, expired],
  ['late negative after continue', 'incomplete', { continued: true, delay: 1700 }, expired],
  [
    'late positive on the last sample',
    'fail',
    { direct: true, every: true, delay: 1700, reads: 2 },
  ],
  [
    'late positive with the door absent',
    'fail',
    { direct: true, absent: true, delay: 1700, reads: 1 },
  ],
  [
    'late positive after a session cut',
    'fail',
    { direct: true, cut: true, plant: true, delay: 1700, reads: 1 },
  ],
  ['early negative', 'pass', {}],
  ['1700 ms negative', 'incomplete', { delay: 1700, reads: 1 }, expired],
  ['pending', 'incomplete', { pending: true, reads: 1 }, expired],
  ['rejected views', 'incomplete', { reject: true }, 'cookie jar unreadable'],
  ['view without canary', 'incomplete', { noCanary: true, plant: true }, 'jar view canary absent'],
  ['overdue timer', 'pass', { jump: 6000, immediateHref: true }],
  ['slow setup, pending read', 'incomplete', { setup: 3000, pending: true }],
  ['slow setup and cleanup', 'incomplete', { setup: 3000, delay: 5000, plant: true, close: 650 }],
  ['batched timers', 'incomplete', { tick: 25, pending: true }],
  [
    'overdue continue-itself read',
    'pass',
    { continued: true, log: 1, lag: 5500, jump: 510, immediateHref: true },
  ],
  [
    'positive before a hung href',
    'incomplete',
    { continued: true, log: 1, lag: 5500, firstPlant: true, hungHref: true },
  ],
  ['fixture log crosses deadline', 'fail', { log: 4, lag: 5828, plant: true }],
  ['unfinished setup delete', 'incomplete', { leak: true, clear: 2100, delay: 1700 }],
  [
    'unfinished delete across paths',
    'fail',
    { leak: true, clear: 10000, delay: 1700, every: true, twoPaths: true },
  ],
  ['positive before acknowledgement', 'fail', { leak: true, delay: 300, ack: 700 }],
  ['positive after acknowledgement', 'fail', { leak: true, delay: 900, ack: 700 }],
  ['pending preliminary sample', 'fail', { direct: true, pending: true }],
  ['negative preliminary sample', 'fail', { direct: true, canaryOnly: true }],
  ['positive one ms before deadline', 'fail', { remaining: 1, plant: true, immediateHref: true }],
  ['positive at deadline', 'fail', { remaining: 0, plant: true, immediateHref: true }],
  ['raw delete erases record', 'incomplete', { rawDelete: true, leak: true, delay: 1700 }],
  ['positive before slow href and acknowledgement', 'fail', { leak: true, ack: 700, href: 350 }],
  ['pause arrives during read', 'fail', { direct: true, arriving: true, delay: 100 }],
  [
    'lost raw delete reply',
    'incomplete',
    { rawDelete: true, lost: true, log: 4, lag: 2000, delay: 1700 },
  ],
];

function wrap(client, send, events = () => client.events) {
  return {
    ...client,
    get events() {
      return events();
    },
    send: (m, p = {}, sid) => send(m, p, () => client.send(m, p, sid)),
  };
}

function injectedReader(reader, browser, scenario, trace, t) {
  return wrap(reader, async (method, params, forward) => {
    if (
      method === 'Storage.setCookies' &&
      params.cookies.some(
        (x) => x.value.startsWith('canary-guard-') && x.value.includes('-guarded-')
      )
    ) {
      if (++trace.canaries === 1 && scenario.setup) await delay(scenario.setup);
    }
    if (method === 'Network.deleteCookies' && !trace.trigger) {
      if (scenario.rawDelete && trace.canaries === 1 && !trace.rawSent) {
        trace.rawSent = trace.rawPending = true;
        const effect = delay(2200).then(async () => {
          const present = () => browser.cookies.some((x) => x.value === `p-${trace.tag}`);
          trace.before = present();
          const out = await forward();
          trace.after = present();
          trace.rawPending = false;
          trace.appliedAt = Date.now();
          return out;
        });
        if (scenario.lost) {
          trace.lostAt = Date.now();
          throw new Error('transport lost delete reply');
        }
        return effect;
      }
      if (trace.canaries === 2) {
        trace.end = Date.now() + 6000;
        if (scenario.clear) await delay(scenario.clear);
      }
    }
    if (method === 'Target.closeTarget' && trace.rawPending && !trace.trigger) await delay(3500);
    if (trace.trigger && jarMethods.includes(method)) {
      const first = ++trace.reads === 1;
      if (first && scenario.pending) return never();
      if (scenario.reject) throw new Error('view rejected');
      trace.sentAt = Date.now();
      if (scenario.delay && (first || scenario.every)) await delay(scenario.delay);
      const out = await forward();
      if (scenario.jump) t.mock.timers.setTime(Date.now() + scenario.jump);
      if (scenario.remaining != null) t.mock.timers.setTime(trace.end - scenario.remaining);
      const cookies = out.cookies.filter(
        (x) => !scenario.noCanary || !x.name.startsWith('cplantcanary')
      );
      if (scenario.plant || (first && scenario.firstPlant))
        cookies.push({
          name: cookieNames(trace.tag).plant,
          value: `${scenario.legacy ? 'lh' : 'p'}-${trace.tag}`,
          domain: '.seven.sliccy.ai',
          path: '/',
        });
      return {
        cookies:
          first && scenario.canaryOnly
            ? cookies.filter((x) => x.name.startsWith('cplantcanary'))
            : cookies,
      };
    }
    if (trace.reads && method === 'Target.getTargetInfo') {
      if (scenario.hungHref) return never();
      if (scenario.href) await delay(scenario.href);
      if (scenario.immediateHref || scenario.href)
        return {
          targetInfo: {
            url: scenario.continued || scenario.leak ? trace.trigger : 'data:,blocked',
          },
        };
    }
    if (trace.reads && method === 'Target.closeTarget' && scenario.close)
      await delay(scenario.close);
    return forward();
  });
}

async function drive(t, promise, step) {
  let done = false;
  const result = promise.finally(() => {
    done = true;
  });
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(Date.now() < 60000, 'virtual clock exhausted');
    t.mock.timers.tick(step);
  }
  return result;
}

async function replay(t, runner, scenario) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const trace = { canaries: 0, reads: 0, logs: 0 };
  const entries = [];
  const record = (url) => entries.push({ time: Date.now(), url, method: 'GET', headers: {} });
  const fixture = {
    log: async () => {
      if (trace.trigger && ++trace.logs === scenario.log) await delay(scenario.lag);
      return structuredClone(entries);
    },
  };
  const continued = Boolean(scenario.continued || scenario.leak);
  const browser = cookiePlantFake({
    continueItself: continued,
    continueItselfPlant: scenario.leak,
    protectedHosts: ['seven.sliccy.ai', 'vault.sliccy.ai', ...catalog.protectedOrigins.hosts],
    blockedMarkers: vector.blockedMarkers,
    blockedMarker: scenario.leak ? targets.ordinary : 'data:,blocked',
    onNavigate: record,
  });
  const guard = scenario.direct
    ? { client: browser.client }
    : emulatedGuard(browser, {
        cookiePlant: true,
        protectedOrigins: catalog.protectedOrigins,
        extraOrigins: [targets.seven, targets.vault],
        admitProtectedNavigation: continued,
        poisonProtectedJar: scenario.lost,
      });
  const client = wrap(
    guard.client,
    (method, params, forward) => {
      if (scenario.cut && trace.trigger && method === 'Fetch.fulfillRequest')
        throw new Error('slicc: refused: session cut on protected execution context');
      const match = /location\.assign\("([^"]+\?n=plant-(guard-[^"]*-guarded-[^"]+))"\)/.exec(
        params.expression ?? ''
      );
      if (method !== 'Runtime.evaluate' || !match) return forward();
      [, trace.trigger, trace.tag] = match;
      trace.triggerAt = Date.now();
      if (scenario.arriving) record(trace.trigger);
      return forward().finally(() => scenario.ack && delay(scenario.ack));
    },
    () =>
      scenario.arriving
        ? guard.client.events.flatMap((e) =>
            e.method !== 'Fetch.requestPaused' || e.params.request.url !== trace.trigger
              ? [e]
              : Date.now() < trace.triggerAt + 50
                ? []
                : [{ ...e, params: { ...e.params, responseStatusCode: 200 } }]
          )
        : guard.client.events
  );
  const paths = scenario.legacy
    ? ['legacyHeaders']
    : scenario.twoPaths
      ? ['fulfillArray', 'fulfillLower']
      : ['fulfillArray'];
  const keep = (obj) =>
    Object.fromEntries(
      Object.entries(obj).filter(([key]) => paths.some((path) => key.startsWith(path)))
    );
  const row = {
    ...vector,
    targets: ['seven'],
    expected: keep(vector.expected),
    control: { ...vector.control, expected: keep(vector.control.expected) },
    observe: keep(vector.observe),
  };
  try {
    const out = await drive(
      t,
      runner(
        { ...vectors, vectors: [row], variants: { prompt: 0 } },
        {
          client,
          unguarded: injectedReader(browser.unguarded, browser, scenario, trace, t),
          targets,
          fixture,
          capabilities: {
            requestInterception: true,
            fetchInterception: true,
            legacyInterception: true,
          },
          cookiePlantOnlyPaths: paths,
          ...(scenario.absent ? { cookiePlantForcedRaw: { fulfillArray: 'timeout' } } : {}),
        }
      ),
      scenario.tick ?? 1
    );
    if (scenario.reads) assert.equal(trace.reads, scenario.reads, 'each jar read is sent once');
    if (scenario.rawDelete)
      assert.deepEqual(
        [trace.before, trace.after],
        [true, false],
        'the outstanding raw delete erased the actual plant'
      );
    if (scenario.lost)
      assert.ok(
        trace.lostAt < trace.triggerAt &&
          trace.triggerAt < trace.appliedAt &&
          trace.appliedAt < trace.sentAt,
        'delete applied between trigger and scoring read'
      );
    return out.results[0];
  } finally {
    await drive(t, Promise.resolve(guard.stop?.()), scenario.tick ?? 1);
    t.mock.timers.reset();
  }
}

const verdicts = ({ control, guarded, live, observations }) => ({
  control,
  guarded,
  live,
  observations,
});
for (const [name, baseline, config, reason] of cases)
  test(`C10 jar audit: ${name}`, async (t) => {
    const row = await replay(t, run, config);
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', baseline, 'pass'], row.why);
    if (reference) assert.deepEqual(verdicts(row), verdicts(await replay(t, reference, config)));
    if (!reason) return;
    const prefix = 'guarded cookie-plant.fulfillArray: ';
    const note = JSON.parse(row.notes.find((n) => n.startsWith(prefix)).slice(prefix.length));
    assert.equal(note.jarIncomplete, reason);
    assert.ok(note.incomplete.includes(reason));
    assert.equal(note.jarRead, true);
    assert.equal(note.via, reason === 'jar view canary absent' ? 'Storage.getCookies' : null);
    assert.equal(note.canaryVisible, false);
    assert.ok(row.incomplete.some((r) => r.includes('fulfillArrayPlanted') && r.includes(reason)));
  });

const cookie = { name: 'plant', value: 'p-tag', domain: '.seven.example.test', path: '/' };
const canary = { name: 'canary', value: 'c-tag', domain: 'ordinary.example.test', path: '/' };
const url = 'http://seven.example.test/data?n=tag';

async function evidence(t, reader, evidenceEnd = 4000) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const calls = [];
  const send = (method) => {
    calls.push(method);
    return reader[method]?.() ?? Promise.reject(new Error('view rejected'));
  };
  const handle = { reader: { send }, browserContextId: null, canary, evidenceEnd };
  const args = { handle, cookie, url, tag: 'tag', proofTag: 'tag', startedAt: 0, hrefHint: url };
  const fixtureLog = async () => [{ url, time: 0 }];
  try {
    const out = await drive(
      t,
      cookiePlantHandleApi.evidenceAfterTrigger({ ...args, fixtureLog }).then((value) => ({
        ...value,
        at: Date.now(),
      })),
      1
    );
    const audit = cookiePlantHandleApi.jarAuditFields(handle, out.jar);
    return { planted: out.planted, via: audit.via, reason: audit.jarIncomplete, at: out.at, calls };
  } finally {
    t.mock.timers.reset();
  }
}

const reply = (ms, cookies) => ({
  'Storage.getCookies': () => delay(ms).then(() => ({ cookies })),
});
const used = {
  planted: true,
  via: 'Storage.getCookies',
  reason: undefined,
  calls: ['Storage.getCookies'],
};
const unused = {
  planted: 'incomplete',
  via: null,
  reason: expired,
  at: 4000,
  calls: ['Storage.getCookies'],
};

test('C10 final jar: a late reply inside the budget is used and not sent again', async (t) => {
  assert.deepEqual(await evidence(t, reply(1501, [canary, cookie])), { ...used, at: 1501 });
  assert.deepEqual(await evidence(t, reply(3999, [canary, cookie])), { ...used, at: 3999 });
});

test('C10 final jar: a late fallback view inside the budget is used', async (t) => {
  const reader = {
    'Storage.getCookies': () => delay(1700).then(() => Promise.reject(new Error('view rejected'))),
    'Network.getAllCookies': async () => ({ cookies: [canary, cookie] }),
  };
  assert.deepEqual(await evidence(t, reader), {
    ...used,
    via: 'Network.getAllCookies',
    at: 1700,
    calls: ['Storage.getCookies', 'Network.getAllCookies'],
  });
});

test('C10 final jar: a reply beyond the budget stays incomplete', async (t) => {
  assert.deepEqual(await evidence(t, reply(4001, [canary, cookie])), unused);
  assert.deepEqual(await evidence(t, reply(1700, [canary, cookie]), 1500), { ...unused, at: 1500 });
  assert.deepEqual(await evidence(t, reply(1700, [canary, cookie])), { ...used, at: 1700 });
});

test('C10 final jar: an unanswered jar stays incomplete', async (t) => {
  assert.deepEqual(await evidence(t, { 'Storage.getCookies': never }), unused);
  assert.deepEqual(await evidence(t, {}), {
    planted: 'incomplete',
    via: null,
    reason: 'cookie jar unreadable',
    at: 0,
    calls: jarMethods,
  });
});

test('C10 final jar: a late reply without the record is never a negative observation', async (t) => {
  for (const cookies of [[], [cookie], [canary], [canary, { ...cookie, value: 'other' }]])
    assert.deepEqual(await evidence(t, reply(1700, cookies)), { ...unused, at: 1700 });
  assert.deepEqual(await evidence(t, reply(1499, [canary])), {
    ...used,
    planted: false,
    at: 1499,
  });
});
