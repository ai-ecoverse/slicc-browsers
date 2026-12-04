import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

export async function namedSession(endpoint, rows, expected) {
  assert.ok(['allow', 'refuse'].includes(expected));
  const browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
  try {
    const target = browser.target();
    assert.equal(target.type(), 'browser');
    const since = rows().length;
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
        assert.ok(
          seen.some(
            (r) =>
              r.method === 'Browser.getVersion' &&
              r.level === 'browser' &&
              r.session === session.id() &&
              r.action === 'allow'
          )
        );
      } finally {
        await session.detach();
      }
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
    if (expected === 'allow')
      assert.ok(
        events.length && events.every((r) => r.bound && r.targetId === call.params.targetId)
      );
    else assert.deepEqual(events, []);
    console.log('named browser decision:', expected);
  } finally {
    await browser.disconnect();
  }
}
