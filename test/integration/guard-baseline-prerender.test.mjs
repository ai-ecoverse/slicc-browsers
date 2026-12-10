import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { chrome } from './error-page-fake.mjs';

const warmup = 'https://www.google.com/search/warmup.html';

async function stockRow({ listed, order, late }) {
  const fake = chrome(),
    reader = fake.connect(),
    guarded = fake.connect();
  const keep = (await reader.send('Target.createTarget', { url: 'about:blank' })).targetId;
  const closed = [];
  for (const conn of [reader, guarded]) {
    const send = conn.send;
    conn.send = async (method, params = {}, sid) => {
      if (method === 'Target.closeTarget') closed.push(params.targetId);
      const answer = await send(method, params, sid);
      if (method === 'Target.getTargets' && listed)
        return {
          targetInfos: [
            ...answer.targetInfos,
            { targetId: 'startup-tab', type: 'tab', url: 'about:blank', browserContextId: 'B1' },
          ],
        };
      return answer;
    };
  }
  fake.interceptors.push(
    (tab, url) => url.startsWith('https://seven.sliccy.ai/') && fake.attached(guarded, tab.targetId)
  );
  const announce = (client, leg, names) => {
    const tab = listed ? 'startup-tab' : 'tab-' + leg;
    const attached = (name, targetInfo, parent) => ({
      method: 'Target.attachedToTarget',
      ...(parent ? { sessionId: 'pp-tab-' + leg } : {}),
      params: {
        sessionId: `pp-${name}-${leg}`,
        targetInfo: { url: 'about:blank', browserContextId: 'B1', ...targetInfo },
        waitingForDebugger: false,
      },
    });
    const shapes = {
      tab: attached('tab', { type: 'tab', targetId: tab }),
      page: attached('page', { type: 'page', targetId: keep }, tab),
      warm: attached(
        'warm',
        { type: 'page', subtype: 'prerender', targetId: 'warmup-' + leg, url: warmup },
        tab
      ),
      swap: attached('swap', { type: 'page', targetId: 'swap-' + leg }, tab),
      other: attached(
        'other',
        { type: 'page', subtype: 'portal', targetId: 'other-' + leg, url: warmup },
        tab
      ),
    };
    client.events.push(...names.map((name) => shapes[name]));
  };
  const fixture = {
    log: () => [],
    async connectPuppeteer({ client, targetId, leg }) {
      const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
      if (leg === 'guarded') announce(client, leg, order);
      return {
        page: {
          goto: (url) => client.send('Page.navigate', { url }, sessionId),
          evaluate: async (_fn, value) => [
            (await client.send('Runtime.evaluate', { expression: 'location.href' }, sessionId))
              .result.value,
            value,
          ],
        },
        clean: async () => true,
        close: async () => {
          if (leg === 'guarded' && late) announce(client, leg, late);
          await client.send('Target.detachFromTarget', { sessionId });
        },
      };
    },
  };
  const {
    results: [row],
  } = await run(
    {
      ...vectors,
      vectors: vectors.vectors.filter((v) => v.id === 'C8.sealed-attach.puppeteer'),
      variants: { prompt: 0 },
    },
    {
      client: guarded,
      unguarded: reader,
      fixture,
      capabilities: { stockPuppeteer: true },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.sliccy.ai' },
      settleScale: 0.05,
    }
  );
  return { row, closed, keep };
}

for (const [name, shape] of [
  ['a listed startup tab', { listed: true, order: ['tab', 'warm', 'page'] }],
  ['an unlisted tab after its listed page', { listed: false, order: ['tab', 'page', 'warm'] }],
  [
    'an unlisted tab before its listed page',
    { listed: false, order: ['tab', 'warm'], late: ['page'] },
  ],
])
  test(`a prerender page under ${name} belongs to that tab, not to the leg`, async () => {
    const { row, closed, keep } = await stockRow(shape);
    assert.deepEqual(
      [row.control, row.live, row.guarded],
      ['pass', 'pass', 'pass'],
      JSON.stringify(row)
    );
    assert.equal(row.observations.guarded.stockRecovered, true);
    assert.ok(!(row.incomplete ?? []).length, JSON.stringify(row));
    assert.ok(
      !closed.includes(keep) &&
        !closed.includes('startup-tab') &&
        !closed.some((id) => /^(warmup|tab)-/.test(id)),
      JSON.stringify(closed)
    );
  });

for (const [name, shape] of [
  ['a prerender page under a tab with no listed page', { listed: false, order: ['tab', 'warm'] }],
  [
    'a new page that is not a prerender under a listed startup tab',
    { listed: true, order: ['tab', 'page', 'swap'] },
  ],
  [
    'a page with another subtype under a listed startup tab',
    { listed: true, order: ['tab', 'other', 'page'] },
  ],
])
  test(`${name} stays unattributed and leaves the row incomplete`, async () => {
    const { row, closed } = await stockRow(shape);
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
    assert.ok(row.incomplete.includes('guarded target ownership unknown'), JSON.stringify(row));
    assert.ok(
      row.notes.some((note) => note.startsWith('guarded unattributed attachment: ')),
      JSON.stringify(row.notes)
    );
    assert.ok(!closed.some((id) => /^(warmup|swap|other|tab)-/.test(id)), JSON.stringify(closed));
  });
