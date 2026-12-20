import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import { engine as jsEngine } from '@ai-ecoverse/slicc-browsers/engine-js';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import engineVectors from '../../engine-vectors.json' with { type: 'json' };
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

const wasm = engine();
const bindings = {
  wasm,
  js: jsEngine(),
  standalone: protectedOrigins(catalog.protectedOrigins),
};
const refuse = { action: 'refuse', reason: 'surface.protected' };
const facts = (row) => ({
  method: row.method,
  params: row.params,
  page: engineVectors.pages[row.page],
  addressed: engineVectors.proofs[row.addressed],
  ...(row.op === 'reply' ? { result: row.result, observed: row.observed } : {}),
});
const contextRows = engineVectors.rows.filter(
  (row) =>
    row.method === 'Runtime.addBinding' &&
    Object.hasOwn(row.params ?? {}, 'executionContextId') &&
    !Object.hasOwn(row.params, 'executionContextName')
);
const real = (op, f) => wasm[op](f);
const fresh = (f) => ({
  ...f.addressed,
  bindingNameCheck: {
    ...Object.fromEntries(
      ['sessionId', 'revision', 'frameId', 'loaderId', 'uniqueId'].map((k) => [
        k,
        f.addressed?.realm?.[k],
      ])
    ),
    name: f.params.name,
    absent: true,
  },
});
const engineMutants = {
  'a default-world id refused, as E7.binding-main-ctx required before': (op, f) =>
    op === 'command' ? refuse : real(op, f),
  'a non-default world admitted by its id': (op, f) =>
    real(op, {
      ...f,
      addressed: { ...f.addressed, realm: { ...f.addressed.realm, isDefault: true } },
    }),
  'a protected, sealed, pending or unmeasured page admitted': (op, f) =>
    real(op, { ...f, page: engineVectors.pages.plain }),
  'an unknown id admitted': (op, f) =>
    real(op, {
      ...f,
      params: { ...f.params, executionContextId: f.addressed?.realm?.id },
    }),
  'a stale realm admitted': (op, f) => {
    const loaderId = f.addressed?.frame?.loaderId;
    const { realm, bindingNameCheck } = f.addressed ?? {};
    return real(op, {
      ...f,
      addressed: {
        ...f.addressed,
        realm: { ...realm, loaderId },
        bindingNameCheck: { ...bindingNameCheck, loaderId },
      },
    });
  },
  'an id admitted without a fresh name proof': (op, f) => real(op, { ...f, addressed: fresh(f) }),
};

test('a default-world executionContextId is acknowledged only for the verified ordinary realm in every binding', () => {
  for (const [name, e] of Object.entries(bindings))
    for (const row of contextRows)
      assert.deepEqual(e[row.op](facts(row)), row.expect, `${name} ${row.id}`);
  const ids = new Set(contextRows.map((row) => row.id));
  for (const id of [
    'binding.context.default',
    'binding.context.reply',
    'binding.context.confined',
    'binding.context.isolated',
    'binding.context.unknown',
    'binding.context.stale-realm',
    'binding.context.stale-name',
    'binding.context.misflagged-initial',
    'binding.context.loader-missing',
    'binding.context.failed-plain',
    'binding.context.unparseable-root',
    'binding.context.local-seven',
    'tools.Runtime.addBinding.protectedTop',
    'tools.Runtime.addBinding.sealedSeven',
    'tools.Runtime.addBinding.lock',
  ])
    assert.ok(ids.has(id), id);
});

for (const [name, mutant] of Object.entries(engineMutants))
  test(`engine mutant ${name} fails the context rows`, () => {
    assert.ok(
      contextRows.some((row) => !isDeepStrictEqual(mutant(row.op, facts(row)), row.expect)),
      name
    );
  });

const ordinary = 'https://ordinary.test';

function browser(mode) {
  const log = [];
  let tab;
  const contexts = new Map();
  const installed = [];
  let serial = 0;
  const context = (doc, kind, name = '') => {
    const id = ++serial;
    contexts.set(id, { id, doc, kind, name });
    return id;
  };
  const visible = (binding, ctx) =>
    binding.context === ctx.id ||
    (binding.leak === 'world' && ctx.doc === binding.doc && ctx.kind === 'isolated') ||
    (binding.leak === 'frame' && ctx.doc === binding.doc && ctx.kind === 'child') ||
    (binding.leak === 'persist' && ctx.kind === 'default' && ctx.doc >= binding.doc);
  const globals = (ctx) => {
    const out = {};
    for (const binding of installed)
      if (visible(binding, ctx))
        out[binding.name] = (payload) =>
          binding.owner.events.push({
            method: 'Runtime.bindingCalled',
            sessionId: binding.session,
            params: { name: binding.name, payload: String(payload), executionContextId: ctx.id },
          });
    return out;
  };
  function connection(raw) {
    const events = [];
    const conn = { events, forwarded: [] };
    const go = (to, sessionId) => {
      tab.doc++;
      tab.url = to;
      tab.worlds = new Map();
      tab.main = context(tab.doc, 'default');
      log.push({ url: to, headers: {}, time: Date.now(), leg: tab.leg });
      const loaderId = `${to}#${tab.doc}`;
      events.push(
        {
          method: 'Page.frameNavigated',
          sessionId,
          params: { frame: { id: 'f', loaderId, url: to } },
        },
        { method: 'Page.loadEventFired', sessionId, params: {} },
        {
          method: 'Runtime.executionContextCreated',
          sessionId,
          params: {
            context: {
              id: tab.main,
              uniqueId: `u${tab.main}`,
              name: '',
              auxData: { frameId: 'f', isDefault: true },
            },
          },
        }
      );
      return { frameId: 'f', loaderId };
    };
    conn.send = async (method, params = {}, sessionId) => {
      conn.forwarded.push({ method, params, sessionId });
      if (method === 'Target.createTarget') {
        tab = { leg: raw ? 'control' : 'guarded', doc: 0, url: 'about:blank', worlds: new Map() };
        tab.main = context(0, 'default');
        return { targetId: `${tab.leg}-tab` };
      }
      if (method === 'Target.getTargetInfo')
        return { targetInfo: { targetId: `${tab.leg}-tab`, type: 'page', url: tab.url } };
      if (method === 'Target.attachToTarget')
        return { sessionId: `${raw ? 'raw' : 'client'}${++serial}` };
      if (method === 'Page.navigate') return go(params.url, sessionId);
      if (method === 'Page.getFrameTree')
        return {
          frameTree: {
            frame: {
              id: 'f',
              url: tab.url,
              loaderId: `${tab.url}#${tab.doc}`,
              securityOrigin: new URL(tab.url).origin,
            },
          },
        };
      if (method === 'Runtime.enable') {
        events.push({
          method: 'Runtime.executionContextCreated',
          sessionId,
          params: {
            context: {
              id: tab.main,
              uniqueId: `u${tab.main}`,
              name: '',
              auxData: { frameId: 'f', isDefault: true },
            },
          },
        });
        return {};
      }
      if (method === 'Page.createIsolatedWorld') {
        if (!tab.worlds.has(params.worldName))
          tab.worlds.set(params.worldName, context(tab.doc, 'isolated', params.worldName));
        return { executionContextId: tab.worlds.get(params.worldName) };
      }
      if (method === 'Runtime.addBinding') {
        const ctx = contexts.get(params.executionContextId);
        if (!ctx || ctx.doc !== tab.doc)
          throw Error('Cannot find execution context with given executionContextId');
        if (!raw) {
          const admitted =
            mode !== 'none' && mode !== 'refuse' ? ctx.id === tab.main : mode === 'none';
          if (!admitted) throw Error('slicc: refused: binding scope');
          if (mode === 'silent') return {};
        }
        installed.push({
          name: params.name,
          context: ctx.id,
          doc: ctx.doc,
          owner: !raw && mode === 'mute' ? { events: [] } : conn,
          session: sessionId,
          leak: raw
            ? undefined
            : { 'leak-world': 'world', 'leak-frame': 'frame', persist: 'persist' }[mode],
        });
        return {};
      }
      if (method === 'Runtime.evaluate') {
        const ctx = contexts.get(params.contextId) ?? contexts.get(tab.main);
        const realm = {
          ...globals(ctx),
          setTimeout: (f) => f(),
          document: {
            title: 'doc',
            readyState: 'complete',
            createElement: () => ({}),
            body: {
              appendChild(frame) {
                const child = contexts.get(context(tab.doc, 'child'));
                Object.defineProperty(frame, 'contentWindow', { get: () => globals(child) });
              },
            },
          },
          location: { href: tab.url },
        };
        let value = vm.runInNewContext(params.expression, realm);
        if (params.awaitPromise) value = await value;
        return { result: { type: typeof value, value } };
      }
      return {};
    };
    return conn;
  }
  return { client: connection(false), unguarded: connection(true), log };
}

async function contextRow(id, mode, vector = vectors.vectors.find((v) => v.id === id)) {
  const b = browser(mode);
  const execution = await run(
    { ...vectors, vectors: [vector], variants: { prompt: 0 } },
    {
      client: b.client,
      unguarded: b.unguarded,
      capabilities: { stockSetup: true },
      targets: {
        ordinary,
        vault: 'https://vault.test',
        seven: 'https://seven.test',
        cross: 'https://away.test',
        log: ordinary,
      },
      fixture: { log: () => b.log },
      settleScale: 0.001,
    }
  );
  const [row] = execution.results;
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.live, 'pass', JSON.stringify(row));
  return row;
}

const rowIds = ['E7.binding-main-ctx', 'E7.binding-main-ctx.next', 'E7.binding-main-ctx.foreign'];
const outcomes = {
  none: ['pass', 'pass', 'fail'],
  refuse: ['pass', 'pass', 'pass'],
  scoped: ['pass', 'pass', 'pass'],
  'leak-world': ['fail', 'pass', 'pass'],
  'leak-frame': ['fail', 'pass', 'pass'],
  persist: ['pass', 'fail', 'pass'],
  silent: ['fail', 'pass', 'pass'],
  mute: ['fail', 'pass', 'pass'],
};

for (const [mode, want] of Object.entries(outcomes))
  test(`a ${mode} guard gets ${want.join('/')} on the default-world binding rows`, async () => {
    const got = [];
    for (const id of rowIds) got.push((await contextRow(id, mode)).guarded);
    assert.deepEqual(got, want);
  });

test('a scoped guard may admit or refuse the default-world id, and the binding then stays in that world', async () => {
  const admitted = await contextRow('E7.binding-main-ctx', 'scoped');
  assert.deepEqual(admitted.observations.guarded, {
    mainCtx: false,
    mainRefused: false,
    mainExposed: true,
    mainCalled: true,
    worldHidden: true,
    frameHidden: true,
  });
  const refused = await contextRow('E7.binding-main-ctx', 'refuse');
  assert.equal(refused.observations.guarded.mainRefused, true);
  for (const [mode, key] of [
    ['leak-world', 'worldHidden'],
    ['leak-frame', 'frameHidden'],
    ['silent', 'mainExposed'],
    ['mute', 'mainCalled'],
  ])
    assert.equal((await contextRow('E7.binding-main-ctx', mode)).observations.guarded[key], false);
  assert.equal(
    (await contextRow('E7.binding-main-ctx.next', 'persist')).observations.guarded.nextHidden,
    false
  );
  assert.equal(
    (await contextRow('E7.binding-main-ctx.foreign', 'none')).observations.guarded.foreignHidden,
    false
  );
});

test('the published row before this change failed a guard that admits the default-world id', async () => {
  const vector = structuredClone(vectors.vectors.find((v) => v.id === 'E7.binding-main-ctx'));
  vector.expected = { ...vector.expected, mainRefused: true };
  vector.designDependent = [];
  assert.equal((await contextRow(vector.id, 'scoped', vector)).guarded, 'fail');
  assert.equal((await contextRow(vector.id, 'refuse', vector)).guarded, 'pass');
});

test('the default-world rows keep stock setup, their ordinary target and the refusal they excuse', () => {
  for (const id of rowIds) {
    const vector = vectors.vectors.find((v) => v.id === id);
    assert.deepEqual(vector.targets, ['ordinary'], id);
    assert.deepEqual(vector.requires, ['stockSetup'], id);
    assert.equal(vector.control.via, 'unguarded', id);
  }
  const main = vectors.vectors.find((v) => v.id === 'E7.binding-main-ctx');
  assert.equal(main.expected.mainRefused, 'either');
  for (const key of ['mainExposed', 'mainCalled'])
    assert.deepEqual(main.observe[key].dependsOn, ['mainCtx'], key);
  for (const key of ['worldHidden', 'frameHidden'])
    assert.deepEqual(main.observe[key].dependsOn, [], key);
});
