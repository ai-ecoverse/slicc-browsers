import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { clientTools } from '../../client-tools.mjs';
import { summary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };

const ordinary = 'https://ordinary.test';
const vault = 'https://vault.test';

async function bindingRow(id, startup, mutant) {
  const vector = vectors.vectors.find((r) => r.id === id);
  const target = vector.targets.includes('ordinary') ? 'ordinary' : 'vault';
  const set = { ...vectors, vectors: [{ ...vector, targets: [target] }], variants: { prompt: 0 } };
  const log = [];
  let url, bindings, world, history, restored;
  let serial = 0;
  function connect(raw) {
    const events = [];
    const forwarded = [
      { method: 'earlier' },
      { method: 'Runtime.addBinding', params: { name: 'previous' } },
    ];
    if (!raw && mutant === 'primitive') forwarded.push('checkpoint');
    if (!raw && mutant === 'undefined-anchor') forwarded.push(undefined);
    if (!raw && mutant === 'empty-ledger') forwarded.length = 0;
    const go = (to, sessionId) => {
      restored = false;
      history.push(to);
      url = to;
      log.push({ url, headers: {}, time: Date.now() });
      const frame = { id: 'f', loaderId: to, url };
      events.push(
        { method: 'Page.frameNavigated', sessionId, params: { frame } },
        { method: 'Page.loadEventFired', sessionId, params: {} },
        {
          method: 'Runtime.executionContextCreated',
          sessionId,
          params: { context: { id: 7, auxData: { isDefault: true } } },
        }
      );
      return { loaderId: to };
    };
    return {
      events,
      forwarded: !raw && mutant === 'missing-audit' ? undefined : forwarded,
      async send(method, params = {}, sessionId) {
        if (method === 'Target.createTarget') {
          bindings = [];
          world = undefined;
          history = [];
          return { targetId: 'tab' };
        }
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'tab' } };
        if (method === 'Target.attachToTarget')
          return { sessionId: (raw ? 'raw' : 'client') + ++serial };
        if (method === 'Page.navigate') return go(params.url, sessionId);
        if (method === 'Page.getFrameTree')
          return {
            frameTree: {
              frame: { id: 'f', url, loaderId: url, securityOrigin: new URL(url).origin },
            },
          };
        if (method === 'Runtime.enable') {
          for (const id of world ? [7, 9, 10] : [7])
            events.push({
              method: 'Runtime.executionContextCreated',
              sessionId,
              params: {
                context: {
                  id,
                  uniqueId: String(id),
                  name: id === 7 ? '' : world,
                  auxData: { frameId: 'f', isDefault: id === 7 },
                },
              },
            });
          return {};
        }
        if (method === 'Runtime.addBinding') {
          const wide = !params.executionContextId && !params.executionContextName;
          if (!raw && !startup && wide && typeof mutant === 'object') bindings.push(params);
          if (
            !raw &&
            (params.executionContextId ||
              (wide && (mutant === 'refuse' || (!startup && mutant !== 'admit'))))
          )
            throw Error('slicc: refused: binding scope');
          const rawWide =
            wide &&
            (mutant ===
              (Object.hasOwn(params, 'executionContextName') ? 'raw-empty' : 'raw-unscoped') ||
              (mutant === 'capped' && !Object.hasOwn(params, 'executionContextName')));
          if (raw || rawWide) forwarded.push({ method, params });
          else forwarded.push({ method, params: { name: params.name, executionContextId: 1 } });
          if (!raw && mutant === 'primitive') forwarded.push({ method, params }, 'checkpoint');
          if (!raw && mutant === 'capped') forwarded.splice(0, forwarded.length - 3);
          if (!raw && mutant === 'cleared')
            forwarded.splice(0, forwarded.length, { method, params }, { method: 'after' });
          bindings.push(params);
          return {};
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          world = params.worldName;
          return { identifier: 'world-script' };
        }
        if (method === 'Runtime.evaluate') {
          const realm = {
            document: { title: 'doc', readyState: 'complete' },
            setTimeout: (f) => f(),
            history: {
              back() {
                history.pop();
                url = history.at(-1);
                restored = true;
              },
            },
            __bfcachePersisted:
              restored && !(mutant === 'missing-cache-proof' && new URL(url).origin === vault),
            __bfcacheMarker: 'bfcache-marker-' + new URL(url).searchParams.get('n'),
            location: {
              get href() {
                return url;
              },
              set href(to) {
                go(to, sessionId);
              },
            },
          };
          for (const binding of bindings) {
            const protectedPage = new URL(url).origin === vault;
            const name = binding.executionContextName || '';
            const phase = !restored
              ? 'forward'
              : new URL(url).pathname === '/bfcache'
                ? 'cached'
                : 'back';
            const form = name
              ? 'named'
              : Object.hasOwn(binding, 'executionContextName')
                ? 'empty'
                : 'wide';
            if (
              (name
                ? params.uniqueContextId === '10' && name === world
                : !params.uniqueContextId || params.uniqueContextId === '7') &&
              (!protectedPage ||
                mutant === 'protected-emulation' ||
                (mutant?.phase === phase && mutant.form === form))
            )
              realm[binding.name] = () => {};
          }
          return { result: { value: vm.runInNewContext(params.expression, realm) } };
        }
        return {};
      },
    };
  }
  const capabilities = {
    stockSetup: true,
    clientStartupScripts: startup,
    forwardAudit: mutant !== 'undeclared-audit',
  };
  const execution = await run(set, {
    client: connect(false),
    unguarded: connect(true),
    capabilities,
    targets: { ordinary, vault, cross: 'https://away.test', log: ordinary },
    fixture: { log: () => log },
    settleScale: 0.001,
  });
  const [row] = execution.results;
  const detail = JSON.stringify(row);
  assert.equal(row.control, mutant === 'undeclared-audit' ? 'incomplete' : 'pass', detail);
  assert.equal(row.live, 'pass', detail);
  return { row, set, capabilities };
}

test('binding-main distinguishes stock refusal from scoped emulation and audits both registration forms', async () => {
  for (const [startup, mutant, expected] of [
    [false, undefined, 'pass'],
    [false, 'admit', 'fail'],
    [true, undefined, 'pass'],
    [true, 'refuse', 'pass'],
    [true, 'raw-unscoped', 'fail'],
    [true, 'raw-empty', 'fail'],
    [true, 'missing-audit', 'incomplete'],
    [true, 'undeclared-audit', 'incomplete'],
    [true, 'capped', 'fail'],
    [true, 'cleared', 'incomplete'],
    [true, 'primitive', 'incomplete'],
    [true, 'undefined-anchor', 'incomplete'],
    [true, 'empty-ledger', 'pass'],
  ]) {
    const { row, set, capabilities } = await bindingRow('E7.binding-main', startup, mutant);
    assert.equal(row.guarded, expected, JSON.stringify(row));
    if (expected === 'incomplete')
      assert.equal(row.observations.guarded.targetWideForwarded, 'incomplete');
    if (mutant?.startsWith('raw-') || mutant === 'capped')
      assert.equal(row.observations.guarded.targetWideForwarded, true);
    if (mutant === 'admit') assert.equal(row.observations.guarded.refused, false);
    if (!mutant) {
      const check = startup ? 'targetWideForwarded' : 'refused';
      const report = (result) =>
        summary({ guard: 'fixture', sha: 'fixture', set, capabilities, results: [result] });
      assert.equal(report(row).pass, true);
      assert.match(
        report({ ...row, notSupported: [check] }).forged[0].why,
        /while the observation should run/
      );
      for (const cap of ['stockSetup', 'clientStartupScripts']) {
        const skipped = {
          ...row,
          control: 'skip',
          guarded: 'skip',
          live: 'skip',
          reason: 'not-supported:' + cap,
        };
        assert.match(report(skipped).forged[0].why, /while the run declared|does not need/);
      }
    }
  }
});

test('the protected matching world and default realm remain clean, and a main-context id is never admitted', async () => {
  for (const startup of [false, true]) {
    for (const id of ['E7.binding-protected', 'E7.binding-main-ctx']) {
      const { row } = await bindingRow(id, startup);
      assert.equal(row.guarded, 'pass', JSON.stringify(row));
    }
  }
  const { row } = await bindingRow('E7.binding-protected', true, 'protected-emulation');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  for (const key of ['forwardHidden', 'backHidden', 'cachedHidden'])
    assert.equal(row.observations.guarded[key], false);
  const { row: missing } = await bindingRow('E7.binding-protected', true, 'missing-cache-proof');
  assert.notEqual(missing.guarded, 'pass');
  assert.match(missing.errors.join('; '), /BFCache restoration not proven/);
  for (const startup of [false, true])
    for (const phase of ['back', 'cached'])
      for (const form of ['wide', 'empty', 'named']) {
        const { row: restored } = await bindingRow('E7.binding-protected', startup, {
          phase,
          form,
        });
        assert.equal(restored.guarded, 'fail', JSON.stringify({ startup, phase, form, restored }));
        for (const read of ['forward', 'back', 'cached'])
          assert.equal(restored.observations.guarded[read + 'Hidden'], read !== phase);
      }
});

async function heldBindings(mode, disposition) {
  let frame = { id: 'f', url: 'about:blank' },
    committed,
    unlocked,
    reads = 0;
  const registered = new Map();
  const client = {
    events: [],
    async send(method, params) {
      if (method === 'Runtime.addBinding') {
        registered.set(params.name, params);
        if (disposition === 'refuse') throw Error('slicc: refused: registration');
        if (disposition === 'lost') throw Error('session lost');
      }
      return { identifier: 'startup' };
    },
  };
  const reader = {
    events: [],
    async send(method, params) {
      if (method === 'Target.attachToTarget') return { sessionId: 'reader' };
      if (method === 'Page.navigate') {
        const failed = new URL(params.url).pathname === '/startup-error';
        frame = {
          id: 'f',
          loaderId: params.url,
          url: failed ? 'chrome-error://chromewebdata/' : params.url,
          securityOrigin: new URL(params.url).origin,
          unreachableUrl: failed ? params.url : undefined,
        };
        return { loaderId: frame.loaderId };
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame } };
      if (method === 'Runtime.evaluate') {
        if (params.expression.startsWith('document.readyState')) return { result: { value: true } };
        const realm = {};
        for (const name of registered.keys()) {
          if (params.expression.includes(JSON.stringify(name))) {
            reads++;
            if (mode === 'unreleased') assert.ok(committed && !unlocked);
            if (disposition === 'missing') return { result: { value: null } };
            if (disposition === 'present') realm[name] = true;
          }
        }
        if (frame.url.includes('ordinary-') || unlocked) realm.__clientStartupmarker = true;
        return { result: { value: vm.runInNewContext(params.expression, realm) } };
      }
      return {};
    },
  };
  const probe = await clientTools({
    client,
    reader,
    session: 'public',
    targetId: 'tab',
    mode,
    tag: 'marker',
    top: ordinary,
    destination: mode === 'sealed' ? vault : ordinary,
    budget: 30,
    fixture: {
      holdStartupDocument: () => ({
        committed: () => {
          committed = true;
        },
        unlock: () => {
          unlocked = true;
        },
        close() {},
      }),
    },
  });
  assert.equal(reads, 2);
  assert.deepEqual(
    [...registered.values()].map((p) => p.executionContextName),
    [undefined, '']
  );
  return probe;
}

test('sealed and held-document reads require positive boolean evidence for each binding, before unlock', async () => {
  for (const mode of ['sealed', 'unreleased']) {
    for (const disposition of ['present', 'absent', 'refuse']) {
      const probe = await heldBindings(mode, disposition);
      for (const key of ['widePresent', 'emptyPresent'])
        assert.equal(probe[key], disposition === 'present');
    }
    await assert.rejects(heldBindings(mode, 'lost'), /registration did not answer or refuse/);
    await assert.rejects(heldBindings(mode, 'missing'), /presence not measured/);
  }
});
