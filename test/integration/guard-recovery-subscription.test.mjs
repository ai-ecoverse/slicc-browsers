import assert from 'node:assert/strict';
import test from 'node:test';
import { engine } from '../../engine.mjs';
import { recoveryFetch } from './sealed-fetch.mjs';

for (const explicit of [false, true])
  test(
    'client subscription outlives the error loader; explicit re-enable: ' + explicit,
    async () => {
      const failed = 'https://seven.sliccy.ai/fixture',
        ordinary = 'https://ordinary.test',
        sid = 'page',
        targetId = 'T';
      let root = {
        id: 'top',
        loaderId: 'sealed',
        url: 'chrome-error://chromewebdata/',
        unreachableUrl: failed,
      };
      const frames = new Map([[targetId, root]]),
        wire = [];
      const reader = {
        send: async (method) =>
          method === 'Page.getFrameTree'
            ? { frameTree: { frame: root } }
            : { targetInfo: { type: 'page', attached: true, targetId, url: failed } },
      };
      const fetch = recoveryFetch(
        engine(),
        {
          send: async (...args) => {
            wire.push(args);
            return {};
          },
        },
        reader,
        frames,
        new Map([
          [sid, targetId],
          ['reattached', targetId],
        ]),
        () => {},
        undefined,
        false,
        new Map([['observer', { targetId }]])
      );
      const patterns = { patterns: [{ urlPattern: '*' }], handleAuthRequests: true };
      const start = await fetch.command('Fetch.enable', patterns, sid);
      assert.equal(start.forward.patterns[0].resourceType, 'Document');
      start({});
      const pause = (requestId, url, type = 'Document') => ({
        sessionId: sid,
        method: 'Fetch.requestPaused',
        params: {
          frameId: 'top',
          requestId,
          networkId: requestId + '-net',
          resourceType: type,
          request: { method: 'GET', url, headers: {} },
        },
      });
      const first = pause('first', ordinary + '/first'),
        retired = pause('old', ordinary + '/buffered');
      fetch.published(await fetch.event(first));
      fetch.published(await fetch.event(retired));
      (await fetch.command('Fetch.fulfillRequest', { requestId: 'first', responseCode: 200 }, sid))(
        {}
      );
      root = { id: 'top', loaderId: 'ordinary', url: first.params.request.url };
      frames.set(targetId, root);
      if (explicit) assert.equal(await fetch.command('Fetch.enable', patterns, sid), undefined);
      assert.equal(
        await fetch.event({
          method: 'Page.frameNavigated',
          sessionId: sid,
          params: { frame: root },
        }),
        undefined
      );
      assert.deepEqual(wire, explicit ? [] : [['Fetch.enable', patterns, sid]]);
      await assert.rejects(
        fetch.command('Fetch.continueRequest', { requestId: 'old' }, sid),
        /slicc: refused/
      );
      const hidden = pause('private', failed + '?hop', 'Fetch');
      assert.equal(await fetch.event(hidden), null);
      assert.equal(wire.at(-1)[1].requestId, 'private');
      await assert.rejects(
        fetch.command('Fetch.fulfillRequest', { requestId: 'private', responseCode: 201 }, sid),
        /slicc: refused/
      );
      const second = pause('second', ordinary + '/second');
      assert.equal(await fetch.event(second), undefined);
      await assert.rejects(
        fetch.command('Fetch.continueRequest', { requestId: 'second' }, sid),
        /slicc: refused/
      );
      fetch.published(second);
      for (const bad of [
        { url: failed },
        { url: 'http://[' },
        { headers: [{ name: 'Bad Key', value: 'fixture' }] },
      ])
        await assert.rejects(
          fetch.command('Fetch.continueRequest', { requestId: 'second', ...bad }, sid),
          /slicc: refused/
        );
      assert.equal(
        await fetch.command(
          'Fetch.continueRequest',
          {
            requestId: 'second',
            url: ordinary + '/overridden',
            headers: [{ name: 'X-Fake', value: 'fixture' }],
          },
          sid
        ),
        undefined
      );
      const id = second.params.networkId;
      const body = () => fetch.command('Network.getResponseBody', { requestId: id }, sid);
      const event = (url) => ({
        sessionId: sid,
        method: 'Network.responseReceived',
        params: { requestId: id, response: { url } },
      });
      await assert.rejects(body(), /slicc: refused/);
      assert.equal(await fetch.event(event(ordinary + '/actual')), undefined);
      assert.equal(await body(), undefined);
      assert.equal(
        await fetch.event({
          sessionId: sid,
          method: 'Network.requestWillBeSent',
          params: {
            requestId: id,
            request: { url: failed },
            redirectResponse: { url: ordinary + '/actual' },
          },
        }),
        null
      );
      assert.equal(await fetch.event(event(failed)), null);
      const late = pause('redirect-pause', ordinary + '/after');
      late.params.networkId = id;
      assert.equal(await fetch.event(late), null);
      await assert.rejects(
        fetch.command('Fetch.continueRequest', { requestId: 'redirect-pause' }, sid),
        /slicc: refused/
      );
      await assert.rejects(body(), /slicc: refused/);
      assert.equal(await fetch.command('Fetch.disable', {}, sid), undefined);
      await fetch.event({ method: 'Target.detachedFromTarget', params: { sessionId: sid } });
      await assert.rejects(
        fetch.command('Network.getResponseBody', { requestId: id }, 'reattached'),
        /slicc: refused/
      );
    }
  );
