import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertAllGuardedFail,
  assertAllPass,
  rowsFor,
  runWorkerRows,
} from './protected-worker-chrome.mjs';

const outside = ['C3.protected-worker-dedicated', 'C3.protected-worker-framed'];
const ids = [...outside, ...outside.map((id) => `${id}.client-tab`)];

const loadedHosts = (client) => [
  ...new Set(
    client.events
      .filter(
        (e) =>
          e.method === 'Target.attachedToTarget' &&
          ['tab', 'page'].includes(e.params?.targetInfo?.type) &&
          /\/doc\?n=host-/.test(e.params.targetInfo.url)
      )
      .map((e) => e.params.targetInfo.url)
  ),
];

test('without a guard the worker host rows pass their control and fail their guarded leg, and only the moved rows auto-attach a loaded host', {
  timeout: 900000,
}, async () => {
  const seen = {};
  const execution = await runWorkerRows('none', rowsFor(ids), {
    launched: async (browser) => {
      seen.control = browser.unguarded;
      seen.client = browser.client;
    },
  });
  const hosts = { control: loadedHosts(seen.control), guarded: loadedHosts(seen.client) };
  assertAllGuardedFail(execution, ids);
  for (const side of ['control', 'guarded'])
    assert.equal(hosts[side].length, outside.length, JSON.stringify(hosts));
  for (const row of execution.results)
    for (const side of ['control', 'guarded'])
      assert.equal(row.observations[side].workerAttached, true, `${row.id} ${side}`);
});

test('a per-target-hiding guard passes the rows whose host loads before the client attaches', {
  timeout: 900000,
}, async () => {
  assertAllPass(await runWorkerRows('hide', rowsFor(outside)), outside);
});
