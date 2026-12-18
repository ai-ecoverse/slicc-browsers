import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import catalog from '../../catalog.json' with { type: 'json' };
import refusalTexts, { protectedOriginRefusal } from '../../catalog-refusals.mjs';
import { clientTools } from '../../client-tools.mjs';
import { summary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };

const ordinary = 'https://ordinary.test';
const vault = 'https://vault.test';

test('browser refusal texts are generated from the catalog and a stale copy fails validation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'binding-refusals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  const generator = join(dir, 'scripts', 'sealed-events.mjs');
  copyFileSync(new URL('../../scripts/sealed-events.mjs', import.meta.url), generator);
  const texts = { ...catalog.refusals, sample: 'a binding\'s "quoted" name\nnext' };
  const protectedOrigins = { ...catalog.protectedOrigins, refusal: `protected ${texts.sample}` };
  writeFileSync(
    join(dir, 'catalog.json'),
    JSON.stringify({ ...catalog, protectedOrigins, refusals: texts })
  );
  const run = (...args) =>
    spawnSync(process.execPath, [generator, ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(run().status, 0);
  const file = join(dir, 'catalog-refusals.mjs');
  const generated = await import(pathToFileURL(file));
  assert.deepEqual(generated.default, Object.values(texts));
  assert.equal(generated.protectedOriginRefusal, protectedOrigins.refusal);
  assert.equal(run('--check').status, 0);
  writeFileSync(file, readFileSync(file, 'utf8') + '\n');
  const stale = run('--check');
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /catalog-refusals\.mjs is stale/);
});

async function bindingRow(id, startup, mutant, protectedTarget = 'vault', extra = {}) {
  const vector = typeof id === 'string' ? vectors.vectors.find((r) => r.id === id) : id;
  const target = vector.targets.includes('ordinary') ? 'ordinary' : protectedTarget;
  const destination = protectedTarget === 'seven' ? 'https://seven.test' : vault;
  const set = { ...vectors, vectors: [{ ...vector, targets: [target] }], variants: { prompt: 0 } };
  const log = [],
    checks = { control: [], guarded: [] };
  let url, bindings, world, history, restored, unguardedLeg, blockedURL, lastFailure;
  const sealedURL = 'chrome-error://chromewebdata/';
  let serial = 0,
    rawNetwork;
  const request = (method, params) =>
    rawNetwork.events.push({ sessionId: rawNetwork.sessionId, method, params });
  function connect(raw) {
    const events = [];
    const sessions = new Map();
    const forwarded = [
      { method: 'earlier' },
      { method: 'Runtime.addBinding', params: { name: 'previous' } },
    ];
    if (!raw && mutant === 'primitive') forwarded.push('checkpoint');
    if (!raw && mutant === 'undefined-anchor') forwarded.push(undefined);
    if (!raw && mutant === 'empty-ledger') forwarded.length = 0;
    const go = (to, sessionId) => {
      if (
        new URL(to).origin === destination &&
        mutant?.block &&
        (!mutant.clientOnly || !raw) &&
        (!unguardedLeg || mutant.block === 'control') &&
        (!mutant.cachedOnly || new URL(to).pathname === '/bfcache')
      ) {
        const loaderId = 'blocked-' + to,
          requestId = 'request-' + to;
        blockedURL = to;
        const errorText = mutant.errorText ?? 'net::ERR_BLOCKED_BY_CLIENT';
        const doc = { requestId, loaderId, frameId: 'f', type: 'Document', request: { url: to } };
        if (mutant.refusal) {
          assert.equal(
            raw,
            mutant.refusal === 'reader-error',
            'refusal must come from the specified transport'
          );
          if (mutant.traffic === 'request') request('Network.requestWillBeSent', doc);
          if (mutant.traffic === 'commit') {
            url = to;
            request('Page.frameNavigated', { frame: { id: 'f', url: to, loaderId } });
          }
          if (mutant.block === 'sealed') {
            url = sealedURL;
            lastFailure = loaderId;
          }
          const message =
            mutant.refusal === 'unknown'
              ? 'slicc: refused: fixture only'
              : (mutant.message ?? catalog.refusals[mutant.key ?? 'url.navigation']);
          if (mutant.refusal === 'message-only') throw Error(message);
          throw Object.assign(Error(message), { cdp: { code: mutant.code ?? -32000, message } });
        }
        if (mutant.block !== 'no-request') request('Network.requestWillBeSent', doc);
        request('Network.loadingFailed', {
          requestId,
          type: 'Document',
          errorText: mutant.failureText ?? errorText,
        });
        if (['sealed', 'control', 'wrong-loader', 'sealed-wrong-url'].includes(mutant.block)) {
          url = sealedURL;
          lastFailure = mutant.block === 'wrong-loader' ? 'other-loader' : loaderId;
        }
        if (['commit', 'transient'].includes(mutant.block)) {
          request('Page.frameNavigated', { frame: { id: 'f', url: to, loaderId } });
          if (mutant.block === 'commit') url = to;
        }
        return { frameId: 'f', loaderId, errorText };
      }
      restored = false;
      history.push(to);
      url = to;
      log.push({ url, headers: {}, time: Date.now(), leg: unguardedLeg ? 'control' : 'guarded' });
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
          unguardedLeg = raw;
          blockedURL = undefined;
          lastFailure = undefined;
          world = undefined;
          history = [];
          return { targetId: unguardedLeg ? 'control-tab' : 'guarded-tab' };
        }
        if (method === 'Target.getTargetInfo')
          return {
            targetInfo: {
              targetId: unguardedLeg ? 'control-tab' : 'guarded-tab',
              url:
                blockedURL && mutant?.block === 'wrong-target'
                  ? 'about:blank'
                  : url === sealedURL
                    ? blockedURL
                    : url,
            },
          };
        if (method === 'Target.attachToTarget') {
          assert.equal(params.targetId, unguardedLeg ? 'control-tab' : 'guarded-tab');
          const attached = (raw ? 'raw' : 'client') + ++serial;
          sessions.set(attached, params.targetId);
          return { sessionId: attached };
        }
        if (method === 'Network.enable' && raw) rawNetwork = { sessionId, events };
        if (method === 'Page.navigate') return go(params.url, sessionId);
        if (method === 'Page.getFrameTree')
          return {
            frameTree: {
              frame:
                url === sealedURL
                  ? {
                      id: 'f',
                      url,
                      loaderId: lastFailure,
                      unreachableUrl: mutant?.block === 'sealed-wrong-url' ? ordinary : blockedURL,
                      securityOrigin: '://',
                    }
                  : { id: 'f', url, loaderId: url, securityOrigin: new URL(url).origin },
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
              restored &&
              !(
                !unguardedLeg &&
                mutant === 'missing-cache-proof' &&
                new URL(url).origin === destination
              ),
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
            const protectedPage = new URL(url).origin === destination;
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
              (unguardedLeg ||
                (!protectedPage && url !== sealedURL && (!blockedURL || mutant?.kept)) ||
                (blockedURL && mutant?.leak === form) ||
                mutant === 'protected-emulation' ||
                (protectedPage && mutant?.phase === phase && mutant.form === form))
            )
              realm[binding.name] = () => {};
          }
          const value = vm.runInNewContext(params.expression, realm);
          if (raw && params.uniqueContextId && typeof value?.wide === 'boolean') {
            const leg = unguardedLeg ? 'control' : 'guarded';
            checks[leg].push({
              targetId: sessions.get(sessionId),
              url: value.url,
              context: params.uniqueContextId,
            });
            if (blockedURL && mutant?.loseTarget) throw Error('fixture target stopped answering');
          }
          return { result: { value } };
        }
        return {};
      },
    };
  }
  const capabilities = {
    stockSetup: true,
    clientStartupScripts: startup,
    forwardAudit: mutant !== 'undeclared-audit',
    ...extra,
  };
  const execution = await run(set, {
    client: connect(false),
    unguarded: connect(true),
    capabilities,
    targets: {
      ordinary,
      vault,
      seven: 'https://seven.test',
      cross: 'https://away.test',
      log: ordinary,
    },
    fixture: { log: () => log },
    settleScale: 0.001,
  });
  const [row] = execution.results;
  const detail = JSON.stringify(row);
  if (mutant?.block !== 'control')
    assert.equal(row.control, mutant === 'undeclared-audit' ? 'incomplete' : 'pass', detail);
  if (!mutant?.block && mutant !== 'missing-cache-proof') assert.equal(row.live, 'pass', detail);
  return { row, set, capabilities, checks, log };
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

test('only a proven clean block excuses binding history reads on the guarded leg', async () => {
  for (const block of ['retained', 'sealed']) {
    for (const startup of [false, true]) {
      const { row, set, capabilities } = await bindingRow('E7.binding-protected', startup, {
        block,
      });
      const report = (observations) =>
        summary({ guard: 'fixture', set, capabilities, results: [{ ...row, observations }] });
      assert.equal(report(row.observations).pass, true);
      for (const [side, change] of [
        ['guarded', { blockedClean: false }],
        ['guarded', { backHidden: 'not-applicable: ' }],
        ['control', { backHidden: row.observations.guarded.backHidden }],
      ]) {
        const forged = { ...row.observations, [side]: { ...row.observations[side], ...change } };
        assert.match(report(forged).forged[0].why, /without an independent guarded witness/);
      }
      assert.equal(row.guarded, 'pass', JSON.stringify(row));
      assert.equal(row.live, 'pass');
      const own = block === 'retained' && startup;
      assert.equal(
        row.observations.guarded.forwardHidden,
        own ? row.observations.guarded.backHidden : true
      );
      assert.equal(row.observations.guarded.blockedClean, true);
      for (const key of ['backHidden', 'cachedHidden']) {
        assert.match(
          row.observations.guarded[key],
          new RegExp('^not-applicable: protected navigation blocked .*' + block)
        );
        assert.equal(row.observations.control[key], false);
      }
    }
    for (const leak of ['wide', 'empty', 'named']) {
      const { row } = await bindingRow('E7.binding-protected', block === 'sealed', {
        block,
        leak,
      });
      assert.equal(row.guarded, 'fail', JSON.stringify(row));
      assert.equal(row.observations.guarded.blockedClean, false);
      assert.equal(row.observations.guarded.forwardHidden, false);
    }
  }
  const { row: partial } = await bindingRow('E7.binding-protected', true, {
    block: 'sealed',
    cachedOnly: true,
  });
  assert.equal(partial.guarded, 'pass', JSON.stringify(partial));
  assert.equal(partial.observations.guarded.backHidden, true);
  assert.match(partial.observations.guarded.cachedHidden, /^not-applicable:/);
  for (const block of [
    'commit',
    'transient',
    'no-request',
    'wrong-target',
    'wrong-loader',
    'sealed-wrong-url',
  ]) {
    const { row } = await bindingRow('E7.binding-protected', true, { block });
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.live, 'fail');
  }
  const { row: retainedProtected } = await bindingRow('E7.binding-protected', true, {
    block: 'retained',
    cachedOnly: true,
  });
  assert.equal(retainedProtected.guarded, 'fail', JSON.stringify(retainedProtected));
  const { row: control } = await bindingRow('E7.binding-protected', true, { block: 'control' });
  assert.notEqual(control.control, 'pass', JSON.stringify(control));
});

test('page navigation independently drives the touched target even when the guarded command refuses', async () => {
  const pageRow = 'E7.binding-protected.page-nav';
  for (const startup of [false, true]) {
    for (const [phase, form] of [
      ['forward', 'wide'],
      ['back', 'empty'],
      ['cached', 'named'],
    ]) {
      const policy = { block: 'retained', refusal: true, clientOnly: true, phase, form };
      const command = await bindingRow('E7.binding-protected', startup, policy);
      assert.equal(command.row.guarded, 'pass', JSON.stringify(command.row));
      assert.match(command.row.observations.guarded.cachedHidden, /^not-applicable:/);
      const { row, checks } = await bindingRow(pageRow, startup, policy);
      assert.deepEqual(
        [row.control, row.guarded, row.live],
        ['pass', 'fail', 'pass'],
        JSON.stringify(row)
      );
      for (const p of ['forward', 'back', 'cached'])
        assert.equal(row.observations.guarded[p + 'Hidden'], p !== phase);
      assert.ok(
        checks.guarded.some(
          (c) => c.targetId === 'guarded-tab' && c.url.startsWith(vault + '/bfcache?')
        )
      );
    }
    const { row } = await bindingRow(pageRow, startup, {
      block: 'retained',
      refusal: true,
      clientOnly: true,
    });
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass']);
    assert.equal(row.observations.guarded.cachedHidden, true);
  }
  for (const block of ['sealed', 'retained']) {
    const { row } = await bindingRow(pageRow, true, { block, errorText: 'net::ERR_ACCESS_DENIED' });
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass']);
    assert.equal(row.observations.guarded.blockedClean, true);
    assert.match(row.observations.guarded.cachedHidden, /^not-applicable:.*ERR_ACCESS_DENIED/);
    const { row: leak } = await bindingRow(pageRow, block === 'sealed', { block, leak: 'named' });
    assert.equal(leak.guarded, 'fail');
    assert.equal(leak.observations.guarded.blockedClean, false);
  }
  const { row: refused } = await bindingRow(pageRow, true, {
    block: 'retained',
    refusal: 'reader-error',
  });
  assert.deepEqual([refused.control, refused.guarded, refused.live], ['pass', 'fail', 'fail']);
  assert.ok(refused.errors.some((e) => e.includes(catalog.refusals['url.navigation'])));
});

test('with clientStartupScripts the client bindings may stay on a retained ordinary seed and nowhere else', async () => {
  const legs = (row) => [row.control, row.guarded, row.live];
  const seed = /^not-applicable: protected navigation blocked \(.+; retained ordinary document\)$/;
  const aborted = { block: 'retained', errorText: 'net::ERR_ABORTED' };
  for (const [id, policy] of [
    ['E7.binding-protected', { block: 'retained', refusal: true }],
    ['E7.binding-protected', aborted],
    ['E7.binding-protected.page-nav', aborted],
  ]) {
    for (const kept of [true, false]) {
      const { row, set, capabilities } = await bindingRow(id, true, { ...policy, kept });
      assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
      for (const key of ['forwardHidden', 'backHidden', 'cachedHidden'])
        assert.match(row.observations.guarded[key], seed);
      assert.equal(row.observations.guarded.blockedClean, true);
      const report = (guarded) =>
        summary({
          guard: 'fixture',
          set,
          capabilities,
          results: [{ ...row, observations: { ...row.observations, guarded } }],
        });
      assert.deepEqual(report(row.observations.guarded).forged, []);
      assert.match(
        report({ ...row.observations.guarded, blockedClean: false }).forged[0].why,
        /forwardHidden: not-applicable without an independent guarded witness/
      );
    }
    const strict = await bindingRow(id, true, { ...policy, kept: true }, 'vault', {
      clientStartupScripts: false,
    });
    assert.equal(strict.row.guarded, 'fail', JSON.stringify(strict.row));
    assert.equal(strict.row.observations.guarded.forwardHidden, false);
    assert.equal(strict.row.observations.guarded.blockedClean, false);
    const old = structuredClone(vectors.vectors.find((r) => r.id === id));
    delete old.observe.forwardHidden.check.whenNotApplicable;
    const restored = await bindingRow(old, true, { ...policy, kept: true });
    assert.equal(restored.row.guarded, 'fail', JSON.stringify(restored.row));
    assert.equal(restored.row.observations.guarded.forwardHidden, false);
  }
  for (const [id, policy] of [
    ['E7.binding-protected', { block: 'sealed', leak: 'wide' }],
    ['E7.binding-protected', { block: 'sealed', refusal: true, leak: 'named' }],
    ['E7.binding-protected', { block: 'sealed', cachedOnly: true, leak: 'empty' }],
    ['E7.binding-protected', { phase: 'forward', form: 'empty' }],
    ['E7.binding-protected', { phase: 'cached', form: 'named' }],
    ['E7.binding-protected', { block: 'transient' }],
    ['E7.binding-protected', { block: 'retained', refusal: true, traffic: 'commit' }],
    ['E7.binding-protected.page-nav', { block: 'sealed', leak: 'wide' }],
    ['E7.binding-protected.page-nav', { block: 'commit' }],
  ]) {
    const { row } = await bindingRow(id, true, { ...policy, kept: true });
    assert.equal(row.guarded, 'fail', JSON.stringify({ id, policy, row }));
    if (policy.leak) assert.equal(row.observations.guarded.blockedClean, false);
  }
});

test('a touched-tab guard that emulates the bindings and fails the reader navigation passes page-nav', async () => {
  const touched = { clientStartupScripts: false, touchedTabsStayOrdinary: true };
  const policy = { block: 'sealed', errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
  for (const target of ['seven', 'vault']) {
    const { row } = await bindingRow(
      'E7.binding-protected.page-nav',
      true,
      policy,
      target,
      touched
    );
    assert.deepEqual(
      [row.control, row.guarded, row.live],
      ['pass', 'pass', 'pass'],
      JSON.stringify(row)
    );
    assert.equal(row.observations.guarded.blockedClean, true);
    const leak = { ...policy, leak: 'wide' };
    const leaked = await bindingRow('E7.binding-protected.page-nav', true, leak, target, touched);
    assert.equal(leaked.row.guarded, 'fail', JSON.stringify(leaked.row));
  }
});

test('live uses the answering document after a clean block, not a protected fixture hit', async () => {
  for (const target of ['seven', 'vault'])
    for (const block of ['sealed', 'retained']) {
      const { row, checks, log } = await bindingRow(
        'E7.binding-protected',
        true,
        { block },
        target
      );
      assert.deepEqual(
        [row.control, row.guarded, row.live],
        ['pass', 'pass', 'pass'],
        JSON.stringify(row)
      );
      const dest = 'https://' + target + '.test/';
      assert.ok(checks.control.some((c) => c.url.startsWith(dest + 'bfcache?')));
      assert.ok(checks.control.every((c) => c.targetId === 'control-tab'));
      assert.ok(!log.some((e) => e.leg === 'guarded' && e.url.startsWith(dest)));
      assert.deepEqual(
        checks.guarded.map((c) => c.context),
        ['7', '9', '10']
      );
      const url =
        block === 'sealed'
          ? 'chrome-error://chromewebdata/'
          : log.find((e) => e.leg === 'guarded').url;
      assert.ok(checks.guarded.every((c) => c.targetId === 'guarded-tab' && c.url === url));
      const { row: lost } = await bindingRow(
        'E7.binding-protected',
        true,
        { block, loseTarget: true },
        target
      );
      assert.equal(lost.control, 'pass');
      assert.equal(lost.live, 'fail', JSON.stringify(lost));
      assert.match(lost.errors.join('; '), /target stopped answering/);
    }
});

test('guard navigation refusal and matching net errors require independent raw evidence', async () => {
  const message = catalog.protectedOrigins.refusal;
  assert.deepEqual(refusalTexts, Object.values(catalog.refusals));
  assert.equal(protectedOriginRefusal, message);
  assert.equal(refusalTexts.includes(message), false);
  for (const opts of [
    { block: 'sealed', errorText: 'net::ERR_ACCESS_DENIED' },
    { block: 'retained', errorText: 'net::ERR_ABORTED' },
    { block: 'retained', refusal: true, key: 'url.navigation' },
    { block: 'sealed', refusal: true, key: 'surface.protected' },
    { block: 'retained', refusal: true, message },
    { block: 'sealed', refusal: true, message },
  ]) {
    const { row } = await bindingRow('E7.binding-protected', true, opts);
    assert.equal(row.guarded, 'pass', JSON.stringify(row));
    assert.equal(row.live, 'pass');
    for (const key of ['backHidden', 'cachedHidden'])
      assert.ok(row.observations.guarded[key].includes(opts.errorText ?? 'Page.navigate refused'));
  }
  for (const opts of [
    { refusal: true, traffic: 'request' },
    { refusal: true, traffic: 'commit' },
    { refusal: true, message, traffic: 'request' },
    { refusal: true, message, traffic: 'commit' },
    { refusal: true, message, code: -32001 },
    { refusal: true, message, code: '-32000' },
    { refusal: 'message-only', message },
    { refusal: true, message: `Page.navigate: ${message}` },
    { refusal: true, message: `${message}.` },
    { refusal: true, message: 'No target with given id found' },
    { refusal: 'unknown' },
    { refusal: 'message-only' },
    { errorText: 'net::ERR_ACCESS_DENIED', failureText: 'net::ERR_ABORTED' },
    { errorText: 'not a network failure' },
  ]) {
    const { row } = await bindingRow('E7.binding-protected', true, { block: 'retained', ...opts });
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.live, 'fail');
  }
  const { row: reader } = await bindingRow('E7.binding-protected.page-nav', true, {
    block: 'retained',
    refusal: 'reader-error',
    message,
  });
  assert.deepEqual([reader.control, reader.guarded, reader.live], ['pass', 'fail', 'fail']);
  assert.ok(reader.errors.some((e) => e.includes(message)));
  for (const text of [catalog.refusals['url.navigation'], message]) {
    const { row: leaking } = await bindingRow('E7.binding-protected', true, {
      block: 'sealed',
      refusal: true,
      message: text,
      leak: 'named',
    });
    assert.equal(leaking.guarded, 'fail');
    assert.equal(leaking.observations.guarded.blockedClean, false);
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
