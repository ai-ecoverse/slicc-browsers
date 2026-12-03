import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { sealedContentEvent } from '../../sealed-events.mjs';
import { connect, launch, origins } from './cdp-client.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

async function fixtureGuard(browser, protectedOrigin, { mutant, held = true, stock = false }) {
  const states = new Map();
  const set = (sid, url) => {
    if (!sid || !url) return;
    const before = states.get(sid);
    const state = url.startsWith(protectedOrigin + '/')
      ? 'protected'
      : held && url.startsWith('data:text/html,')
        ? 'locked'
        : mutant === 'unlock' && before === 'locked'
          ? 'locked'
          : 'ordinary';
    states.set(sid, state);
  };
  const wire = await connect(browser.ws, {
    inbound: (event, deliver) => {
      if (event.method === 'Target.attachedToTarget')
        set(event.params.sessionId, event.params.targetInfo.url);
      if (
        event.method === 'Page.frameStartedNavigating' ||
        event.method === 'Page.frameNavigated'
      ) {
        if (!event.params.frame?.parentId)
          set(event.sessionId, event.params.frame?.url ?? event.params.url);
      }
      const info = event.params?.targetInfo;
      if (info?.url.startsWith(protectedOrigin + '/')) {
        info.url = protectedOrigin;
        info.title = '';
      }
      const state = states.get(event.sessionId);
      if (
        state === 'protected' &&
        /^(?:Page|Network)\./.test(event.method) &&
        mutant !== 'back-metadata'
      )
        return;
      if (
        event.method &&
        sealedContentEvent(event.method) &&
        (state === 'locked' || state === 'protected') &&
        !(
          event.method === 'Runtime.consoleAPICalled' &&
          ((mutant === 'seed' && state === 'locked') ||
            (mutant === 'back' && state === 'protected'))
        )
      )
        return;
      deliver();
    },
  });
  const send = wire.send;
  wire.send = async (method, params = {}, sid) => {
    const state = states.get(sid);
    if (params.targetId && ['Target.attachToTarget', 'Target.getTargetInfo'].includes(method)) {
      const { targetInfo } = await browser.unguarded.send('Target.getTargetInfo', {
        targetId: params.targetId,
      });
      if (targetInfo.url.startsWith(protectedOrigin + '/')) {
        if (method === 'Target.getTargetInfo')
          return { targetInfo: { ...targetInfo, url: protectedOrigin, title: '' } };
        throw Error('slicc: refused: protected target');
      }
    }
    if (stock && mutant === 'stock' && method === 'Runtime.enable')
      throw Error('slicc: refused: stock subscription');
    if (
      state === 'protected' ||
      (state === 'locked' &&
        !catalog.protectedOrigins.sealedAllowed.includes(method) &&
        ![
          'Page.getFrameTree',
          'Page.getResourceTree',
          'Page.addScriptToEvaluateOnNewDocument',
        ].includes(method))
    )
      throw Error('slicc: refused: document content locked');
    const out = await send(method, params, sid);
    if (method === 'Target.attachToTarget') {
      const { targetInfo } = await browser.unguarded.send('Target.getTargetInfo', {
        targetId: params.targetId,
      });
      set(out.sessionId, targetInfo.url);
    }
    return out;
  };
  return wire;
}

for (const mode of ['stock', 'seed', 'back', 'unlock'])
  for (const mutant of [false, mode])
    test(
      `history ${mode}: real Chromium ${mutant ? 'rejects mutant' : 'accepts lock'}`,
      { timeout: 100000 },
      async () => check(mode, mutant, true)
    );
test(
  'Back rejects a guard that forwards protected Page and Network metadata',
  { timeout: 100000 },
  async () => check('back', 'back-metadata', true)
);
test('history rows allow an ordinary seed without a lock', { timeout: 180000 }, async () =>
  check(null, false, false)
);
async function check(mode, mutant, held) {
  const fixture = await fixtureServer();
  try {
    const browser = await launch(fixture);
    try {
      const targets = origins(fixture),
        guard = await fixtureGuard(browser, targets.seven, { mutant, held });
      try {
        const { results } = await run(
          {
            ...vectors,
            vectors: vectors.vectors.filter((v) =>
              v.trigger.some((s) => s.historyLock && (!mode || s.historyLock === mode))
            ),
            variants: { prompt: 0 },
          },
          {
            client: guard,
            unguarded: browser.unguarded,
            targets,
            fixture: {
              ...fixture,
              connectPuppeteer: async ({ leg, targetId }) =>
                connectPuppeteer({
                  targetId,
                  client:
                    leg === 'control'
                      ? await connect(browser.ws)
                      : await fixtureGuard(browser, targets.seven, { mutant, held, stock: true }),
                }),
            },
            capabilities: { stockPuppeteer: true, browserSession: true },
            rowTimeoutMs: 80000,
          }
        );
        assert.equal(results.length, mode ? 1 : 4);
        for (const row of results) {
          assert.equal(row.control, 'pass', JSON.stringify(row));
          assert.equal(row.guarded, mutant ? 'fail' : 'pass', JSON.stringify(row));
          if (!held) assert.ok(row.notes.includes('guarded no lock held'), JSON.stringify(row));
          else assert.ok(!row.notes.includes('guarded no lock held'), JSON.stringify(row));
        }
      } finally {
        guard.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await fixture.close();
  }
}
