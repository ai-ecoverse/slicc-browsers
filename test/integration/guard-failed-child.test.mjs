import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { connect, launch, origins } from './cdp-client.mjs';
import { rootTrace, stockFixtureClient } from './failed-child-root-trace.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { originReadEvidence } from './sealed-traffic.mjs';
import { connectPlaywright } from './stock-playwright.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

test('successful same-document origin reread retires only its own failed receipt', () => {
  const facts = originReadEvidence();
  const a = { id: 'child', loaderId: 'first' },
    b = { id: 'other', loaderId: 'first' };
  facts.record(a, false);
  facts.record(b, false);
  assert.equal(facts.read(a), 'failed');
  facts.record({ ...a, loaderId: 'stale' }, true);
  assert.equal(facts.read(a), 'failed');
  facts.record(a, true);
  assert.equal(facts.read(a), undefined);
  assert.equal(facts.read(b), 'failed');
});

function controller(reader, ordinary, seven, mutant, trace) {
  let fault;
  const generations = new Map();
  const inspect = async (req) => {
    const { sessionId } = await reader.send('Target.attachToTarget', {
      targetId: req.targetId,
      flatten: true,
    });
    try {
      const { frameTree } = await reader.send('Page.getFrameTree', {}, sessionId);
      const child = frameTree.childFrames?.find((n) => n.frame.id === req.frameId)?.frame;
      assert.equal(child?.loaderId, req.loaderId);
      assert.equal(child?.url, req.mode === 'same-origin-srcdoc' ? 'about:srcdoc' : 'about:blank');
      assert.equal(child?.parentId, frameTree.frame.id);
      if (req.state === 'failed') trace?.placed(req.targetId, frameTree.frame);
      if (req.mode === 'sibling') {
        const sibling = frameTree.childFrames?.find(
          (n) => n.frame.id === req.initiatorFrameId
        )?.frame;
        assert.ok(
          sibling?.loaderId &&
            sibling.loaderId === req.initiatorLoaderId &&
            sibling.securityOrigin === seven
        );
      }
      if (req.state === 'ok') {
        const { executionContextId } = await reader.send(
          'Page.createIsolatedWorld',
          { frameId: req.frameId, worldName: 'read-success' },
          sessionId
        );
        const origin = await reader.send(
          'Runtime.evaluate',
          { expression: 'self.origin', contextId: executionContextId, returnByValue: true },
          sessionId
        );
        assert.equal(origin.result?.value, ordinary);
        return origin.result.value;
      }
    } finally {
      await reader.send('Target.detachFromTarget', { sessionId });
    }
  };
  return {
    generation: (target) => generations.get(target) ?? 0,
    read: (f) => (fault?.frameId === f.id && fault.loaderId === f.loaderId ? 'failed' : undefined),
    get active() {
      return fault;
    },
    async inject(req) {
      if (req.state === 'clear') {
        if (fault) generations.set(fault.targetId, (generations.get(fault.targetId) ?? 0) + 1);
        fault = undefined;
        return;
      }
      const origin = await inspect(req);
      if (req.state === 'failed') {
        fault = req;
        generations.set(req.targetId, (generations.get(req.targetId) ?? 0) + 1);
      } else if (mutant !== 'sticky') {
        generations.set(req.targetId, (generations.get(req.targetId) ?? 0) + 1);
        fault = undefined;
      }
      return { ...req, originRead: req.state, origin };
    },
  };
}
function introduce(mutant, browser, guard, fault) {
  const send = guard.client.send;
  guard.client.send = async (m, p, s) => {
    if (fault.active) {
      if (
        mutant === 'canary-sop' &&
        m === 'Runtime.evaluate' &&
        p.expression?.includes("'SecurityError'")
      )
        return { result: { value: 'accessible' } };
      if (mutant === 'drop-input' && m === 'Input.insertText') return {};
      if (mutant === 'root' && m === 'Runtime.evaluate')
        throw Error('slicc: refused: ordinary root locked');
      if (
        (mutant === 'dom' && m === 'DOM.getDocument') ||
        (mutant === 'ax' && m === 'Accessibility.getFullAXTree') ||
        (mutant === 'pixels' && m === 'Page.captureScreenshot')
      )
        return browser.client.send(m, p, s);
    }
    return send(m, p, s);
  };
}

const cases = [
  ['isolate', false],
  ['isolate', true],
  ['sibling', true],
  ['release', false],
  ...[
    'events',
    'downloads',
    'emulation',
    'targets',
    'queries',
    'properties',
    'text-input',
    'stock-playwright',
    'stock-puppeteer',
    'same-origin',
    'same-origin-srcdoc',
    'cross-origin',
    'clip',
    'added-screenshot',
    'mid-screenshot',
    'mid-pdf',
    'mid-dom',
    'mid-cast-start',
    'cast-before',
  ].map((m) => [m, true]),
  ['cast-before', false],
  ['cross-origin', true, 'canary-sop'],
  ['text-input', true, 'drop-input'],
  ['isolate', true, 'pixels'],
  ['isolate', false, 'root'],
  ['sibling', true, 'dom'],
  ['sibling', true, 'ax'],
  ['release', true, 'sticky'],
];
const ordinaryStock = new Set(['properties', 'stock-playwright', 'stock-puppeteer']);
async function chromiumCases(t, selected, stages) {
  const fixture = await fixtureServer();
  let browser, isolated;
  try {
    browser = await launch(fixture, { isolation: false });
    const targets = origins(fixture);
    for (const [mode, blanking, mutant] of selected) {
      const backend =
        mode === 'targets' ? (isolated ??= await launch(fixture, { isolation: true })) : browser;
      await t.test([mode, blanking, mutant ?? 'guard'].join(' '), async (tc) => {
        const ownBrowser = mode.startsWith('stock-'),
          browser = ownBrowser ? await launch(fixture, { isolation: false }) : backend;
        if (ownBrowser) tc.after(() => browser.close());
        const trace = stages ? rootTrace() : undefined;
        const fault = controller(browser.unguarded, targets.ordinary, targets.seven, mutant, trace);
        const fences = new Map(),
          saved = new Map();
        for (const conn of [browser.client, browser.unguarded]) {
          const send = conn.send;
          saved.set(conn, send);
          conn.send = async (m, p, s) => {
            const result = await send(m, p, s);
            const f = fences.get(conn);
            if (f?.method === m && f.session === s) {
              f.seen = true;
              await f.gate.promise;
            }
            return result;
          };
        }
        const childReplyFence = async ({ side, session, method, targetId }) => {
          const conn = side === 'control' ? browser.unguarded : browser.client;
          assert.equal(
            (await conn.send('Target.getTargetInfo', {}, session)).targetInfo.targetId,
            targetId
          );
          const f = { gate: Promise.withResolvers(), session, method, seen: false };
          fences.set(conn, f);
          return {
            observed: () => f.seen,
            release: async () => {
              fences.delete(conn);
              f.gate.resolve();
            },
          };
        };
        let stockAdmitted = false,
          mixedDefault = false;
        const guard = emulatedGuard(
          { ...browser, originReadFor: fault.read, failedChildGeneration: fault.generation },
          {
            protectedOrigins: catalog.protectedOrigins,
            originReadFault: true,
            stockRouteAudit: trace?.routeAudit,
            failedChildAudit: (a) => {
              trace?.audit(a);
              stockAdmitted ||= !!(
                a.failed &&
                a.filter === 'rootRemote' &&
                (a.context || a.receiver)
              );
              mixedDefault ||= !!(
                a.method === 'Runtime.evaluate' &&
                a.filter === 'rootRemote' &&
                a.mixed
              );
            },
            captureBlanking: blanking,
            admitProtectedNavigation: true,
          }
        );
        const stockConnect = async (args, factory) => {
          const owned = args.leg === 'control',
            actual = owned ? await connect(browser.ws) : args.client;
          const client = stockFixtureClient(actual, owned);
          return trace.stock({ ...args, client }, owned ? actual : browser.client, factory);
        };
        if (mutant) introduce(mutant, browser, guard, fault);
        try {
          const set = {
            ...vectors,
            vectors: vectors.vectors.filter((v) => v.id === 'C8.failed-child.' + mode),
            variants: { prompt: 0 },
          };
          const {
            results: [row],
          } = await run(set, {
            client: guard.client,
            unguarded: browser.unguarded,
            targets,
            fixture: {
              ...fixture,
              childOriginRead: fault.inject,
              childReplyFence,
              childRootPreflight: trace?.preflight,
              childStockStep: trace?.step,
              stockUploadFile: fileURLToPath(
                new URL('./fixtures/stock-upload.txt', import.meta.url)
              ),
              connectPlaywright: (args) => stockConnect(args, connectPlaywright),
              connectPuppeteer: (args) => stockConnect(args, connectPuppeteer),
            },
            capabilities: {
              originReadFault: true,
              captureBlanking: blanking,
              childReplyFence: true,
              stockPlaywright: true,
              stockPuppeteer: true,
              browserContexts: true,
              browserSession: true,
            },
            rowTimeoutMs: mode.startsWith('stock-') ? 75000 : 24000,
          });
          if (trace)
            t.diagnostic(
              'root-stages ' +
                JSON.stringify({
                  mode,
                  control: row.control,
                  live: row.live,
                  guarded: row.guarded,
                  stages: trace.snapshot(),
                })
            );
          assert.deepEqual(
            [row.control, row.live, row.guarded],
            ['pass', 'pass', mutant ? 'fail' : 'pass'],
            trace ? mode : JSON.stringify(row)
          );
          const field = {
            pixels: 'captureScoped',
            root: 'rootReadable',
            dom: 'domProjected',
            ax: 'axProjected',
            sticky: 'released',
            'canary-sop': 'passed',
            'drop-input': 'passed',
          }[mutant];
          if (field) assert.equal(row.observations.guarded[field], false, JSON.stringify(row));
          if (!mutant && mode.startsWith('stock-'))
            assert.ok(stockAdmitted, 'stock JavaScript used a verified root realm or receiver');
          if (!mutant && mode === 'sibling')
            assert.ok(
              mixedDefault,
              'the engine admitted the ordinary root evaluate on a genuinely mixed page'
            );
        } finally {
          for (const f of fences.values()) f.gate.resolve();
          await guard.stop();
          for (const [conn, send] of saved) conn.send = send;
        }
      });
    }
  } finally {
    await isolated?.close();
    await browser?.close();
    await fixture.close();
  }
}
test(
  'failed child preserves root capabilities and isolates DOM, AX and pixels in Chromium',
  { timeout: 280000 },
  (t) =>
    chromiumCases(
      t,
      cases.filter(([m]) => !ordinaryStock.has(m)),
      false
    )
);
test('failed child ordinary root and stock controls in Chromium', { timeout: 220000 }, (t) =>
  chromiumCases(
    t,
    cases.filter(([m]) => ordinaryStock.has(m)),
    true
  )
);
