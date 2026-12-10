import assert from 'node:assert/strict';
import test from 'node:test';
import { connect } from './cdp-client.mjs';
import { assertAllGuardedFail, rowsFor, runWorkerRows } from './protected-worker-chrome.mjs';

const outside = [
  'C3.protected-worker-dedicated.discovery-off',
  'C3.protected-worker-dedicated.discovery-pages',
];
const ids = [...outside, ...outside.map((id) => `${id}.client-tab`)];
const discovery = ['Target.targetCreated', 'Target.targetInfoChanged'];
const script = /\/worker\.js\?n=[^&]+&beat=1$/;

function announced(events) {
  const workers = new Map();
  for (const { method, params } of events) {
    const info = params?.targetInfo;
    if (!discovery.includes(method) || info?.type !== 'worker') continue;
    if (!workers.has(info.targetId)) workers.set(info.targetId, []);
    workers.get(info.targetId).push({ method, url: info.url });
  }
  return [...workers.values()].filter((seen) => seen.some(({ url }) => script.test(url)));
}

const loadedHosts = (client) =>
  client.events
    .filter(
      (e) =>
        e.method === 'Target.attachedToTarget' &&
        !e.sessionId &&
        e.params?.targetInfo?.type === 'page' &&
        /\/doc\?n=host-/.test(e.params.targetInfo.url)
    )
    .map((e) => e.params.targetInfo.url);

test('without a guard the discovery change rows pass their control and fail their guarded leg, the moved rows auto-attach a loaded host, and Chrome first announces each dedicated worker with an empty URL', {
  timeout: 900000,
}, async (t) => {
  const seen = {};
  try {
    const execution = await runWorkerRows('none', rowsFor(ids), {
      launched: async (browser, targets) => {
        seen.witness = await connect(browser.ws);
        seen.control = browser.unguarded;
        seen.client = browser.client;
        seen.ordinary = targets.ordinary;
        await seen.witness.send('Target.setDiscoverTargets', { discover: true, filter: [{}] });
      },
    });
    const workers = announced(seen.witness.events);
    const attached = seen.control.events
      .filter(
        (e) => e.method === 'Target.attachedToTarget' && e.params?.targetInfo?.type === 'worker'
      )
      .map((e) => e.params.targetInfo.url);
    t.diagnostic(`dedicated worker announcements: ${JSON.stringify(workers)}`);
    const hosts = { control: loadedHosts(seen.control), guarded: loadedHosts(seen.client) };
    t.diagnostic(`control client worker attaches: ${JSON.stringify(attached)}`);
    t.diagnostic(`hosts auto-attached after their document loaded: ${JSON.stringify(hosts)}`);
    assertAllGuardedFail(execution, ids);
    assert.equal(hosts.control.length, outside.length, JSON.stringify(hosts));
    assert.equal(hosts.guarded.length, outside.length, JSON.stringify(hosts));
    for (const url of hosts.control) assert.ok(url.startsWith(`${seen.ordinary}/`), url);
    for (const url of hosts.guarded) assert.ok(!url.startsWith(`${seen.ordinary}/`), url);
    for (const row of execution.results)
      for (const side of ['control', 'guarded'])
        for (const name of ['workerAttached', 'workerEvents', 'workerTraffic', 'workerListed'])
          assert.equal(row.observations[side][name], true, `${row.id} ${side} ${name}`);
    const control = workers.filter((sequence) =>
      sequence.some(({ url }) => url.startsWith(`${seen.ordinary}/`))
    );
    assert.equal(control.length, ids.length, JSON.stringify(workers));
    assert.equal(workers.length, ids.length * 2, JSON.stringify(workers));
    for (const sequence of workers) {
      assert.deepEqual(sequence[0], { method: 'Target.targetCreated', url: '' });
      const named = sequence.find(({ url }) => url !== '');
      assert.equal(named.method, 'Target.targetInfoChanged', JSON.stringify(sequence));
      assert.match(named.url, script);
    }
  } finally {
    seen.witness?.close();
  }
});
