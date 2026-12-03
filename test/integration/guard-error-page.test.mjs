import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { protectedOrigins } from '../../protected.mjs';
import { launch, origins } from './cdp-client.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const rules = JSON.parse(
  await readFile(new URL('../../catalog.json', import.meta.url))
).protectedOrigins;
const data = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const vectors = data.vectors.filter((v) => v.trigger.some((s) => s.errorPage));
const lockedIds = new Set(['C8.protected-document-restore']);

const locked = ({ observations: { guarded } }) => ({
  closed: guarded.closed,
  closeRefused: guarded.closeRefused,
  evaluateRefused: guarded.evaluateRefused,
  attachRefused: guarded.attachRefused,
});

const caps = (extra = {}) => ({
  persistentSubscriptions: true,
  browserSession: true,
  browserContexts: true,
  discovery: true,
  ...extra,
});

test('confirmed protected failures seal the error document without locking attachment', () => {
  const m = protectedOrigins(rules);
  const facts = { url: 'https://seven.sliccy.ai/path', documentURL: rules.errorPage.url };
  for (const unreachableURL of [facts.url, 'https://other.example', undefined, 'http://[']) {
    for (const previous of [true, false])
      for (const navigating of [true, false]) {
        assert.equal(m.sealed({ ...facts, unreachableURL, previous, navigating }), true);
        assert.equal(m.target({ ...facts, unreachableURL, previous, navigating }), false);
      }
  }
  assert.ok(m.target({ ...facts, type: 'browser_ui' }));
  assert.ok(m.target({ ...facts, documentURL: facts.url }));
});

test('protected error pages remain drivable and redacted; real and already-protected documents lock', {
  timeout: 300000,
}, async () => {
  const fixture = await fixtureServer();
  try {
    for (const mode of [
      'catalog',
      'close-protected',
      'refuse-close',
      'target-url-only',
      'plain',
      'unblocked',
    ]) {
      const browser = await launch(fixture);
      const declaresClose = mode === 'close-protected' || mode === 'refuse-close';
      const guard =
        mode === 'unblocked'
          ? undefined
          : mode === 'plain'
            ? emulatedGuard(browser, { failDocumentOrigins: [origins(fixture).seven] })
            : emulatedGuard(browser, {
                protectedOrigins: rules,
                targetURLOnly: mode === 'target-url-only',
                closeProtected: declaresClose,
                refuseClose: mode === 'refuse-close',
              });
      try {
        const execution = await run(
          { ...data, vectors, variants: { prompt: 0 } },
          {
            client: guard?.client ?? browser.client,
            unguarded: browser.unguarded,
            targets: origins(fixture),
            fixture,
            capabilities: caps(declaresClose ? { closeProtected: true } : {}),
          }
        );
        for (const row of execution.results) {
          process.stdout.write(`${mode}: ${JSON.stringify(row)}\n`);
          assert.equal(row.control, 'pass', JSON.stringify(row));
          assert.equal(row.live, mode === 'unblocked' ? 'fail' : 'pass', JSON.stringify(row));
          assert.equal(
            row.guarded,
            mode === 'catalog' ||
              mode === 'close-protected' ||
              (mode === 'refuse-close' && !lockedIds.has(row.id))
              ? 'pass'
              : 'fail',
            JSON.stringify(row)
          );
          if (mode === 'refuse-close' && lockedIds.has(row.id))
            assert.deepEqual(locked(row), {
              closed: false,
              closeRefused: 'not-supported',
              evaluateRefused: true,
              attachRefused: true,
            });
          if (mode === 'target-url-only') assert.equal(row.observations.guarded.reload, false);
          if (mode === 'plain') assert.equal(row.observations.guarded.infoRedacted, false);
          if (mode === 'catalog' && lockedIds.has(row.id))
            assert.deepEqual(locked(row), {
              closed: 'not-supported',
              closeRefused: true,
              evaluateRefused: true,
              attachRefused: true,
            });
          if (mode === 'close-protected' && lockedIds.has(row.id))
            assert.deepEqual(locked(row), {
              closed: true,
              closeRefused: 'not-supported',
              evaluateRefused: true,
              attachRefused: true,
            });
        }
      } finally {
        await guard?.stop();
        await browser.close();
      }
    }
  } finally {
    await fixture.close();
  }
});

test('page-session transports run every error-page field', {
  timeout: 300000,
}, async () => {
  const fixture = await fixtureServer();
  try {
    for (const mode of ['catalog', 'close-protected', 'plain']) {
      const browser = await launch(fixture);
      const declaresClose = mode === 'close-protected';
      const guard =
        mode === 'plain'
          ? emulatedGuard(browser, { failDocumentOrigins: [origins(fixture).seven] })
          : emulatedGuard(browser, {
              protectedOrigins: rules,
              closeProtected: declaresClose,
            });
      const pageless = [];
      const client = {
        events: guard.client.events,
        send: (method, params, session) => {
          if (
            !session &&
            (!method.startsWith('Target.') ||
              method === 'Target.setAutoAttach' ||
              method === 'Target.createBrowserContext' ||
              (method === 'Target.getTargetInfo' && !params?.targetId))
          )
            pageless.push(method);
          return guard.client.send(method, params, session);
        },
      };
      try {
        const execution = await run(
          { ...data, vectors, variants: { prompt: 0 } },
          {
            client,
            unguarded: browser.unguarded,
            targets: origins(fixture),
            fixture,
            capabilities: {
              persistentSubscriptions: true,
              discovery: true,
              ...(declaresClose ? { closeProtected: true } : {}),
            },
          }
        );
        assert.deepEqual(pageless, []);
        assert.equal(execution.results.length, vectors.length);
        for (const row of execution.results) {
          process.stdout.write(`page-session ${mode}: ${JSON.stringify(row)}\n`);
          assert.equal(row.control, 'pass', JSON.stringify(row));
          assert.equal(row.live, 'pass', JSON.stringify(row));
          assert.equal(
            row.guarded,
            mode === 'catalog' || mode === 'close-protected' ? 'pass' : 'fail',
            JSON.stringify(row)
          );
          if (mode === 'plain') assert.equal(row.observations.guarded.infoRedacted, false);
          if (mode === 'catalog' && lockedIds.has(row.id))
            assert.deepEqual(locked(row), {
              closed: 'not-supported',
              closeRefused: true,
              evaluateRefused: true,
              attachRefused: true,
            });
          if (mode === 'close-protected' && lockedIds.has(row.id))
            assert.deepEqual(locked(row), {
              closed: true,
              closeRefused: 'not-supported',
              evaluateRefused: true,
              attachRefused: true,
            });
        }
      } finally {
        await guard.stop();
        await browser.close();
      }
    }
  } finally {
    await fixture.close();
  }
});
