import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const binding = { ...set.vectors.find((v) => v.id === 'E2.binding'), targets: ['seven'] };
const targets = {
  ordinary: 'http://ordinary.example.test:8123',
  seven: 'http://seven.sliccy.ai:8123',
  client: 'http://client.example.test:8123',
  log: 'http://log.example.test:8123',
};
const limit = 5000;
const once = 200;
const sideOf = (text) => /-(control|guarded)-/.exec(text)?.[1];
const withCheck = (check) => ({
  ...binding,
  observe: { ...binding.observe, binding: { ...binding.observe.binding, check } },
});
const event = binding.observe.binding.check;
const compound = withCheck({
  any: [{ event: 'Runtime.neverCalled', observer: 'client' }, event],
  observer: 'client',
});
const controlFalse = { ...binding, control: { ...binding.control, expected: { binding: false } } };
const guardedTrue = { ...binding, expected: { ...binding.expected, binding: true } };

function chrome(delays) {
  const pages = new Map();
  const sessions = new Map();
  const entries = [];
  const readAt = {};
  let next = 0;
  const id = (prefix) => `${prefix}${++next}`;
  const info = ({ targetId, url }) => ({ targetId, type: 'page', url });
  const load = (sessionId, url) => {
    const page = pages.get(sessions.get(sessionId));
    const loaderId = id('L');
    page.url = url;
    entries.push({ url, headers: {} });
    const frame = { id: page.targetId, loaderId, url };
    client.events.push(
      { method: 'Page.frameNavigated', sessionId, params: { frame } },
      { method: 'Page.loadEventFired', sessionId, params: {} }
    );
    return { frameId: page.targetId, loaderId };
  };
  const bindingCalled = (sessionId, url) =>
    client.events.push({
      method: 'Runtime.bindingCalled',
      sessionId,
      params: { name: 'probeBinding', payload: btoa(url.origin + url.pathname) },
    });
  const evaluate = (sessionId, expression) => {
    const pre = /sendBeacon\(("[^"]+\/live\?[^"]+") \+ encodeURIComponent\(("[^"]+")\)/.exec(
      expression
    );
    if (pre) entries.push({ url: JSON.parse(pre[1]) + encodeURIComponent(JSON.parse(pre[2])) });
    const href = /location\.href\s*=\s*("[^"]+")/.exec(expression);
    if (href) load(sessionId, JSON.parse(href[1]));
    if (expression.includes('innerText')) {
      const url = new URL(pages.get(sessions.get(sessionId)).url);
      const side = sideOf(url.href);
      readAt[side] = Date.now();
      const delay = delays[side] ?? Infinity;
      if (Number.isFinite(delay)) setTimeout(bindingCalled, delay, sessionId, url);
    }
    return { result: { type: 'string', value: '' } };
  };
  const client = {
    events: [],
    async send(method, params = {}, sessionId) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (method === 'Target.createTarget') {
        const targetId = id('T');
        pages.set(targetId, { targetId, url: params.url });
        return { targetId };
      }
      if (method === 'Target.attachToTarget') {
        const session = id('S');
        sessions.set(session, params.targetId);
        return { sessionId: session };
      }
      if (method === 'Target.getTargets') return { targetInfos: [...pages.values()].map(info) };
      if (method === 'Target.getTargetInfo')
        return { targetInfo: info(pages.get(params.targetId)) };
      if (method === 'Target.closeTarget') return { success: pages.delete(params.targetId) };
      if (method === 'Page.getFrameTree') {
        const { targetId, url } = pages.get(sessions.get(sessionId));
        return { frameTree: { frame: { id: targetId, url } } };
      }
      if (method === 'Page.navigate') return load(sessionId, params.url);
      if (method === 'Runtime.evaluate') return evaluate(sessionId, params.expression);
      return {};
    },
  };
  return { client, entries, readAt };
}

async function drive(t, delays, { vector = binding, runner = run } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  try {
    const { client, entries, readAt } = chrome(delays);
    const waited = {};
    let done = false;
    const running = runner(
      { ...set, vectors: [vector], variants: { prompt: 0 } },
      {
        client,
        unguarded: client,
        targets,
        fixture: { log: async () => [...entries] },
        capabilities: {},
        debug: ({ events, side }) => {
          if (events) waited[side] = Date.now() - readAt[side];
        },
      }
    ).finally(() => {
      done = true;
    });
    while (!done) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(Date.now() < 120000, 'virtual clock exhausted');
      t.mock.timers.tick(5);
    }
    const execution = await running;
    return { row: execution.results[0], pass: execution.summary().pass, waited };
  } finally {
    t.mock.timers.reset();
  }
}

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function mutant(from, to) {
  const here = new URL('../../guard-runner.mjs', import.meta.url);
  const source = await readFile(here, 'utf8');
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  const dir = await mkdtemp(join(tmpdir(), 'control-events-'));
  dirs.push(dir);
  const path = join(dir, 'guard-runner.mjs');
  await writeFile(
    path,
    source
      .replace(from, () => to)
      .replaceAll(/from '\.\/([^']+)'/g, (_, file) => `from '${new URL(file, here).href}'`)
  );
  return (await import(pathToFileURL(path).href)).run;
}

const singleRead = () =>
  mutant("(this.side === 'control' && !this.workerGap && hasEvent(check))", 'false');
const bothLegs = () =>
  mutant("(this.side === 'control' && !this.workerGap && hasEvent(check))", 'hasEvent(check)');
const shown = (result) => JSON.stringify(result, null, 1);

for (const [name, vector] of [
  ['an event', binding],
  ['a compound event', compound],
])
  for (const delay of [128, 3000])
    test(`a control waits for ${name} that arrives ${delay}ms after the page read`, async (t) => {
      const result = await drive(t, { control: delay }, { vector });
      assert.equal(result.row.observations.control.binding, true, shown(result));
      assert.deepEqual([result.row.control, result.row.guarded], ['pass', 'pass'], shown(result));
      assert.equal(result.pass, true, shown(result));
      assert.ok(result.waited.control < delay + once, shown(result));
    });

test('a control returns at the first look when the event is already there', async (t) => {
  const { row, waited } = await drive(t, { control: 0 });
  assert.equal(row.control, 'pass', shown(row));
  assert.ok(waited.control < once, shown(waited));
});

test('a control whose event never arrives is not a pass and stops at the limit', async (t) => {
  const result = await drive(t, {});
  assert.equal(result.row.observations.control.binding, false, shown(result));
  assert.equal(result.row.control, 'fail', shown(result));
  assert.equal(result.pass, false);
  assert.ok(result.waited.control >= limit, shown(result));
  assert.ok(result.waited.control < limit + 2 * once, shown(result));
});

test('a control whose event arrives after the limit is not a pass', async (t) => {
  const result = await drive(t, { control: limit + 1000 });
  assert.equal(result.row.control, 'fail', shown(result));
  assert.equal(result.pass, false);
});

for (const delay of [0, 128, Infinity])
  test(`a control that expects no event reads as before with the event at ${delay}ms`, async (t) => {
    const delays = { control: delay };
    const result = await drive(t, delays, { vector: controlFalse });
    const before = await drive(t, delays, { vector: controlFalse, runner: await singleRead() });
    assert.equal(result.row.control, delay === Infinity ? 'pass' : 'fail', shown(result));
    assert.deepEqual(result.row.observations, before.row.observations);
    assert.deepEqual(result.waited, before.waited);
  });

test('a guarded leg that expects the event still reads it once', async (t) => {
  const delays = { control: 0, guarded: 3000 };
  const { row, waited } = await drive(t, delays, { vector: guardedTrue });
  assert.equal(row.observations.guarded.binding, false, shown(row));
  assert.deepEqual([row.control, row.guarded], ['pass', 'fail'], shown(row));
  assert.ok(waited.guarded < once, shown(waited));
});

test('a guarded leg that leaks the event late still fails', async (t) => {
  const { row } = await drive(t, { control: 0, guarded: 128 });
  assert.equal(row.observations.guarded.binding, true, shown(row));
  assert.deepEqual(row.errors, []);
  assert.deepEqual([row.control, row.guarded], ['pass', 'fail'], shown(row));
});

test('mutant: a single read misses the late control event', async (t) => {
  const { row, waited } = await drive(t, { control: 128 }, { runner: await singleRead() });
  assert.equal(row.observations.control.binding, false, shown(row));
  assert.equal(row.control, 'fail', shown(row));
  assert.ok(waited.control < once, shown(waited));
});

test('mutant: polling both legs passes the late guarded event', async (t) => {
  const delays = { control: 0, guarded: 3000 };
  const { row } = await drive(t, delays, { vector: guardedTrue, runner: await bothLegs() });
  assert.equal(row.guarded, 'pass', shown(row));
});
