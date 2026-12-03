import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { waitFor } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { connect, launch, origins } from './cdp-client.mjs';
import { chrome } from './error-page-fake.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

async function connectPuppeteer({ client, targetId }) {
  let cursor = client.events.length;
  const errors = [];
  let closed = false;
  const note = (err) => errors.push(err);
  const flush = () => {
    while (!closed && transport.onmessage && cursor < client.events.length)
      transport.onmessage(JSON.stringify(client.events[cursor++]));
  };
  const transport = {
    send(message) {
      const { id, method, params, sessionId } = JSON.parse(message);
      const reply = (packet) => {
        flush();
        if (!closed) transport.onmessage?.(JSON.stringify({ id, sessionId, ...packet }));
      };
      Promise.resolve()
        .then(() => client.send(method, params ?? {}, sessionId))
        .then(
          (result) => reply({ result }),
          (error) => reply({ error: { code: error.cdp?.code ?? -32000, message: error.message } })
        )
        .catch(note);
    },
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
  const timer = setInterval(flush, 5);
  process.on('unhandledRejection', note);
  let browser;
  const close = async () => {
    try {
      await browser?.disconnect();
      await client.close?.();
    } finally {
      transport.close();
      process.off('unhandledRejection', note);
    }
  };
  try {
    browser = await puppeteer.connect({ transport });
    const target = await browser.waitForTarget((t) => t._targetId === targetId, { timeout: 15000 });
    const page = await target.page();
    assert.ok(page);
    return {
      page,
      close,
      clean: async () => {
        await turn();
        return errors.length === 0;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

for (const workerRules of [false, true])
  test(
    'first explicit attach distinguishes a verified sealed root from a protected page: ' +
      workerRules,
    async () => {
      const fake = chrome();
      const backend = fake.connect(),
        reader = fake.connect();
      const url = 'https://seven.sliccy.ai/private';
      const { targetId } = await reader.send('Target.createTarget', { url });
      const guard = emulatedGuard(
        { client: backend, unguarded: reader },
        { protectedOrigins: catalog.protectedOrigins, workerRules }
      );
      try {
        await assert.rejects(
          guard.client.send('Target.attachToTarget', { targetId, flatten: true }),
          /slicc: refused:/
        );
        fake.interceptors.push((_tab, to) => to === url);
        const { sessionId } = await reader.send('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        await reader.send('Page.navigate', { url }, sessionId);
        const session = (
          await guard.client.send('Target.attachToTarget', { targetId, flatten: true })
        ).sessionId;
        assert.ok(session);
        await assert.rejects(
          guard.client.send('Runtime.evaluate', { expression: 'document.title' }, session),
          /slicc: refused:/
        );
      } finally {
        await guard.stop();
      }
    }
  );

test('stock tab initialization cannot expose or read an actual protected page', async () => {
  const info = { targetId: 'tab', type: 'tab', url: 'https://seven.sliccy.ai/private' };
  const page = { targetId: 'protected-page', type: 'page', url: info.url };
  const wire = { events: [], send: async () => ({}) };
  const reader = {
    events: [],
    send: async (method, params) =>
      method === 'Target.getTargetInfo'
        ? { targetInfo: params.targetId === 'tab' ? info : page }
        : {},
  };
  const guard = emulatedGuard(
    { client: wire, unguarded: reader },
    { protectedOrigins: catalog.protectedOrigins }
  );
  try {
    wire.events.push({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'tab-s', targetInfo: info },
    });
    assert.ok(await waitFor(() => guard.client.events.length > 0, 500));
    await guard.client.send(
      'Target.setAutoAttach',
      { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
      'tab-s'
    );
    await guard.client.send('Runtime.runIfWaitingForDebugger', {}, 'tab-s');
    await assert.rejects(
      guard.client.send('Runtime.evaluate', { expression: '1' }, 'tab-s'),
      /slicc: refused:/
    );
    wire.events.push(
      {
        method: 'Target.attachedToTarget',
        sessionId: 'tab-s',
        params: { sessionId: 'private', targetInfo: page, waitingForDebugger: true },
      },
      {
        method: 'Runtime.consoleAPICalled',
        sessionId: 'private',
        params: { args: [{ value: 'private-content' }] },
      },
      { method: 'Target.detachedFromTarget', sessionId: 'tab-s', params: { sessionId: 'private' } },
      { method: 'Page.loadEventFired', sessionId: 'tab-s', params: { timestamp: 1 } }
    );
    assert.ok(
      await waitFor(() => guard.client.events.some((e) => e.method === 'Page.loadEventFired'), 500)
    );
    assert.ok(!JSON.stringify(guard.client.events).includes('private-content'));
    assert.ok(!guard.client.events.some((e) => e.params.sessionId === 'private'));
  } finally {
    await guard.stop();
  }
});

for (const [mode, mutant] of [
  ['burst', false],
  ['burst', 'Log.entryAdded'],
  ['burst', 'Audits.issueAdded'],
  ['child', false],
  ['puppeteer', false],
])
  test(`sealed document ${mode}: real Chromium${mode === 'puppeteer' ? ' with stock Puppeteer' : ''}${mutant ? ' forwarding ' + mutant : ''}`, {
    timeout: 120000,
  }, async () => {
    const fixture = await fixtureServer();
    try {
      const browser = await launch(fixture);
      const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
      const calls = [];
      const send = guard.client.send;
      guard.client.send = async (method, params, sessionId) => {
        try {
          return await send(method, params, sessionId);
        } catch (error) {
          calls.push([method, error.message]);
          throw error;
        }
      };
      if (mutant) {
        browser.client.listen((e) => {
          if (e.method === mutant) guard.client.events.push(e);
        });
      }
      const selected = vectors.vectors.filter((v) =>
        v.trigger.some((s) => s.sealedAttach === mode)
      );
      try {
        const result = await run(
          { ...vectors, vectors: selected, variants: { prompt: 0 } },
          {
            client: guard.client,
            unguarded: browser.unguarded,
            fixture: {
              ...fixture,
              connectPuppeteer: async (args) => {
                if (args.leg === 'control') {
                  const raw = await connect(browser.ws);
                  return connectPuppeteer({ ...args, client: raw });
                }
                return connectPuppeteer(args);
              },
            },
            targets: origins(fixture),
            capabilities: {
              browserSession: true,
              stockPuppeteer: true,
              iframeAutoAttach: true,
              persistentSubscriptions: true,
            },
            rowTimeoutMs: 100000,
          }
        );
        assert.equal(result.results.length, 1);
        const [row] = result.results;
        assert.deepEqual(
          [row.control, row.live, row.guarded],
          ['pass', 'pass', mutant ? 'fail' : 'pass'],
          JSON.stringify({ row, failedGuardedCalls: calls.slice(-12) })
        );
        if (mode === 'burst') {
          assert.equal(row.observations.control.sealedEnableBurstWithheld, false);
          assert.equal(row.observations.guarded.sealedEnableBurstWithheld, !mutant);
          assert.equal(row.observations.guarded.subscriptionsActive, true);
        }
      } finally {
        await guard.stop();
        await browser.close();
      }
    } finally {
      await fixture.close();
    }
  });
