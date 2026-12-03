import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import globals from 'globals';
import catalog from '../../catalog.json' with { type: 'json' };
import { bindingGuardFixture } from './binding-guard-fixture.mjs';

test('the fixed binding denylist includes fresh browser and worker globals and ECMAScript prototypes', () => {
  const expected = [
    ...new Set([
      ...Object.keys(globals.browser),
      ...Object.keys(globals.worker),
      ...Object.keys(globals.sharedWorker),
      ...Object.keys(globals.serviceworker),
      ...Object.keys(globals.builtin),
      ...Object.getOwnPropertyNames(Object.prototype),
    ]),
  ].sort();
  assert.deepEqual(catalog.protectedOrigins.clientStartupScripts.reservedBindingNames, expected);
});
async function ordering(mode, change) {
  const ack = Promise.withResolvers(),
    pending = Promise.withResolvers();
  const origin = 'https://ordinary.test';
  const ctx = { auxData: { isDefault: true, frameId: 'f' }, uniqueId: 'uid', id: 5, origin };
  let listener,
    loaderId = 'L1',
    unique = 'uid',
    released = 0;
  const transport = {
    events: [],
    listen(fn) {
      listener = fn;
      return () => {};
    },
    async send(m, p) {
      if (m === 'Runtime.addBinding') {
        assert.deepEqual(p, { name: 'puppeteer_fixture', executionContextId: 5 });
        pending.resolve();
        return ack.promise;
      }
      if (m === 'Page.getFrameTree')
        return { frameTree: { frame: { id: 'f', loaderId, securityOrigin: origin } } };
      if (m === 'Runtime.evaluate') {
        if (p.expression === 'clientFixture()') released++;
        if (p.expression === 'self.origin')
          return { result: { value: p.uniqueContextId === unique ? origin : null } };
        return { result: { objectId: 'ordinary-object' } };
      }
      throw Error('unexpected fake transport command ' + m);
    },
  };
  const g = bindingGuardFixture(transport, mode);
  try {
    await g.client.send('Runtime.addBinding', { name: 'puppeteer_fixture' }, 'S');
    await g.client.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: 'clientFixture()' },
      'S'
    );
    listener({
      sessionId: 'S',
      method: 'Runtime.executionContextCreated',
      params: { context: ctx },
    });
    await pending.promise;
    await turn();
    const before = released;
    if (change === 'loader') loaderId = 'L2';
    if (change === 'unique') unique = 'different';
    ack.resolve({});
    await g.close();
    return { before, after: released };
  } finally {
    ack.resolve({});
    await g.close();
  }
}
test('a private scoped-binding acknowledgement precedes release, and changed loader or unique context cancels release', async () => {
  assert.deepEqual(await ordering(false), { before: 0, after: 1 });
  assert.deepEqual(await ordering(false, 'loader'), { before: 0, after: 0 });
  assert.deepEqual(await ordering(false, 'unique'), { before: 0, after: 0 });
  assert.deepEqual(await ordering('early-release'), { before: 1, after: 1 });
});
