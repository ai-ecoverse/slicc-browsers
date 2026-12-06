import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

export async function namedSession(endpoint, rows, expected) {
  assert.ok(['allow', 'refuse'].includes(expected));
  const browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
  try {
    const target = browser.target();
    assert.equal(target.type(), 'browser');
    const shown = browser.targets().filter((t) => t.type() === 'browser');
    assert.equal(shown.length, 1);
    assert.equal(shown[0], target);
    const since = rows().length;
    let method = null,
      detached = null;
    if (expected === 'refuse')
      await assert.rejects(target.createCDPSession(), /stock engine decision: surface\.protected/);
    else {
      const session = await target.createCDPSession();
      try {
        assert.ok((await session.send('Browser.getVersion')).protocolVersion);
        const seen = rows().slice(since);
        const delivery = seen.filter((r) => r.publication && r.session === session.id());
        assert.equal(delivery.filter((r) => r.publication === 'reply').length, 1);
        assert.ok(delivery.every((r) => r.bound === true));
        const metadata = seen.find(
          (r) =>
            r.method === 'Browser.getVersion' &&
            r.level === 'browser' &&
            r.session === session.id() &&
            r.action === 'allow'
        );
        assert.ok(metadata);
        method = metadata.method;
      } finally {
        await session.detach();
      }
      detached = session.detached;
      assert.equal(detached, true);
    }
    const trace = rows().slice(since),
      calls = trace.filter((r) => r.method === 'Target.attachToTarget' && r.namedBrowser);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.action, expected);
    assert.equal(call.level, 'browser');
    assert.equal(call.session, '');
    assert.equal(call.params.flatten, true);
    assert.ok(call.params.targetId);
    assert.deepEqual(Object.keys(call.params).sort(), ['flatten', 'targetId']);
    const events = trace.filter((r) => r.publication);
    const browserBound =
      events.length > 0 &&
      events.every((r) => r.bound === true && r.targetId === call.params.targetId);
    if (expected === 'allow') assert.ok(browserBound);
    else assert.deepEqual(events, []);
    return { decision: call.action, publications: events.length, browserBound, method, detached };
  } finally {
    await browser.disconnect();
  }
}
