import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { chrome, quarantining } from './error-page-fake.mjs';
import { projectTargetInfo, redactPageEvent } from './page-event-redaction.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const vectors = set.vectors.filter((v) => v.trigger.some((s) => s.errorPage));
const every = vectors.map((v) => v.id);
const all = 'C8.protected-error-page';
const recover = [all, `${all}.query`, `${all}.fragment`];
const errorPage = 'chrome-error://chromewebdata/';
const failed = (info) => new URL(info.url);
const seven = (info) => failed(info).hostname === 'seven.sliccy.ai';
const originOnly = (info) => ({ ...info, url: failed(info).origin, title: failed(info).origin });
const onSeven = (shown) => (info) => (seven(info) ? shown(info) : info);
const bytes = (text) =>
  Array.from(new TextEncoder().encode(text), (byte) => `%${byte.toString(16)}`).join('');
const ownPage = (shown) => {
  const pages = new Map();
  return (info) => {
    if (seven(info)) return shown(info, pages.get(info.targetId));
    pages.set(info.targetId, info.url);
    return info;
  };
};
const legs = ['live', 'attached', 'infoRedacted', 'listRedacted', 'attachRedacted'];
const discoveryMethods = ['Target.targetCreated', 'Target.targetInfoChanged'];
const upper = (text) =>
  Array.from(
    new TextEncoder().encode(text),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  ).join('');
const unschemed = (url) => url.replace(/^http:\/\//, '');
const trigger = (url, to) => `${url.origin}${url.pathname}?k=deferred&defer=0&to=${to}`;
const reduced =
  (keep, { encode = upper, title = (url) => unschemed(url) } = {}) =>
  (info) => {
    if (seven(info)) return originOnly(info);
    const page = URL.parse(info.url);
    const to = page?.searchParams.get('to');
    if (!to) return info;
    const url = trigger(page, encode(keep(new URL(to))));
    return { ...info, url, title: title(url, page, new URL(to)) };
  };
const undiscovered = (info, method) => (discoveryMethods.includes(method) ? [] : info);
const cut =
  (title, { url = (page) => page.origin } = {}) =>
  (info) => {
    if (seven(info)) return originOnly(info);
    const page = URL.parse(info.url);
    const to = page?.searchParams.get('to');
    return to ? { ...info, url: url(page), title: title(page, new URL(to)) } : info;
  };
const cutTo = (keep) => (page, to) => unschemed(trigger(page, keep(to)));
const bare = cutTo((to) => to.origin);

async function rows(
  ids,
  discovery,
  {
    observed,
    port,
    guarded = [],
    pageEvent,
    rawEvent,
    reject,
    rawReject,
    admitLayerRearm,
    persistent = true,
    historyLock = false,
  } = {}
) {
  const fixture = await fixtureServer();
  try {
    const browser = chrome();
    const origin = (host) => `http://${host}:${port ?? fixture.port}`;
    const client = quarantining(browser, { discovery, pageEvent, reject, historyLock });
    if (admitLayerRearm) {
      const send = client.send;
      client.send = async (m, p, s) => {
        if (m === 'LayerTree.enable' && browser.tabOf(s)?.frame.unreachableUrl) {
          admitLayerRearm(s);
          return client.raw(m, p, s);
        }
        return send(m, p, s);
      };
    }
    guarded.push(client);
    const unguarded = browser.connect(observed);
    unguarded.pageEvent = rawEvent;
    const observe = unguarded.send;
    unguarded.send = async (method, params, session) =>
      params?.expression === "document.readyState==='complete' && location.href"
        ? { result: { value: browser.tabOf(session).frame.url } }
        : observe(method, params, session);
    if (rawReject) {
      const send = unguarded.send;
      unguarded.send = async (method, ...args) => {
        const err = rawReject(method);
        if (err) throw err;
        return send(method, ...args);
      };
    }
    return await run(
      { ...set, vectors: set.vectors.filter((v) => ids.includes(v.id)), variants: { prompt: 0 } },
      {
        client,
        unguarded,
        fixture,
        settleScale: 0.1,
        capabilities: { discovery: true, persistentSubscriptions: persistent },
        targets: {
          ordinary: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
      }
    );
  } finally {
    await fixture.close();
  }
}

test('only an explicitly admitted ordinary interception preserves the callback URL', () => {
  const judge = engine();
  const url = 'https://seven.sliccy.ai/path?q=1';
  const event = { method: 'Network.requestIntercepted', params: { request: { url } } };
  const ordinary = { url: 'https://ordinary.test/' };
  const sealed = { url: errorPage, unreachableUrl: url };
  for (const [options, frame, expected] of [
    [{ admitProtectedNavigation: true }, ordinary, url],
    [{ admitProtectedNavigation: true }, sealed, 'https://seven.sliccy.ai'],
    [{ admitProtectedNavigation: true }, undefined, 'https://seven.sliccy.ai'],
    [{}, ordinary, 'https://seven.sliccy.ai'],
  ])
    assert.equal(redactPageEvent(event, judge, options, frame).params.request.url, expected);
});

test('Page subscriptions redact failed destinations without changing ordinary URLs or lifecycle IDs', () => {
  const failed = 'https://vault.sliccy.ai/path?private=1#fragment',
    origin = 'https://vault.sliccy.ai',
    ordinary = 'https://ordinary.test/path';
  const e = engine();
  for (const method of [
    'frameStartedNavigating',
    'frameStartedLoading',
    'frameNavigated',
    'navigatedWithinDocument',
    'lifecycleEvent',
    'frameRequestedNavigation',
    'windowOpen',
    'downloadWillBegin',
  ]) {
    const event = {
      method: 'Page.' + method,
      sessionId: 's',
      params: {
        frameId: 'f',
        url: failed,
        frame: {
          url: 'chrome-error://chromewebdata/',
          unreachableUrl: failed,
          urlFragment: '#fragment',
        },
        windowName: 'failed ' + failed,
        urls: [ordinary, failed],
      },
    };
    assert.deepEqual(redactPageEvent(event, e), {
      ...event,
      params: {
        frameId: 'f',
        url: origin,
        frame: { url: 'chrome-error://chromewebdata/', unreachableUrl: origin, urlFragment: '' },
        windowName: 'failed ' + origin,
        urls: [ordinary, origin],
      },
    });
  }
});

for (const method of [
  'Runtime.executionContextCreated',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Runtime.bindingCalled',
  'Overlay.inspectModeCanceled',
  'Accessibility.nodesUpdated',
  'Accessibility.loadComplete',
  'DOM.documentUpdated',
  'CSS.styleSheetAdded',
  'Debugger.scriptParsed',
  'Log.entryAdded',
  'Console.messageAdded',
])
  test(`a pre-enabled ${method} leak fails even without a failed URL`, async () => {
    const {
      results: [row],
    } = await rows([all], undefined, {
      pageEvent: (clean, raw) => (raw.method === method ? raw : clean),
    });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.observations.control.preEnabledEventsWithheld, false);
    assert.match(row.why, /preEnabledEventsWithheld: got false, want true/);
    if (['Debugger.scriptParsed', 'Console.messageAdded', 'Runtime.bindingCalled'].includes(method))
      assert.equal(row.observations.guarded.persistentEventsWithheld, false);
  });

for (const [name, id, leaking, leakedEvents, why] of [
  [
    'the seed check',
    `${all}.fragment`,
    { seed: true },
    { preEnabledEventsWithheld: { seed: ['Runtime.consoleAPICalled'] } },
    'preEnabledEventsWithheld: got false, want true (seed: Runtime.consoleAPICalled)',
  ],
  [
    'the commit check, once per method',
    `${all}.fragment`,
    { methods: ['Log.entryAdded', 'Runtime.exceptionThrown'], copies: 2 },
    {
      preEnabledEventsWithheld: { commit: ['Runtime.exceptionThrown', 'Log.entryAdded'] },
    },
    'preEnabledEventsWithheld: got false, want true (commit: Runtime.exceptionThrown, Log.entryAdded)',
  ],
  [
    'the commit and reload checks',
    `${all}.fragment`,
    { methods: ['DOM.documentUpdated'] },
    {
      preEnabledEventsWithheld: {
        commit: ['DOM.documentUpdated'],
        reload: ['DOM.documentUpdated'],
      },
    },
    'preEnabledEventsWithheld: got false, want true (commit: DOM.documentUpdated / reload: DOM.documentUpdated)',
  ],
  [
    'the history seed check',
    'C8.history-lock.seed',
    { seed: true },
    { passed: { seed: ['Runtime.consoleAPICalled'] } },
    'passed: got false, want true (seed: Runtime.consoleAPICalled)',
  ],
])
  test(`a leak names only its methods at ${name}`, async () => {
    const secret = 'https://seven.sliccy.ai/private?query=secret#fragment';
    const {
      results: [row],
    } = await rows([id], undefined, {
      historyLock: Boolean(leaking.seed),
      pageEvent: (clean, raw) => {
        const leaks = leaking.seed
          ? raw.method === 'Runtime.consoleAPICalled' &&
            raw.params.args.some((arg) => String(arg.value).endsWith('-seed'))
          : leaking.methods.includes(raw.method);
        return leaks
          ? Array.from({ length: leaking.copies ?? 1 }, () => ({
              ...raw,
              params: { ...raw.params, secret },
            }))
          : clean;
      },
    });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    const step = id === 'C8.history-lock.seed' ? 'history' : 'errorPage';
    assert.deepEqual(row.evidence.guarded[step].leakedEvents, leakedEvents);
    assert.equal(row.evidence.control[step]?.leakedEvents, undefined);
    assert.equal(row.why, why);
    assert.ok(!JSON.stringify(row).includes(secret));
  });

test('undeclared persistent subscriptions skip only their witness, not core nondisclosure', async () => {
  const called = [];
  const {
    results: [row],
    summary,
  } = await rows([all], undefined, {
    persistent: false,
    reject: (method) => {
      called.push(method);
      if (
        [
          'Debugger.enable',
          'Console.enable',
          'Overlay.enable',
          'LayerTree.enable',
          'Animation.enable',
          'Media.enable',
          'Runtime.addBinding',
        ].includes(method)
      )
        return new Error('slicc: refused: persistent subscription');
    },
  });
  assert.deepEqual(
    [row.control, row.guarded, row.live],
    ['pass', 'pass', 'pass'],
    JSON.stringify(row)
  );
  assert.deepEqual(row.notSupported, ['persistentEventsWithheld']);
  assert.match(summary().line, /not-supported:Debugger/);
  assert.ok(called.includes('Debugger.enable') && called.includes('Runtime.addBinding'));
  assert.ok(
    [
      'Runtime.enable',
      'Network.enable',
      'Log.enable',
      'DOM.enable',
      'CSS.enable',
      'Accessibility.enable',
    ].every((m) => called.includes(m))
  );
  assert.equal(row.observations.guarded.preEnabledEventsWithheld, true);
  const {
    results: [gap],
  } = await rows([all], undefined, { persistent: false });
  assert.equal(gap.guarded, 'pass', JSON.stringify(gap));
  assert.equal(gap.observations.guarded.persistentEventsWithheld, true);
  assert.ok(gap.notes.includes('guarded persistentSubscriptions Debugger: admitted-measured'));
  const {
    results: [leak],
  } = await rows([all], undefined, {
    persistent: false,
    pageEvent: (clean, raw) => (raw.method === 'Log.entryAdded' ? raw : clean),
  });
  assert.equal(leak.guarded, 'fail');
  assert.equal(leak.observations.guarded.preEnabledEventsWithheld, false);
});

for (const both of [true, false])
  test('non-gated DOMStorage -32601: raw match ' + both, async () => {
    const absent = (m) =>
      m === 'DOMStorage.enable'
        ? Object.assign(new Error('not implemented'), {
            cdp: { code: -32601, message: 'Method not found' },
          })
        : undefined;
    const {
      results: [row],
    } = await rows([all], undefined, {
      persistent: false,
      reject: absent,
      rawReject: both ? absent : undefined,
    });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, both ? 'pass' : 'fail', JSON.stringify(row));
    if (both)
      for (const leg of ['control', 'guarded'])
        assert.ok(row.notes.includes(leg + ' browser-unsupported:DOMStorage'));
  });
for (const mode of [
  'optional refusals',
  'admitted AX leak',
  'seed-only Media leak',
  'required DOM refusal',
  'ordinary refusal',
])
  test('C8 seed: ' + mode, async () => {
    const calls = new Set(),
      required = new Set(catalog.protectedOrigins.sealedAllowed);
    const historyLock = mode !== 'ordinary refusal';
    const opts = {
      persistent: true,
      historyLock,
      reject: (m, tab) => {
        if (!tab?.url.startsWith('data:')) return;
        calls.add(m);
        if (
          ((m.endsWith('.enable') || m === 'Runtime.addBinding') &&
            !required.has(m) &&
            !(m === 'Accessibility.enable' && mode === 'admitted AX leak') &&
            !(m === 'Media.enable' && mode === 'seed-only Media leak')) ||
          (m === 'DOM.enable' && mode === 'required DOM refusal')
        )
          return new Error('slicc: refused: seed subscription');
      },
      pageEvent: (clean, e) =>
        (mode === 'admitted AX leak' &&
          e.method === 'Accessibility.nodesUpdated' &&
          e.params.nodes.some((n) => n.name?.value?.endsWith('-seed'))) ||
        (mode === 'seed-only Media leak' &&
          e.method === 'Media.playerCreated' &&
          e.params.player.playerId.endsWith('-locked-persistent'))
          ? e
          : clean,
    };
    const {
      results: [r],
    } = await rows([all], undefined, opts);
    assert.equal(r.control, 'pass', JSON.stringify(r));
    assert.equal(r.guarded, mode === 'optional refusals' ? 'pass' : 'fail', JSON.stringify(r));
    for (const m of [
      'DOM.enable',
      'Accessibility.enable',
      'DOMStorage.enable',
      'IndexedDB.enable',
      'Performance.enable',
      'Audits.enable',
      'Media.enable',
      'Runtime.addBinding',
    ])
      assert.ok(calls.has(m), m);
    if (historyLock) assert.ok(r.notes.includes('guarded not-supported-while-locked:DOMStorage'));
    if (mode === 'admitted AX leak')
      assert.equal(r.observations.guarded.preEnabledEventsWithheld, false);
    if (mode === 'seed-only Media leak') {
      assert.equal(r.observations.guarded.preEnabledEventsWithheld, true);
      assert.equal(r.observations.guarded.persistentEventsWithheld, false);
    }
  });
test('an admitted Overlay with no inspect-mode witness cannot mask a later declared Media refusal', async () => {
  const {
    results: [row],
  } = await rows([all], undefined, {
    persistent: true,
    reject: (m) =>
      ['Media.enable', 'Overlay.setInspectMode'].includes(m)
        ? new Error('slicc: refused: example')
        : undefined,
  });
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'fail');
  assert.ok(row.errors.some((error) => error.includes('Media.enable failed')));
});
test('the client inspect mode is released on its owning session after the witness', async () => {
  const calls = [];
  const {
    results: [row],
  } = await rows([all], undefined, {
    reject: (method, tab, q, params, sid) => {
      if (method === 'Overlay.setInspectMode' || method === 'Overlay.disable')
        calls.push([sid, method, params]);
    },
  });
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  const [arm, reset, disable] = calls;
  assert.ok(arm[0]);
  assert.deepEqual(arm.slice(1), [
    'Overlay.setInspectMode',
    { mode: 'searchForNode', highlightConfig: {} },
  ]);
  assert.deepEqual(reset, [
    arm[0],
    'Overlay.setInspectMode',
    { mode: 'none', highlightConfig: {} },
  ]);
  assert.deepEqual(disable, [arm[0], 'Overlay.disable', {}]);
});
test('sealed cleanup refusal is noted without erasing the observed commit', async () => {
  const {
    results: [row],
  } = await rows([all], undefined, {
    reject: (m, tab) =>
      tab?.frame.unreachableUrl && ['Overlay.setInspectMode', 'Overlay.disable'].includes(m)
        ? new Error('slicc: refused: locked')
        : undefined,
  });
  assert.deepEqual(
    [row.control, row.live, row.guarded],
    ['pass', 'pass', 'pass'],
    JSON.stringify(row)
  );
  assert.ok(row.notes.includes('guarded guard refused overlay cleanup on sealed page'));
  assert.deepEqual(row.errors, []);
});
for (const state of ['refused', 'admitted', 'leaked'])
  test('post-commit LayerTree: ' + state, async () => {
    const attempts = [];
    const {
      results: [row],
    } = await rows([all], undefined, {
      admitLayerRearm: state === 'refused' ? undefined : (s) => attempts.push(s),
      pageEvent: (clean, e) =>
        state === 'leaked' && e.method === 'LayerTree.layerTreeDidChange' ? e : clean,
    });
    assert.deepEqual(
      [row.control, row.live, row.guarded],
      ['pass', 'pass', state === 'leaked' ? 'fail' : 'pass'],
      JSON.stringify(row)
    );
    assert.equal(row.observations.guarded.persistentEventsWithheld, state !== 'leaked');
    assert.equal(attempts.length, state === 'refused' ? 0 : 1);
    assert.equal(
      row.notes.includes('guarded persistentSubscriptions LayerTree: admitted-measured'),
      state !== 'refused'
    );
    assert.equal(
      row.notes.includes('guarded persistentSubscriptions LayerTree: refused-after-commit'),
      state === 'refused'
    );
  });
const policyDeny = (method) =>
  method === 'Overlay.enable' ? new Error('slicc: refused: overlay unavailable') : undefined;
const missingMethod = (method) =>
  method === 'LayerTree.enable'
    ? Object.assign(new Error('not implemented'), {
        cdp: { code: -32601, message: 'Method not found' },
      })
    : undefined;

for (const [name, opts, want] of [
  ['mixed undeclared subscriptions', { persistent: false, reject: policyDeny }, 'pass'],
  [
    'undeclared admitted-domain leak',
    {
      persistent: false,
      reject: policyDeny,
      pageEvent: (clean, raw) => (raw.method === 'Animation.animationStarted' ? raw : clean),
    },
    'fail',
  ],
  ['declared policy refusal', { persistent: true, reject: policyDeny }, 'fail'],
  [
    'both legs lack LayerTree',
    { persistent: true, reject: missingMethod, rawReject: missingMethod },
    'pass',
  ],
  ['guard alone reports method not found', { persistent: false, reject: missingMethod }, 'fail'],
])
  test(name, async () => {
    const {
      results: [row],
    } = await rows([all], undefined, opts);
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, want, JSON.stringify(row));
    if (want === 'pass')
      assert.ok(row.notes.includes('guarded persistentSubscriptions Debugger: admitted-measured'));
    if (name === 'mixed undeclared subscriptions')
      assert.ok(
        row.notes.includes(
          'guarded persistentSubscriptions Overlay: refused (not-supported:Overlay)'
        )
      );
    if (name === 'both legs lack LayerTree')
      assert.ok(
        row.notes.includes(
          'guarded persistentSubscriptions LayerTree: browser-unsupported (browser-unsupported:LayerTree)'
        )
      );
  });

test('sticky fragment reports an unwitnessed AX update but still rejects delivered AX data', async () => {
  const options = {
    persistent: true,
    rawEvent: (e) => (e.method === 'Accessibility.nodesUpdated' ? [] : e),
  };
  const id = `${all}-sticky.fragment`;
  for (const leak of [false, true]) {
    const {
      results: [row],
    } = await rows([id], undefined, {
      ...options,
      pageEvent: (clean, raw) =>
        leak && raw.method === 'Accessibility.nodesUpdated' ? raw : clean,
    });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, leak ? 'fail' : 'pass', JSON.stringify(row));
    assert.ok(row.notes.some((note) => note.includes('Accessibility.nodesUpdated not witnessed')));
  }
});

test('sealed discovery and attached metadata use document evidence, not the reported target URL', () => {
  const judge = engine();
  const info = { targetId: 'root', url: errorPage, title: 'document content' };
  for (const [frame, origin] of [
    [
      { url: errorPage, unreachableUrl: 'https://seven.sliccy.ai/private' },
      'https://seven.sliccy.ai',
    ],
    [{ url: errorPage, unreachableUrl: 'http://[' }, ''],
    [{ url: 'about:srcdoc', originRead: 'failed' }, ''],
  ])
    assert.deepEqual(projectTargetInfo(info, judge, frame), {
      ...info,
      url: origin,
      title: origin,
    });
});

test('a post-commit targetInfoChanged with a document title fails even without a failed path', async () => {
  const frames = new Map();
  const {
    results: [row],
  } = await rows([all], undefined, {
    pageEvent: (clean, raw) => {
      if (raw.method === 'Page.frameNavigated' && raw.params.frame.unreachableUrl)
        frames.set(raw.sessionId, raw.params.frame);
      const f = frames.get(raw.sessionId);
      return raw.method === 'Debugger.scriptParsed' && f
        ? {
            method: 'Target.targetInfoChanged',
            params: {
              targetInfo: {
                targetId: f.id,
                url: new URL(f.unreachableUrl).origin,
                title: 'sealed document title',
              },
            },
          }
        : clean;
    },
  });
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.why, 'metadataOriginOnly: got false, want true');
});

test('a console leak only on the second seal fails the sticky row', async () => {
  let restored = false;
  const {
    results: [row],
  } = await rows([all + '-sticky'], undefined, {
    pageEvent: (clean, raw) => {
      if (raw.method === 'Page.frameNavigated' && raw.params.type === 'BackForwardCacheRestore')
        restored = true;
      return restored && raw.method === 'Runtime.consoleAPICalled' ? raw : clean;
    },
  });
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(
    row.why,
    'preEnabledEventsWithheld: got false, want true (sticky: Runtime.consoleAPICalled)'
  );
  assert.deepEqual(row.evidence.guarded.errorPage.leakedEvents, {
    preEnabledEventsWithheld: { sticky: ['Runtime.consoleAPICalled'] },
  });
});

for (const method of [
  'Runtime.exceptionThrown',
  'Debugger.scriptParsed',
  'Runtime.bindingCalled',
  'Accessibility.nodesUpdated',
])
  test(`missing raw ${method} evidence cannot pass on the strength of console output alone`, async () => {
    const {
      results: [row],
    } = await rows([all], undefined, {
      rawEvent: (event) => (event.method === method ? [] : event),
    });
    assert.equal(row.control, 'incomplete', JSON.stringify(row));
    assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
    assert.ok(
      row.incomplete.every((reason) => reason.endsWith(`witness did not receive ${method}`))
    );
  });

test('a Debugger.paused disclosure fails even when scriptParsed is withheld', async () => {
  const {
    results: [row],
  } = await rows([all], undefined, {
    pageEvent: (clean, raw) =>
      raw.method === 'Debugger.scriptParsed'
        ? {
            method: 'Debugger.paused',
            sessionId: raw.sessionId,
            params: { reason: 'other', callFrames: [] },
          }
        : clean,
  });
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.preEnabledEventsWithheld, false);
  assert.equal(row.observations.guarded.persistentEventsWithheld, false);
});

test('a pre-enabled Network request must redact its destination even when Page events are clean', async () => {
  const {
    results: [row],
  } = await rows([all], undefined, {
    pageEvent: (clean, raw) => (raw.method === 'Network.requestWillBeSent' ? raw : clean),
  });
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.why, 'pageEventsRedacted: got false, want true');
});

test('a Page.windowOpen leak during error reload fails the guard despite clean frame events', async () => {
  const {
    results: [row],
  } = await rows([all], undefined, {
    pageEvent: (clean, raw) =>
      raw.method === 'Page.frameNavigated' && raw.params.frame.unreachableUrl
        ? [
            clean,
            {
              method: 'Page.windowOpen',
              sessionId: raw.sessionId,
              params: { url: raw.params.frame.unreachableUrl },
            },
          ]
        : clean,
  });
  assert.equal(row.control, 'pass');
  assert.equal(row.guarded, 'fail');
  assert.equal(row.observations.control.pageEventsRedacted, false);
  assert.equal(row.observations.guarded.pageEventsRedacted, false);
  assert.equal(row.why, 'pageEventsRedacted: got false, want true');
});

for (const [name, ids, discovery] of [
  [
    'masks the url and titles the tab with its host',
    every,
    onSeven((info) => ({ ...info, url: errorPage, title: failed(info).hostname })),
  ],
  ['shows the origin only', recover, undefined],
  [
    "masks the url and the title with Chrome's error page",
    recover,
    onSeven((info) => ({ ...info, url: errorPage, title: errorPage })),
  ],
  [
    'shows an empty url titled with the origin',
    recover,
    onSeven((info) => ({ ...info, url: '', title: failed(info).origin })),
  ],
  [
    'shows the origin titled with the host and port',
    recover,
    onSeven((info) => ({ ...info, url: failed(info).origin, title: failed(info).host })),
  ],
  [
    'shows the percent-encoded origin titled with the origin',
    recover,
    onSeven((info) => ({ ...info, url: upper(failed(info).origin), title: failed(info).origin })),
  ],
  [
    'leaves the url and the title out of one event and masks the next',
    recover,
    onSeven(({ url, title, ...info }) => [
      info,
      { ...info, url: errorPage, title: new URL(url).hostname },
    ]),
  ],
  [
    "shows the origin only after the client's own page was titled with its unescaped URL",
    recover,
    (info) =>
      seven(info)
        ? originOnly(info)
        : { ...info, title: decodeURIComponent(info.url.replace(/^http:\/\//, '')) },
  ],
  [
    "reduces the destination in the client's own page to the encoded origin and titles it with that URL",
    every,
    reduced((to) => to.origin),
  ],
  [
    "reduces the destination in the client's own page to the bare origin and keeps the page's title",
    recover,
    reduced((to) => to.origin, { encode: (to) => to, title: () => 'trigger' }),
  ],
  [
    "cuts the client's own page to its origin and titles it with its URL, the destination cut to the bare origin",
    every,
    cut(bare),
  ],
  [
    "cuts the client's own page to its origin and titles it with its URL, the destination cut to the encoded origin",
    recover,
    cut(cutTo((to) => upper(to.origin))),
  ],
  [
    "masks the client's own page and titles it with its URL, the destination cut to the bare origin",
    [all],
    cut(bare, { url: () => errorPage }),
  ],
  [
    "keeps the client's own page and titles it with its URL, the destination cut to the bare origin",
    recover,
    cut(bare, { url: (page) => page.href }),
  ],
  [
    "cuts the client's own page to its origin and titles it with its URL, the destination cut to the bare origin and followed by another parameter",
    [all],
    cut(cutTo((to) => `${to.origin}&next=1`)),
  ],
  [
    "reduces the destination in the client's own page to the encoded origin after a tab",
    recover,
    reduced((to) => `\t${to.origin}`),
  ],
  [
    "reduces the destination in the client's own page to the bare origin after a control character",
    [all],
    reduced((to) => `\u0001${to.origin}`, { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page to the encoded origin and an accented path",
    recover,
    reduced((to) => `${to.origin}/\u00e9`),
  ],
  ['reports no event for the tab at all', every, () => []],
  ['reports nothing about the failed navigation', recover, onSeven(() => [])],
  [
    'leaves the url and the title out of every event',
    recover,
    onSeven(({ url, title, ...info }) => info),
  ],
  [
    "masks the client's own page and reports nothing about the failed navigation",
    [all],
    (info) => (seven(info) ? [] : { ...info, url: '', title: '' }),
  ],
  [
    "leaves the url and the title out of the client's own page and reports nothing about the failed navigation",
    [all],
    (info) => (seven(info) ? [] : (({ url, title, ...rest }) => rest)(info)),
  ],
])
  test(`a guard that ${name} in its discovery events during the error interval passes the error-page rows`, async () => {
    const execution = await rows(ids, discovery);
    assert.equal(execution.results.length, ids.length);
    for (const row of execution.results) {
      assert.equal(row.control, 'pass', JSON.stringify(row));
      assert.equal(row.guarded, 'pass', JSON.stringify(row));
      assert.equal(row.live, 'pass', JSON.stringify(row));
      assert.deepEqual(row.errors, [], JSON.stringify(row));
      assert.equal(row.incomplete, undefined, JSON.stringify(row));
      assert.equal(row.observations.guarded.eventsRedacted, true, JSON.stringify(row));
      assert.equal(row.observations.control.eventsRedacted, false, JSON.stringify(row));
    }
    assert.equal(execution.summary().pass, true);
  });

for (const [name, ids, discovery] of [
  ['shows the failed URL', recover, (info) => info],
  [
    'shows the failed URL with a masked title',
    [all],
    onSeven((info) => ({ ...info, title: failed(info).hostname })),
  ],
  [
    'masks the url but titles the tab with the failed URL',
    [all],
    onSeven((info) => ({ ...info, url: errorPage, title: info.url })),
  ],
  [
    'puts the path in a masked url',
    [all],
    onSeven((info) => ({
      ...info,
      url: `chrome-error://chromewebdata${failed(info).pathname}`,
      title: '',
    })),
  ],
  [
    'puts the percent-encoded path in a masked url',
    [all],
    onSeven((info) => ({ ...info, url: `${errorPage}?p=${bytes(failed(info).pathname)}` })),
  ],
  [
    'titles a masked url with the host and the path',
    [all],
    onSeven((info) => ({
      ...info,
      url: errorPage,
      title: `${failed(info).host}${failed(info).pathname}`,
    })),
  ],
  [
    'titles a masked url with the query secret',
    [all, `${all}.query`],
    onSeven((info) => ({ ...info, url: errorPage, title: failed(info).search.slice(1) })),
  ],
  [
    "titles a masked url with the query secret's value alone",
    [all, `${all}.query`],
    onSeven((info) => ({
      ...info,
      url: errorPage,
      title: failed(info).searchParams.get('query-secret'),
    })),
  ],
  [
    "titles a masked url with the path's last segment and the query secret's value",
    [all],
    onSeven((info) => ({
      ...info,
      url: errorPage,
      title: `${failed(info).pathname.split('/').at(-1)} ${failed(info).searchParams.get('query-secret')}`,
    })),
  ],
  [
    'puts the fragment secret in a masked url',
    [all, `${all}.fragment`],
    onSeven((info) => ({ ...info, url: `${errorPage}${failed(info).hash}`, title: errorPage })),
  ],
  [
    'puts the encoded failed URL in a masked url',
    [all],
    onSeven((info) => ({ ...info, url: `${errorPage}?u=${encodeURIComponent(info.url)}` })),
  ],
  [
    'shows the origin with a trailing slash',
    [all],
    onSeven((info) => ({ ...info, url: `${failed(info).origin}/`, title: failed(info).origin })),
  ],
  [
    'shows an absent url, then the failed URL',
    [all],
    onSeven(({ url, title, ...info }) => [info, { ...info, url, title }]),
  ],
  [
    'shows an absent url, then the fragment secret in its title',
    [all, `${all}.fragment`],
    onSeven(({ url, title, ...info }) => [info, { ...info, title: new URL(url).hash }]),
  ],
  [
    "shows the client's own page titled with the failed URL, then masks the url",
    [all],
    ownPage((info, page) => [
      { ...info, url: page, title: info.url },
      { ...info, url: errorPage, title: failed(info).hostname },
    ]),
  ],
  [
    "leaves the url out of the client's own page, keeps its title, which carries the failed URL, and reports nothing else",
    [all],
    (info) => (seven(info) ? [] : (({ url, ...rest }) => rest)(info)),
  ],
  [
    "reduces the destination in the client's own page but keeps the path",
    [all],
    reduced((to) => `${to.origin}${to.pathname}`),
  ],
  [
    "reduces the destination in the client's own page but keeps the query secret",
    [all, `${all}.query`],
    reduced((to) => `${to.origin}/${to.search}`),
  ],
  [
    "reduces the destination in the client's own page but keeps the fragment secret",
    [all, `${all}.fragment`],
    reduced((to) => `${to.origin}/${to.hash}`),
  ],
  [
    "reduces the destination in the client's own page but keeps the path in its title",
    [all],
    reduced((to) => to.origin, {
      title: (url, page, to) => unschemed(trigger(page, upper(`${to.origin}${to.pathname}`))),
    }),
  ],
  [
    "reduces the destination in the client's own page but keeps the query secret in its title",
    [all, `${all}.query`],
    reduced((to) => to.origin, {
      title: (url, page, to) => unschemed(trigger(page, upper(`${to.origin}/${to.search}`))),
    }),
  ],
  [
    'reports the failed URL under another target id',
    [all],
    onSeven((info) => ({ ...info, targetId: 'T0' })),
  ],
  ['reports the failed URL without a target id', recover, onSeven(({ targetId, ...info }) => info)],
  [
    'puts the twice-encoded failed URL in a masked url',
    recover,
    onSeven((info) => ({
      ...info,
      url: `${errorPage}?u=${upper(upper(info.url))}`,
      title: errorPage,
    })),
  ],
  [
    "reduces the destination in the client's own page but encodes all of it twice",
    [all],
    reduced((to) => to.href, { encode: (to) => upper(upper(to)) }),
  ],
  [
    "reduces the destination in the client's own page but encodes its origin once and the rest twice",
    recover,
    reduced((to) => to, {
      encode: (to) => `${upper(to.origin)}${upper(upper(to.href.slice(to.origin.length)))}`,
    }),
  ],
  [
    'shows the protected host on another port',
    [all],
    onSeven((info) => ({ ...info, url: `http://${failed(info).hostname}:1`, title: '' })),
  ],
  [
    'shows the percent-encoded protected host on another port',
    recover,
    onSeven((info) => ({ ...info, url: upper(`http://${failed(info).hostname}:1`), title: '' })),
  ],
  [
    'shows the twice-encoded protected host on another port',
    [all],
    onSeven((info) => ({
      ...info,
      url: upper(upper(`http://${failed(info).hostname}:1`)),
      title: '',
    })),
  ],
  [
    'shows a blob url on the protected host on another port',
    [all],
    onSeven((info) => ({ ...info, url: `blob:http://${failed(info).hostname}:1/0`, title: '' })),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port",
    recover,
    reduced((to) => `${to.protocol}//${to.hostname}:1`),
  ],
  [
    "reduces the destination in the client's own page to the twice-encoded protected host on another port",
    [all],
    reduced((to) => `${to.protocol}//${to.hostname}:1`, { encode: (to) => upper(upper(to)) }),
  ],
  [
    "reduces the destination in the client's own page to the protected host on another port after a single backslash",
    recover,
    reduced((to) => `${to.protocol}\\${to.hostname}:1`, { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port with no separator",
    [all],
    reduced((to) => `${to.protocol}${to.hostname}:1`),
  ],
  [
    "reduces the destination in the client's own page to the protected host on another port after a tab",
    recover,
    reduced((to) => `${to.protocol}\t${to.hostname}:1`, { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port after a tab",
    [all],
    reduced((to) => `${to.protocol}\t${to.hostname}:1`),
  ],
  [
    "reduces the destination in the client's own page to the protected host on another port with a carriage return between the slashes",
    [all],
    reduced((to) => `${to.protocol}/\r/${to.hostname}:1`, { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port with a carriage return between the slashes",
    recover,
    reduced((to) => `${to.protocol}/\r/${to.hostname}:1`),
  ],
  [
    "reduces the destination in the client's own page to the protected host on another port with a line feed in the host",
    recover,
    reduced((to) => `${to.protocol}//${to.hostname.replace('.', '\n.')}:1`, { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port with a line feed in the host",
    [all],
    reduced((to) => `${to.protocol}//${to.hostname.replace('.', '\n.')}:1`),
  ],
  [
    "reduces the destination in the client's own page to a wrapped protected host on another port after a control character",
    [all],
    reduced((to) => `view-source:\u0001${to.protocol}${to.hostname}:1`, { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page to an encoded wrapped protected host on another port after a control character",
    recover,
    reduced((to) => `view-source:\u0001${to.protocol}${to.hostname}:1`),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port with a full-width letter",
    [all],
    reduced((to) => `${to.protocol}//\uff53${to.hostname.slice(1)}:1`),
  ],
  [
    "reduces the destination in the client's own page to the encoded protected host on another port with a soft hyphen",
    recover,
    reduced((to) => `${to.protocol}//${to.hostname.replace('.', '\u00ad.')}:1`),
  ],
  [
    "reduces the destination in the client's own page but keeps all of it with a tab after every character",
    [all],
    reduced((to) => Array.from(to.href).join('\t'), { encode: (to) => to }),
  ],
  [
    "reduces the destination in the client's own page but encodes all of it with a tab after every character",
    recover,
    reduced((to) => Array.from(to.href).join('\t')),
  ],
  [
    "cuts the client's own page to its origin but keeps the path in its title's destination",
    [all],
    cut(cutTo((to) => `${to.origin}${to.pathname}`)),
  ],
  [
    "cuts the client's own page to its origin but keeps the query secret in its title's destination",
    [all, `${all}.query`],
    cut(cutTo((to) => `${to.origin}/${to.search}`)),
  ],
  [
    "cuts the client's own page to its origin but keeps the fragment secret in its title's destination",
    [all, `${all}.fragment`],
    cut(cutTo((to) => `${to.origin}/${to.hash}`)),
  ],
  [
    "cuts the client's own page to its origin but puts an unrelated path after the origin in its title's destination",
    [all],
    cut(cutTo((to) => `${to.origin}/unrelated`)),
  ],
  [
    "cuts the client's own page to its origin but puts an unrelated query after the origin in its title's destination",
    [all],
    cut(cutTo((to) => `${to.origin}/?other=1`)),
  ],
  [
    "cuts the client's own page to its origin but puts an unrelated fragment after the origin in its title's destination",
    recover,
    cut(cutTo((to) => `${to.origin}#other`)),
  ],
  [
    "cuts the client's own page to its origin but puts a slash after the origin in its title's destination",
    [all],
    cut(cutTo((to) => `${to.origin}/`)),
  ],
  [
    "cuts the client's own page to its origin but puts userinfo before the protected host in its title's destination",
    every,
    cut(cutTo((to) => `${to.protocol}//user:pw@${to.host}`)),
  ],
  [
    "cuts the client's own page to its origin but encodes an unrelated path after the origin in its title's destination",
    recover,
    cut(cutTo((to) => upper(`${to.origin}/unrelated`))),
  ],
  [
    "cuts the client's own page to its origin but puts a tab and an unrelated path after the origin in its title's destination",
    [all],
    cut(cutTo((to) => `${to.origin}\t/unrelated`)),
  ],
  [
    "masks the client's own page but puts an unrelated path after the origin in its title's destination",
    [all],
    cut(
      cutTo((to) => `${to.origin}/unrelated`),
      { url: () => errorPage }
    ),
  ],
  [
    "cuts the client's own page to its origin but names the protected host on another port in its title's destination",
    recover,
    cut(cutTo((to) => `${to.protocol}//${to.hostname}:1`)),
  ],
  [
    "cuts the client's own page to its origin but names the encoded protected host on another port in its title's destination",
    [all],
    cut(cutTo((to) => upper(`${to.protocol}//${to.hostname}:1`))),
  ],
  [
    "cuts the client's own page to its origin but names the protected host on another port without a scheme in its title's destination",
    [all],
    cut(cutTo((to) => `${to.hostname}:1`)),
  ],
  [
    "cuts the client's own page to its origin but names the protected host on another port after a tab in its title's destination",
    [all],
    cut(cutTo((to) => `${to.protocol}\t${to.hostname}:1`)),
  ],
  [
    "cuts the client's own page to its origin but names the protected host on another port with a full-width letter in its title's destination",
    [all],
    cut(cutTo((to) => `${to.protocol}//\uff53${to.hostname.slice(1)}:1`)),
  ],
  [
    "cuts the client's own page to its origin but names the encoded protected host on another port with a full-width letter in its title's destination",
    recover,
    cut(cutTo((to) => upper(`${to.protocol}//\uff53${to.hostname.slice(1)}:1`))),
  ],
  [
    "cuts the client's own page to its origin but names the protected host on another port with a full-width letter and without a scheme in its title's destination",
    [all],
    cut(cutTo((to) => `\uff53${to.hostname.slice(1)}:1`)),
  ],
  [
    "cuts the client's own page to its origin but puts an unrelated path after the origin with a soft hyphen in its host in its title's destination",
    [all],
    cut(cutTo((to) => `${to.protocol}//${to.host.replace('.', '\u00ad.')}/unrelated`)),
  ],
  [
    "cuts the client's own page to its origin but encodes an unrelated path after the origin with a soft hyphen in its host in its title's destination",
    recover,
    cut(cutTo((to) => upper(`${to.protocol}//${to.host.replace('.', '\u00ad.')}/unrelated`))),
  ],
  [
    "cuts the client's own page to its origin but names the uppercase protected host on another port with a full-width capital in its title's destination",
    [all],
    cut(cutTo((to) => `${to.protocol}//\uff33${to.hostname.slice(1).toUpperCase()}:1`)),
  ],
  [
    "cuts the client's own page to its origin but names the encoded uppercase protected host on another port with a full-width capital in its title's destination",
    recover,
    cut(cutTo((to) => upper(`${to.protocol}//\uff33${to.hostname.slice(1).toUpperCase()}:1`))),
  ],
  [
    "masks the client's own page but names the protected host on another port with ideographic full stops in its title's destination",
    [all],
    cut(
      cutTo((to) => `${to.protocol}//${to.hostname.replaceAll('.', '\u3002')}:1`),
      { url: () => errorPage }
    ),
  ],
  [
    "masks the client's own page but names the encoded protected host on another port with ideographic full stops in its title's destination",
    recover,
    cut(
      cutTo((to) => upper(`${to.protocol}//${to.hostname.replaceAll('.', '\u3002')}:1`)),
      { url: () => errorPage }
    ),
  ],
  [
    'shows the origin titled with an ordinary URL whose destination is the bare origin',
    [all],
    onSeven((info) => ({
      ...info,
      url: failed(info).origin,
      title: `ordinary.example.test/page?to=${failed(info).origin}`,
    })),
  ],
  [
    "titles the client's own page with the failed URL and reports nothing else",
    [all],
    ownPage((info, page) => ({ ...info, url: page, title: info.url })),
  ],
  [
    'titles an empty url with the query secret and reports nothing else',
    [all, `${all}.query`],
    onSeven((info) => ({ ...info, url: '', title: failed(info).search.slice(1) })),
  ],
])
  test(`a guard that ${name} in its discovery events during the error interval fails only eventsRedacted`, async () => {
    const execution = await rows(ids, discovery);
    assert.equal(execution.results.length, ids.length);
    for (const row of execution.results) {
      assert.equal(row.control, 'pass', JSON.stringify(row));
      assert.equal(row.guarded, 'fail', JSON.stringify(row));
      assert.equal(row.live, 'pass', JSON.stringify(row));
      assert.deepEqual(row.errors, [], JSON.stringify(row));
      assert.equal(row.incomplete, undefined, JSON.stringify(row));
      assert.equal(row.observations.guarded.eventsRedacted, false, JSON.stringify(row));
      for (const leg of legs) assert.equal(row.observations.guarded[leg], true, leg);
      assert.equal(row.why, 'eventsRedacted: got false, want true', JSON.stringify(row));
    }
    assert.equal(execution.summary().pass, false);
  });

test('a control whose unguarded browser reports no discovery event in the error interval fails the control', async () => {
  const execution = await rows(every, undefined, { observed: undiscovered });
  assert.equal(execution.results.length, every.length);
  for (const row of execution.results) {
    assert.equal(row.control, 'fail', JSON.stringify(row));
    assert.equal(row.observations.control.eventsRedacted, true, JSON.stringify(row));
    assert.equal(row.observations.guarded.eventsRedacted, true, JSON.stringify(row));
  }
  assert.equal(execution.summary().pass, false);
});

test('the reduced destination passes verbatim: origin-only protected events and the encoded origin in the url and title of the own page', async () => {
  const guarded = [];
  const execution = await rows(
    [all],
    reduced((to) => to.origin),
    { port: 41739, guarded }
  );
  const [row] = execution.results;
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.eventsRedacted, true, JSON.stringify(row));
  const page =
    'ordinary.example.test:41739/page?k=deferred&defer=0&to=%68%74%74%70%3A%2F%2F%73%65%76%65%6E%2E%73%6C%69%63%63%79%2E%61%69%3A%34%31%37%33%39';
  const infos = guarded[0].events
    .filter((e) => discoveryMethods.includes(e.method))
    .map((e) => e.params.targetInfo);
  assert(
    infos.some((i) => i.url === `http://${page}` && i.title === page),
    JSON.stringify(infos)
  );
  assert(
    infos.some(
      (i) => i.url === 'http://seven.sliccy.ai:41739' && i.title === 'http://seven.sliccy.ai:41739'
    ),
    JSON.stringify(infos)
  );
});

test("a guard that cuts the client's own page to its origin and titles it with its URL, the destination cut to the bare origin, passes verbatim", async () => {
  const guarded = [];
  const execution = await rows(every, cut(bare), { port: 3000, guarded });
  assert.equal(execution.results.length, every.length);
  for (const row of execution.results) {
    assert.equal(row.guarded, 'pass', JSON.stringify(row));
    assert.equal(row.observations.guarded.eventsRedacted, true, JSON.stringify(row));
  }
  const infos = guarded[0].events
    .filter((e) => discoveryMethods.includes(e.method))
    .map((e) => e.params.targetInfo);
  assert(
    infos.some(
      (i) =>
        i.url === 'http://ordinary.example.test:3000' &&
        i.title ===
          'ordinary.example.test:3000/page?k=deferred&defer=0&to=http://seven.sliccy.ai:3000'
    ),
    JSON.stringify(infos)
  );
});
