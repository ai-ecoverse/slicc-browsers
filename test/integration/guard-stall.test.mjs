import assert from 'node:assert/strict';
import test from 'node:test';
import { load, waitFor } from '../../guard-driver.mjs';

const stall = (ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until);
};

test('a load whose event arrives just after a synchronous event-loop stall still completes', async () => {
  let resumed = Infinity;
  const navigated = {
    method: 'Page.frameNavigated',
    sessionId: 'S',
    params: { frame: { loaderId: 'L' } },
  };
  const fired = { method: 'Page.loadEventFired', sessionId: 'S', params: {} };
  let sent = false;
  const client = {
    get events() {
      if (!sent) return [];
      return Date.now() > resumed + 30 ? [navigated, fired] : [navigated];
    },
    send: async () => {
      sent = true;
      setTimeout(() => {
        stall(1500);
        resumed = Date.now();
      }, 5);
      return { loaderId: 'L' };
    },
  };
  await load(client, 'S', 'https://ordinary.example.test/doc', 150);
});

test('a load that never arrives still times out at its bound', async () => {
  const client = { events: [], send: async () => ({ loaderId: 'L' }) };
  const started = Date.now();
  await assert.rejects(
    load(client, 'S', 'https://ordinary.example.test/doc', 150),
    /load of https:\/\/ordinary\.example\.test\/doc timed out/
  );
  assert(Date.now() - started < 1000);
});

test('a stall while the check awaits its reply does not consume the bound', async () => {
  let resumed = Infinity;
  setTimeout(() => {
    stall(1500);
    resumed = Date.now();
  }, 5);
  const held = await waitFor(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return Date.now() > resumed + 30;
  }, 150);
  assert.equal(held, true);
});

test('a check that always stalls still ends', async () => {
  const started = Date.now();
  const held = await waitFor(
    () => {
      stall(60);
      return false;
    },
    10,
    5
  );
  assert.equal(held, false);
  assert(Date.now() - started < 1000);
});

for (const bounded of [false, true])
  for (const async of [false, true])
    test(`a final ${async ? 'immediately resolved' : 'synchronous'} check still runs when the polling step exceeds the ${bounded ? 'bounded' : 'ordinary'} wait`, async () => {
      let calls = 0;
      const met = await waitFor(
        () => {
          const answer = ++calls === 2;
          return async ? Promise.resolve(answer) : answer;
        },
        1,
        25,
        bounded
      );
      assert.equal(met, true);
      assert.equal(calls, 2);
    });

test('a final check that never answers is still bounded', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let calls = 0;
  const final = Promise.withResolvers();
  const met = waitFor(
    () => {
      if (++calls === 1) return false;
      final.resolve();
      return new Promise(() => {});
    },
    1,
    25,
    true
  );
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(25);
  await final.promise;
  t.mock.timers.tick(25);
  assert.equal(await met, false);
  assert.equal(calls, 2);
});

test('ordinary callers finish their pending predicate before consuming its evidence', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const reply = Promise.withResolvers();
  let snapshot;
  const waiting = waitFor(
    async () => {
      snapshot = await reply.promise;
      return snapshot.ready;
    },
    1,
    25
  );
  t.mock.timers.tick(50);
  reply.resolve({ ready: true });
  assert.equal(await waiting, true);
  assert.deepEqual(snapshot, { ready: true });
});
