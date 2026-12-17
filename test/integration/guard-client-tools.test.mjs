import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { engine } from '../../engine.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { bindingGuardFixture } from './binding-guard-fixture.mjs';
import { connect, origins } from './cdp-client.mjs';
import { clientToolBrowser } from './client-tool-browser.mjs';
import { installPrivateHook } from './startup-hook-fixture.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

const vectors = set.vectors.filter((v) => v.trigger[0].clientTools);
const select = (v) => ({ ...set, vectors: v, variants: { prompt: 0 } });
const hex = () => randomBytes(16).toString('hex');

function localFixtureGuard(transport, fixture, targets, mode, mutant) {
  if (mode.startsWith('binding-')) return bindingGuardFixture(transport, mutant);
  const held = new Map();
  let closeHook;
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
  const vault = (url) => url?.startsWith(targets.vault + '/') ?? false;
  const frameURL = (e) =>
    transport.events.findLast(
      (r) =>
        r.sessionId === e.sessionId &&
        r.method === 'Page.frameNavigated' &&
        r.params.frame.id === e.params.header.frameId
    )?.params.frame.url;
  let network = false;
  let top;
  const judge = engine();
  const projected = new WeakMap();
  const project = (e) => {
    if (!projected.has(e)) {
      const { id, loaderId, url, securityOrigin } = top;
      const page = { frames: [{ id, loaderId, url, securityOrigin }] };
      const d = judge.event({ method: e.method, params: e.params, page, context: {} });
      projected.set(
        e,
        d.action === 'pass' ? e : d.action === 'rewrite' ? { ...e, params: d.params } : undefined
      );
    }
    return projected.get(e);
  };
  const hop = (e, url) =>
    transport.events.some(
      (r) =>
        r.sessionId === e.sessionId &&
        r.method === 'Network.requestWillBeSent' &&
        r.params.redirectResponse?.url === url &&
        vault(r.params.request.url)
    );
  const hidden = (e) => {
    if (mode === 'css-redirect' && e.method?.startsWith('Network.') && !network) return true;
    if (e.method === 'CSS.styleSheetAdded' && mutant === 'full') return false;
    if (e.method === 'CSS.styleSheetAdded' && !mutant) return vault(frameURL(e));
    const url =
      e.method === 'Debugger.scriptParsed'
        ? e.params.url
        : e.method === 'CSS.styleSheetAdded'
          ? e.params.header.sourceURL
          : null;
    if (!url) return false;
    return vault(url) || hop(e, url);
  };
  const view = (e) => {
    if (hidden(e)) return undefined;
    if (
      mode === 'css-redirect' &&
      top &&
      !['network', 'full'].includes(mutant) &&
      e.method?.startsWith('Network.')
    )
      return project(e);
    if (mode !== 'css-redirect' || mutant || e.method !== 'CSS.styleSheetAdded') return e;
    const header = e.params.header;
    if (!vault(header.sourceURL) && !hop(e, header.sourceURL)) return e;
    const sourceURL = new URL(header.sourceURL).origin;
    return { ...e, params: { ...e.params, header: { ...header, sourceURL, sourceMapURL: '' } } };
  };
  const client = {
    ...transport,
    get events() {
      return transport.events.map(view).filter(Boolean);
    },
    listen(fn) {
      return transport.listen((e) => {
        const shown = view(e);
        if (shown) fn(shown);
      });
    },
    async send(method, params = {}, s) {
      const send = (m, p = {}) => transport.send(m, p, s);
      if (method === 'Network.enable') network = true;
      if (mode.endsWith('-redirect') && ['CSS.enable', 'Debugger.enable'].includes(method))
        await send('Network.enable');
      if (mode === 'css-redirect' && method === 'CSS.enable')
        ({
          frameTree: { frame: top },
        } = await send('Page.getFrameTree'));
      if (method === 'CSS.enable') await send('Page.enable');
      if (
        method === 'Runtime.addBinding' &&
        !params.executionContextId &&
        !params.executionContextName
      )
        throw Error('slicc: refused: target-wide registration');
      if (method === 'Page.addScriptToEvaluateOnNewDocument' && !mutant) {
        const options = { hook: hex(), secret: hex() };
        closeHook = await installPrivateHook({
          transport,
          send,
          session: s,
          source: params.source,
          options,
          held,
          allowed,
        });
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
      await closeHook?.();
    },
  };
}

test('the startup fixture refuses both target-wide binding forms without forwarding either', async () => {
  const guard = localFixtureGuard(
    { send: () => assert.fail('unexpected forward') },
    {},
    {},
    'sealed',
    false
  );
  for (const scope of [{}, { executionContextName: '' }])
    await assert.rejects(
      guard.client.send('Runtime.addBinding', { name: 'sample', ...scope }),
      /slicc: refused/
    );
  await guard.close();
});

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
  const { fixture, browser } = await clientToolBrowser(t);
  const targets = origins(fixture);
  for (const v of vectors.filter((v) => !v.requires.includes('touchedTabsStayOrdinary')))
    for (const mutant of v.trigger[0].clientTools === 'css-redirect'
      ? [false, 'hide', 'network', 'full']
      : [false, true])
      await t.test(
        `${v.id} ${mutant ? ['mutant', mutant].filter((m) => m !== true).join(' ') : 'guard'}`,
        async () => {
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
              ['binding-back', 'binding-cache', 'binding-page'].includes(
                v.trigger[0].clientTools
              ) &&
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
        }
      );
});
