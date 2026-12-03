import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { connect, launch, origins } from './cdp-client.mjs';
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
