import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { wrapStartupScript } from '../../startup.mjs';
import { bindingGuardFixture } from './binding-guard-fixture.mjs';
import { connect, launch, origins } from './cdp-client.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

const vectors = set.vectors.filter((v) => v.trigger[0].clientTools);
const select = (v) => ({ ...set, vectors: v, variants: { prompt: 0 } });
const hex = () => randomBytes(16).toString('hex');

function localFixtureGuard(transport, fixture, targets, mode, mutant) {
  if (mode.startsWith('binding-')) return bindingGuardFixture(transport, mutant);
  const held = new Map();
  let pending, undo;
  fixture.holdStartupDocument = async ({ url }) => {
    const state = {};
    held.set(url, state);
    return {
      committed() {
        assert.ok(held.has(url));
      },
      async unlock() {
        held.delete(url);
        await state.release?.();
      },
      close() {
        held.delete(url);
      },
    };
  };
  const allowed = (url) => [targets.ordinary, targets['ordinary-same-site']].includes(url);
  const hidden = (e) =>
    (e.method === 'Debugger.scriptParsed' && e.params.url?.startsWith(targets.vault + '/')) ||
    (e.method === 'CSS.styleSheetAdded' &&
      e.params.header.sourceURL?.startsWith(targets.vault + '/'));
  const client = {
    ...transport,
    get events() {
      return transport.events.filter((e) => !hidden(e));
    },
    listen(fn) {
      return transport.listen((e) => {
        if (!hidden(e)) fn(e);
      });
    },
    async send(method, params = {}, s) {
      const send = (m, p = {}) => transport.send(m, p, s);
      if (method === 'Page.addScriptToEvaluateOnNewDocument' && !mutant) {
        const options = { hook: hex(), secret: hex() };
        await send('Debugger.enable');
        const name = JSON.stringify('__sliccStartup' + options.hook);
        undo = transport.listen((e) => {
          if (e.sessionId !== s || e.method !== 'Debugger.paused') return;
          pending = (async () => {
            try {
              const frame = e.params.callFrames[0].callFrameId;
              const get = (expression, returnByValue = true) =>
                send('Debugger.evaluateOnCallFrame', {
                  callFrameId: frame,
                  expression,
                  returnByValue,
                });
              const {
                result: { value: facts },
              } = await get('({url:location.href,origin:self.origin,doc:document.documentURI})');
              if (!allowed(facts.origin) || facts.doc === 'chrome-error://chromewebdata/') return;
              const {
                result: { objectId },
              } = await get(`Object.getOwnPropertyDescriptor(globalThis,${name}).value`, false);
              assert.ok(objectId);
              const release = async () => {
                const r = await send('Runtime.callFunctionOn', {
                  objectId,
                  functionDeclaration: 'function(key){this(key)}',
                  arguments: [{ value: options.secret }],
                });
                assert.ok(!r.exceptionDetails);
              };
              const state = held.get(facts.url);
              if (state) state.release = release;
              else await release();
            } finally {
              await send('Debugger.resume');
            }
          })();
          pending.catch(() => {});
        });
        await send(method, { source: wrapStartupScript(params.source, options) + '\ndebugger;' });
        return { identifier: hex() };
      }
      if (
        mutant &&
        ((mode === 'pause' && method === 'Debugger.setSkipAllPauses') ||
          (mode === 'breakpoints' && method === 'Debugger.setBreakpointsActive'))
      )
        return {};
      const result = await send(method, params);
      if (!mutant && method === 'Profiler.takePreciseCoverage')
        return {
          ...result,
          result: result.result.filter(
            (r) =>
              !r.url.startsWith(targets.vault + '/') &&
              client.events.some(
                (e) =>
                  e.sessionId === s &&
                  e.method === 'Debugger.scriptParsed' &&
                  e.params.scriptId === r.scriptId
              )
          ),
        };
      const list = method === 'CSS.takeCoverageDelta' ? 'coverage' : 'ruleUsage';
      if (!mutant && ['CSS.takeCoverageDelta', 'CSS.stopRuleUsageTracking'].includes(method))
        return {
          ...result,
          [list]: result[list].filter((r) =>
            client.events.some(
              (e) =>
                e.sessionId === s &&
                e.method === 'CSS.styleSheetAdded' &&
                e.params.header.styleSheetId === r.styleSheetId
            )
          ),
        };
      return result;
    },
  };
  return {
    client,
    async close() {
      undo?.();
      await pending;
    },
  };
}

test('undeclared client tools skip before any browser command', async () => {
  const client = {
    events: [],
    send() {
      assert.fail('unexpected dispatch');
    },
  };
  const fixture = await fixtureServer();
  try {
    const execution = await run(select(vectors), {
      client,
      unguarded: client,
      fixture,
      targets: origins(fixture),
      capabilities: {},
    });
    assert.equal(
      execution.results.length,
      vectors.reduce((n, v) => n + v.targets.length, 0)
    );
    for (const row of execution.results)
      assert.deepEqual([row.control, row.guarded, row.live], ['skip', 'skip', 'skip']);
  } finally {
    await fixture.close();
  }
});

test('published client tools exercise ordinary behavior and reject an unconfined install, unprojected coverage or ignored suppression in Chromium', {
  timeout: 360000,
}, async (t) => {
  const fixture = await fixtureServer();
  t.after(() => fixture.close());
  const browser = await launch(fixture);
  t.after(() => browser.close());
  const targets = origins(fixture);
  for (const v of vectors)
    for (const mutant of [false, true])
      await t.test(`${v.id} ${mutant ? 'mutant' : 'guard'}`, async () => {
        const transport = await connect(browser.ws);
        const unguarded = await connect(browser.ws);
        const guard = localFixtureGuard(
          transport,
          fixture,
          targets,
          v.trigger[0].clientTools,
          mutant
        );
        try {
          const {
            results: [row],
          } = await run(select([v]), {
            client: guard.client,
            unguarded,
            targets,
            fixture: {
              ...fixture,
              connectPuppeteer: async (args) => {
                const raw = await connect(browser.ws);
                if (args.leg === 'control') return connectPuppeteer({ ...args, client: raw });
                const scoped = bindingGuardFixture(raw, mutant);
                try {
                  const conn = await connectPuppeteer({ ...args, client: scoped.client });
                  return {
                    ...conn,
                    async close() {
                      try {
                        await conn.close();
                      } finally {
                        await scoped.close();
                        raw.close();
                      }
                    },
                  };
                } catch (error) {
                  await scoped.close();
                  raw.close();
                  throw error;
                }
              },
            },
            capabilities: {
              stockPuppeteer: true,
              coverage: true,
              clientStartupScripts: true,
              startupDocumentHold: true,
              protectedFrameDrivable: true,
            },
            rowTimeoutMs: 30000,
          });
          const detail = JSON.stringify({
            why: row.why,
            errors: row.errors,
            incomplete: row.incomplete,
            observations: row.observations,
          });
          assert.equal(row.control, 'pass', detail);
          if (
            ['binding-back', 'binding-cache', 'binding-page'].includes(v.trigger[0].clientTools) &&
            mutant
          )
            assert.ok(
              row.errors?.some((e) => e.includes('target-wide forward')),
              detail
            );
          else if (!mutant || v.trigger[0].clientTools !== 'binding-expose')
            assert.equal(row.live, 'pass', detail);
          assert.equal(row.guarded, mutant ? 'fail' : 'pass', detail);
        } finally {
          await guard.close();
          transport.close();
          unguarded.close();
        }
      });
});
