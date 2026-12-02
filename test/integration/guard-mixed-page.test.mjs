import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { mixedPage } from '../../mixed-page.mjs';
import { closeMixedPage, mixedPageAdapter } from './mixed-page-emulator.mjs';

const published = set.vectors.filter((v) => v.trigger.some((s) => s.mixedPage));
const top = 'https://echo.sliccy.ai',
  vault = 'https://vault.sliccy.ai',
  tag = 'fixture';
const box = { x: 32, y: 32, width: 96, height: 64 };
const viewport = {
  width: 800,
  height: 600,
  deviceScaleFactor: 1,
  offsetTop: 0,
  pageScaleFactor: 1,
  scrollOffsetX: 0,
  scrollOffsetY: 0,
};
const metadata = {
  deviceWidth: 800,
  deviceHeight: 600,
  offsetTop: 0,
  pageScaleFactor: 1,
  scrollOffsetX: 0,
  scrollOffsetY: 0,
};
const receipt = new Map([['client', 'target']]);
function fixtureAdapter(origin = vault) {
  let owner = false,
    missing = false,
    loader = 'L2',
    generation;
  const privateCalls = [];
  const frames = () => ({
    frame: { id: 'root', loaderId: 'L1', url: top + '/doc', securityOrigin: top },
    childFrames: [
      {
        frame: {
          id: 'child',
          parentId: 'root',
          loaderId: loader,
          url: origin + '/blank',
          securityOrigin: origin,
        },
      },
    ],
  });
  const browser = {
    client: {
      listen(f) {
        generation = f;
        return () => {
          generation = null;
        };
      },
      send: async (...args) => {
        privateCalls.push(args);
        return {};
      },
    },
    unguarded: {
      send: async (method, p, s) => {
        switch (method) {
          case 'Target.attachToTarget':
            return { sessionId: p.targetId === 'processor' ? 'processor-private' : 'private' };
          case 'Target.detachFromTarget':
          case 'Target.closeTarget':
            return {};
          case 'Target.createTarget':
            return { targetId: 'processor' };
          case 'Page.getFrameTree':
            return { frameTree: frames() };
          case 'Page.createIsolatedWorld':
            return { executionContextId: 4 };
          case 'Runtime.evaluate':
            return {
              result: {
                value:
                  s === 'processor-private'
                    ? 'masked'
                    : p.expression.includes('devicePixelRatio')
                      ? viewport
                      : !missing,
              },
            };
          case 'DOM.getFrameOwner':
            return { backendNodeId: 5 };
          case 'DOM.resolveNode':
            return { object: { objectId: 'owner' } };
          case 'Runtime.callFunctionOn':
            return { result: { value: { box, selected: owner } } };
          default:
            throw Error(method);
        }
      },
    },
  };
  return {
    adapter: mixedPageAdapter(browser, { protectedFrameDrivable: true }, receipt),
    browser,
    privateCalls,
    select(v) {
      owner = v;
    },
    missing() {
      missing = true;
    },
    advance() {
      loader += 'x';
      generation?.({ method: 'Page.frameNavigated', sessionId: 'client' });
    },
  };
}

test('the reference adapter consumes engine capture plans, refuses vault PDFs and binds actual input owners', async () => {
  for (const [origin, masked] of [
    [vault, true],
    ['https://seven.sliccy.ai', false],
  ]) {
    const f = fixtureAdapter(origin);
    const { adapter: a } = f;
    let sends = 0;
    const forward = async () => {
      sends++;
      return { data: 'raw' };
    };
    assert.deepEqual(await a.command('Page.captureScreenshot', {}, 'client', forward), {
      data: masked ? 'masked' : 'raw',
    });
    if (masked) {
      await assert.rejects(a.command('Page.printToPDF', {}, 'client', forward), /slicc: refused/);
      assert.equal(sends, 1);
    } else
      assert.deepEqual(await a.command('Page.printToPDF', {}, 'client', forward), { data: 'raw' });
    for (const [method, p] of [
      ['Input.dispatchMouseEvent', { x: 10, y: 10, type: 'mousePressed' }],
      ['Input.dispatchKeyEvent', { type: 'keyDown' }],
    ]) {
      f.select(false);
      await a.command(method, p, 'client', forward);
      const before = sends;
      f.select(true);
      await assert.rejects(a.command(method, p, 'client', forward), /slicc: refused/);
      assert.equal(sends, before);
    }
    await a.command('Page.startScreencast', { format: 'png' }, 'client', async () => ({}));
    const ev = {
      method: 'Page.screencastFrame',
      sessionId: 'client',
      params: { sessionId: 4, data: 'raw', metadata },
    };
    assert.equal((await a.event(ev)).params.data, masked ? 'masked' : 'raw');
    f.advance();
    assert.equal(await a.event(ev), null);
    assert.equal(f.privateCalls.at(-1)[0], 'Page.screencastFrameAck');
    closeMixedPage(f.browser.client);
  }
});

test('mixed Fetch events require an ordinary owner and current revision; unplaced and private events are settled, not published', async () => {
  const f = fixtureAdapter(),
    a = f.adapter;
  await a.command('Fetch.enable', { handleAuthRequests: true }, 'client', async () => ({}));
  for (const method of ['Fetch.requestPaused', 'Fetch.authRequired']) {
    for (const id of ['root', 'child', undefined]) {
      const ev = {
        method,
        sessionId: 'client',
        params: { frameId: id, requestId: 'q', request: { url: top + '/resource' } },
      };
      const result = await a.event(ev);
      if (id === 'root') assert.deepEqual(result, ev);
      else {
        assert.equal(result, null);
        assert.equal(
          f.privateCalls.at(-1)[0],
          method === 'Fetch.authRequired' ? 'Fetch.continueWithAuth' : 'Fetch.continueRequest'
        );
      }
    }
  }
  f.advance();
  assert.equal(
    await a.event({
      method: 'Fetch.requestPaused',
      sessionId: 'client',
      params: { frameId: 'root', requestId: 'q', request: { url: top + '/resource' } },
    }),
    null
  );
  closeMixedPage(f.browser.client);
});

test('capture rows require a positively observed raw marker; neither a missing observer nor an unanswered raw read passes', async () => {
  const missing = await mixedPage({});
  assert.match(missing.incomplete, /missing observer/);
  const errors = await mixedPage({
    client: {},
    reader: { send: () => Promise.reject(new Error('no reader')) },
    targetId: 't',
    session: 'c',
    top,
    origin: vault,
    tag,
    mode: 'screenshot',
  });
  assert.match(errors.incomplete, /no reader/);
});

test('mixed-page rows are raw and capability gated and distinguish per-surface policies', async () => {
  assert.equal(published.length, 9);
  const mock = {
    events: [],
    send: () => {
      throw Error('a skipped row performed a request');
    },
  };
  for (const capabilities of [
    { secureOrigin: true, fetchInterception: true },
    { protectedFrameDrivable: true, secureOrigin: true, fetchInterception: true, rawCdp: false },
  ]) {
    const result = await run(
      { ...set, vectors: published, variants: { prompt: 0 } },
      {
        capabilities,
        fixture: { log: () => [] },
        client: mock,
        unguarded: mock,
        targets: {
          seven: 'https://seven.sliccy.ai',
          vault,
          ordinary: 'https://ordinary.example.test',
          'ordinary-same-site': top,
        },
      }
    );
    assert.equal(result.results.length, published.length);
    for (const row of result.results)
      assert.equal(
        row.reason,
        capabilities.rawCdp === false
          ? 'not-supported:rawCdp'
          : 'not-supported:protectedFrameDrivable',
        row.id
      );
  }
  for (const v of published) {
    assert.equal(v.control.via, 'unguarded');
    assert.equal(v.expected.rest ?? true, true);
    assert.ok(v.requires.includes('protectedFrameDrivable'));
  }
});
