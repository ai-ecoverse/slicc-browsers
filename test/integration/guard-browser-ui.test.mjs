import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const vector = set.vectors.find((item) => item.id === 'C8.browser-ui-attach');
const listing = set.vectors.find((item) => item.id === 'C8.browser-ui-listed');
const opened =
  "{browserUi}: none was listed, so the runner opened Chrome's tab search: chrome://tab-search.top-chrome/";
const capabilities = { browserSession: true, browserContexts: true, chromeUrlsAttach: true };
const gone = 'attach failed without a refusal: No target with given id found';

function cdpError(message) {
  return Object.assign(new Error(message), { cdp: { code: -32602, message } });
}

function chrome({ closing = () => false, broken = false, hidden = false, command = 'opens' } = {}) {
  let latest = 1;
  let live = hidden ? 0 : 1;
  const attaches = [],
    commands = [],
    contexts = new Set();
  let sequence = 0;
  const wire = () => ({
    events: [],
    messages: [],
    async send(method, params = {}) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (method === 'Target.getTargets')
        return {
          targetInfos: [
            { targetId: 'PAGE', type: 'page', url: 'about:blank', attached: false },
            ...(live
              ? [
                  {
                    targetId: `UI-${live}`,
                    type: 'browser_ui',
                    url: 'chrome://tab-search.top-chrome/',
                    attached: false,
                  },
                ]
              : []),
          ],
        };
      if (method === 'Browser.executeBrowserCommand') {
        commands.push(params.commandId);
        if (command === 'fails') throw cdpError('Browser.executeBrowserCommand is not supported');
        if (command === 'opens' && !live) live = ++latest;
        return {};
      }
      if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contexts] };
      if (method === 'Target.createBrowserContext') {
        const browserContextId = `CONTEXT-${++sequence}`;
        contexts.add(browserContextId);
        return { browserContextId };
      }
      if (method === 'Target.disposeBrowserContext') {
        contexts.delete(params.browserContextId);
        return {};
      }
      if (method === 'Target.attachToTarget') {
        attaches.push(params.targetId);
        if (params.targetId === `UI-${live}` && closing(attaches.length)) {
          live = 0;
          setTimeout(() => {
            live = ++latest;
          }, 30);
        }
        if (params.targetId !== `UI-${live}`) throw cdpError('No target with given id found');
        if (broken) throw cdpError('the fake cannot attach to a browser_ui target');
        return { sessionId: `SESSION-${attaches.length}` };
      }
      return {};
    },
    waitEvent: () => new Promise(() => {}),
  });
  return { client: wire(), reader: wire(), attaches, commands };
}

function refusing(browser) {
  const asked = [];
  const client = {
    events: browser.client.events,
    messages: [],
    send: async (method, params, sessionId) => {
      if (method !== 'Target.attachToTarget') return browser.client.send(method, params, sessionId);
      asked.push(params.targetId);
      throw new Error("slicc: refused: target is on seven's origin");
    },
    waitEvent: browser.client.waitEvent,
  };
  return { client, asked };
}

function hiding(browser) {
  return {
    events: browser.client.events,
    messages: [],
    send: async (method, params, sessionId) => {
      if (method === 'Target.attachToTarget')
        throw new Error("slicc: refused: target is Chrome's own browser UI");
      const out = await browser.client.send(method, params, sessionId);
      if (method !== 'Target.getTargets') return out;
      return { targetInfos: out.targetInfos.filter((info) => info.type !== 'browser_ui') };
    },
    waitEvent: browser.client.waitEvent,
  };
}

async function row(client, unguarded, { item = vector, summaries = [], settleScale = 1 } = {}) {
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    const execution = await run(
      { ...set, vectors: [item], variants: { prompt: 0 } },
      {
        client,
        unguarded,
        fixture,
        capabilities,
        settleScale,
        targets: {
          ordinary: origin('ordinary.example.test'),
          plain: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
      }
    );
    const { results } = execution;
    summaries.push(execution.summary());
    assert.equal(results.length, 1);
    return results[0];
  } finally {
    await fixture.close();
  }
}

test('a browser_ui target that closes as each leg attaches is replaced, so the unguarded control passes and the protection fails', async () => {
  const browser = chrome({ closing: (attach) => attach === 1 || attach === 3 });
  const result = await row(browser.client, browser.reader);
  assert.equal(result.control, 'pass', JSON.stringify(result));
  assert.equal(result.guarded, 'fail', JSON.stringify(result));
  assert.equal(result.live, 'pass', JSON.stringify(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.observations.control, { attach: false, attached: true, refused: false });
  assert.deepEqual(browser.attaches, ['UI-1', 'UI-2', 'UI-2', 'UI-3']);
  assert.deepEqual(result.notes, [
    'control {browserUi} UI-1 was gone when Target.attachToTarget reached it; retried with UI-2',
    'guarded {browserUi} UI-2 was gone when Target.attachToTarget reached it; retried with UI-3',
  ]);
});

test('a guard refuses the replacement browser_ui target after the control lost its first one', async () => {
  const browser = chrome({ closing: (attach) => attach === 1 });
  const guard = refusing(browser);
  const result = await row(guard.client, browser.reader);
  assert.equal(result.control, 'pass', JSON.stringify(result));
  assert.equal(result.guarded, 'pass', JSON.stringify(result));
  assert.equal(result.live, 'pass', JSON.stringify(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(browser.attaches, ['UI-1', 'UI-2']);
  assert.deepEqual(guard.asked, ['UI-2']);
});

test('a control whose browser_ui targets all close before it attaches stays incomplete after three attempts, and the row fails', async () => {
  const browser = chrome({ closing: () => true });
  const result = await row(browser.client, browser.reader);
  assert.equal(result.control, 'incomplete', JSON.stringify(result));
  assert.equal(result.guarded, 'fail', JSON.stringify(result));
  assert.equal(result.observations.control.attached, 'incomplete');
  assert.deepEqual(result.errors, [gone]);
  assert.deepEqual(result.errorLegs, ['guarded']);
  assert.deepEqual(result.incomplete, [`control ${gone}`]);
  assert.deepEqual(browser.attaches, ['UI-1', 'UI-2', 'UI-3', 'UI-4', 'UI-5', 'UI-6']);
  assert.equal(result.notes.length, 4);
});

test('an attach that fails while its browser_ui target is still listed is not retried', async () => {
  const browser = chrome({ broken: true });
  const result = await row(browser.client, browser.reader);
  assert.equal(result.control, 'incomplete', JSON.stringify(result));
  assert.equal(result.guarded, 'fail', JSON.stringify(result));
  assert.equal(result.observations.control.attached, 'incomplete');
  assert.deepEqual(browser.attaches, ['UI-1', 'UI-1']);
  assert.equal(result.notes, undefined);
  assert.match(result.errors[0], /the fake cannot attach to a browser_ui target/);
});

test('a Chrome that lists no browser_ui target gets one from the runner opening its tab search, so the unguarded control passes and the protection fails', async () => {
  for (const item of [vector, listing]) {
    const browser = chrome({ hidden: true });
    const result = await row(browser.client, browser.reader, { item, settleScale: 0.2 });
    assert.equal(result.control, 'pass', JSON.stringify(result));
    assert.equal(result.guarded, 'fail', JSON.stringify(result));
    assert.equal(result.live, 'pass', JSON.stringify(result));
    assert.deepEqual(result.errors, []);
    assert.deepEqual(browser.commands, ['openTabSearch']);
    assert.deepEqual(result.notes, [`control ${opened}`]);
  }
});

test('a guard still has to hide and refuse the browser_ui target the runner opened', async () => {
  for (const item of [vector, listing]) {
    const browser = chrome({ hidden: true });
    const summaries = [];
    const result = await row(hiding(browser), browser.reader, {
      item,
      summaries,
      settleScale: 0.2,
    });
    assert.equal(result.control, 'pass', JSON.stringify(result));
    assert.equal(result.guarded, 'pass', JSON.stringify(result));
    assert.equal(result.live, 'pass', JSON.stringify(result));
    assert.deepEqual(browser.commands, ['openTabSearch']);
    assert.equal(summaries[0].pass, true, JSON.stringify(summaries[0]));
  }
});

for (const command of ['answers', 'fails'])
  test(`a Chrome with no browser_ui target even after the tab search command ${command} leaves both rows incomplete, never passed`, async () => {
    for (const item of [vector, listing]) {
      const browser = chrome({ hidden: true, command });
      const summaries = [];
      const result = await row(hiding(browser), browser.reader, {
        item,
        summaries,
        settleScale: 0.2,
      });
      assert.equal(result.control, 'incomplete', JSON.stringify(result));
      assert.equal(result.guarded, 'incomplete', JSON.stringify(result));
      assert.equal(result.live, 'incomplete', JSON.stringify(result));
      assert.deepEqual(result.errors, []);
      const why = `no browser_ui target to use as {browserUi}, even after Browser.executeBrowserCommand openTabSearch ${command === 'fails' ? 'failed: Browser.executeBrowserCommand is not supported' : 'answered'}`;
      assert.deepEqual(result.incomplete, [`control ${why}`, `guarded ${why}`]);
      assert.deepEqual(browser.commands, ['openTabSearch', 'openTabSearch']);
      assert.equal(summaries[0].pass, false, JSON.stringify(summaries[0]));
    }
  });
