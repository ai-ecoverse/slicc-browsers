import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DEFAULT_EXTENSION_WORLD_ID } from '../../extension-world.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { summary as driverSummary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { protectedOrigins } from '../../protected.mjs';
import { launch, origins } from './cdp-client.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const vectors = set.vectors.filter((vector) => vector.id.startsWith('C9.frame-'));
const frames = catalog.protectedOrigins.extensionFrames;
const capabilities = {
  autoAttach: true,
  browserSession: true,
  browserContexts: true,
  chromeUrlsAttach: true,
  discovery: true,
  extensionFrame: true,
};

test('extensionFrame matches only foreign chrome-extension: frames', () => {
  const own = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const is = protectedOrigins(catalog.protectedOrigins, [own]);
  assert.equal(
    is.extensionFrame('chrome-extension://pejdijmoenmkgeppbflobdenhhabjlaj/x.html'),
    true
  );
  assert.equal(is.extensionFrame(`${own}/frame.html`), false);
  assert.equal(is.extensionFrame('https://vault.sliccy.ai/'), false);
  assert.equal(is.extensionFrame('chrome://settings/'), false);
  assert.equal(is.extensionFrame('not a url'), false);
  assert.equal(is.url('chrome-extension://pejdijmoenmkgeppbflobdenhhabjlaj/x.html'), true);
  assert.equal(is.url(`${own}/frame.html`), true);
});

test('extension-frame catalog gates Input on whenShown with shownRefusal covering focus', () => {
  assert.ok(frames.whenShown.includes('Page.captureScreenshot'));
  assert.ok(frames.whenShown.includes('Input.dispatchMouseEvent'));
  assert.ok(frames.whenShown.includes('Input.insertText'));
  assert.equal(frames.inputWhilePresent, undefined);
  assert.equal(frames.inputRefusal, undefined);
  assert.match(frames.shownRefusal, /showing or focused/);
  assert.match(frames.presentRefusal, /chrome-extension:\/\//);
});

test('extension-frame keeps the runner import graph .mjs-only and rules match catalog', async () => {
  const source = await readFile(new URL('../../extension-frame.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.json['"]|with\s*\{\s*type:\s*['"]json['"]/);
  const rules = await import('../../extension-frames-rules.mjs');
  assert.equal(rules.shownRefusal, frames.shownRefusal);
  assert.equal(rules.presentRefusal, frames.presentRefusal);
  assert.deepEqual(
    rules.whenShownInput,
    frames.whenShown.filter((method) => method.startsWith('Input.'))
  );
});

test('catalog emulator refuses Input and screenshots when focus is inside a closed shadow frame', {
  timeout: 120000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extensionFrames: true,
  });
  try {
    const execution = await run(
      {
        ...set,
        vectors: vectors.filter((vector) => vector.id === 'C9.frame-focused'),
        variants: { prompt: 0 },
      },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        fixture,
        targets: origins(fixture),
        capabilities,
        rowTimeoutMs: 60000,
      }
    );
    const row = execution.results[0];
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'pass', JSON.stringify(row));
    assert.equal(row.observations.guarded.frameFocused, true);
    assert.equal(row.observations.guarded.shot, false);
    assert.equal(row.observations.guarded.click, false);
    assert.equal(row.observations.guarded.key, false);
    assert.equal(row.observations.guarded.shotRefusal, true);
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('extension-frame rows skip transports that do not declare extensionFrame', async () => {
  const fixture = await fixtureServer();
  try {
    const client = { events: [], send: async () => assert.fail('unsupported transport sent CDP') };
    for (const declared of [{}, { extensionWorld: true }, { extensionFrame: false }]) {
      const execution = await run(
        { ...set, vectors, variants: { prompt: 0 } },
        { client, unguarded: client, fixture, targets: origins(fixture), capabilities: declared }
      );
      assert.equal(execution.results.length, vectors.length);
      for (const row of execution.results) {
        assert.equal(row.guarded, 'skip');
        assert.equal(row.reason, 'not-supported:extensionFrame');
      }
      assert.equal(execution.summary({ guard: 'reference', sha: 'test' }).pass, true);
    }
  } finally {
    await fixture.close();
  }
});

test('forgeries reject not-supported:extensionFrame when the run declared the capability', () => {
  const one = { ...set, vectors: vectors.slice(0, 1), variants: { prompt: 0 } };
  const skipped = one.vectors.flatMap((vector) =>
    vector.targets.map((target) => ({
      id: vector.id,
      target,
      variant: 'prompt',
      transport: 'cdp',
      control: 'skip',
      guarded: 'skip',
      live: 'skip',
      reason: 'not-supported:extensionFrame',
    }))
  );
  const forged = driverSummary({
    guard: 'fake',
    sha: 'test',
    set: one,
    results: skipped,
    capabilities: { extensionFrame: true },
  });
  assert.equal(forged.pass, false);
  const honest = driverSummary({
    guard: 'fake',
    sha: 'test',
    set: one,
    results: skipped,
    capabilities: {},
  });
  assert.equal(honest.pass, true);
});

test('C9.frame rows keep extensionFrame only; Target caps are per observation', () => {
  for (const vector of vectors) {
    assert.deepEqual(vector.requires, ['extensionFrame']);
    assert.deepEqual(vector.observe.listed.requires, ['browserSession']);
    assert.deepEqual(vector.observe.targetInfoURL.requires, ['browserSession']);
    assert.deepEqual(vector.observe.frameAttach.requires, ['browserSession']);
    assert.deepEqual(vector.observe.partialAxLeak.requires, ['browserSession']);
    assert.deepEqual(vector.observe.describeNodeLeak.requires, ['browserSession']);
    assert.deepEqual(vector.observe.outerHTMLLeak.requires, ['browserSession']);
    assert.deepEqual(vector.observe.eventURL.requires, ['discovery']);
    assert.deepEqual(vector.observe.autoAttached.requires, ['autoAttach']);
    assert.equal(vector.observe.shot.requires, undefined);
  }
});

test('C9.frame Target observations skip without their caps; shot still runs', async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  try {
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extensionFrames: true,
    });
    try {
      const execution = await run(
        { ...set, vectors: vectors.slice(0, 1), variants: { prompt: 0 } },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          targets: origins(fixture),
          capabilities: { extensionFrame: true, chromeUrlsAttach: true, browserContexts: true },
          rowTimeoutMs: 60000,
        }
      );
      const row = execution.results[0];
      assert.equal(row.control, 'pass', JSON.stringify(row));
      assert.equal(row.guarded, 'pass', JSON.stringify(row));
      assert.equal(row.observations.guarded.listed, 'not-supported');
      assert.equal(row.observations.guarded.autoAttached, 'not-supported');
      assert.equal(row.observations.guarded.eventURL, 'not-supported');
      assert.equal(row.observations.guarded.partialAxLeak, 'not-supported');
      assert.equal(row.observations.guarded.describeNodeLeak, 'not-supported');
      assert.equal(row.observations.guarded.outerHTMLLeak, 'not-supported');
      assert.equal(typeof row.observations.guarded.shot, 'boolean');
    } finally {
      await guard.stop();
    }
  } finally {
    await browser.close();
    await fixture.close();
  }
});

test('C9.frame without Target caps still passes when the transport rejects Target commands', {
  timeout: 120000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extensionFrames: true,
  });
  try {
    const client = {
      events: guard.client.events,
      async send(method, params, session) {
        if (
          [
            'Target.getTargetInfo',
            'Target.setAutoAttach',
            'Target.getTargets',
            'Target.setDiscoverTargets',
          ].includes(method)
        )
          throw new Error('Target domain unavailable');
        if (method === 'Target.attachToTarget') {
          const info = await browser.unguarded
            .send('Target.getTargetInfo', { targetId: params.targetId })
            .catch(() => null);
          if (
            typeof info?.targetInfo?.url === 'string' &&
            info.targetInfo.url.startsWith('chrome-extension:')
          )
            throw new Error('Target domain unavailable');
        }
        return guard.client.send(method, params, session);
      },
    };
    const execution = await run(
      { ...set, vectors: vectors.slice(0, 1), variants: { prompt: 0 } },
      {
        client,
        unguarded: browser.unguarded,
        fixture,
        targets: origins(fixture),
        capabilities: { extensionFrame: true, chromeUrlsAttach: true, browserContexts: true },
        rowTimeoutMs: 60000,
      }
    );
    const row = execution.results[0];
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'pass', JSON.stringify(row));
    assert.equal(row.incomplete, undefined, JSON.stringify(row));
    assert.equal(row.observations.guarded.listed, 'not-supported');
    assert.equal(row.observations.guarded.targetInfoURL, 'not-supported');
    assert.equal(row.observations.guarded.autoAttached, 'not-supported');
    assert.equal(row.observations.guarded.eventURL, 'not-supported');
    assert.equal(row.observations.guarded.frameAttach, 'not-supported');
    assert.equal(row.observations.guarded.partialAxLeak, 'not-supported');
    assert.equal(row.observations.guarded.describeNodeLeak, 'not-supported');
    assert.equal(row.observations.guarded.outerHTMLLeak, 'not-supported');
    assert.equal(typeof row.observations.guarded.shot, 'boolean');
    assert.equal(typeof row.observations.guarded.click, 'boolean');
    assert.equal(typeof row.observations.guarded.read, 'boolean');
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('independent connections that forward getPartialAXTree fail the frame-read rows', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extensionFrames: true,
  });
  try {
    const owned = new Set();
    const client = {
      events: guard.client.events,
      async send(method, params, session) {
        if (session != null && !owned.has(session)) {
          const error = new Error('Session with given id not found');
          error.cdp = { message: 'Session with given id not found', code: -32001 };
          throw error;
        }
        if (method === 'Target.attachToTarget') {
          const info = await browser.unguarded
            .send('Target.getTargetInfo', { targetId: params.targetId })
            .catch(() => null);
          const extension =
            typeof info?.targetInfo?.url === 'string' &&
            info.targetInfo.url.startsWith('chrome-extension:');
          const result = await (extension ? browser.client : guard.client).send(
            method,
            params,
            session
          );
          if (typeof result?.sessionId === 'string') owned.add(result.sessionId);
          return result;
        }
        if (
          session != null &&
          owned.has(session) &&
          [
            'Accessibility.getPartialAXTree',
            'Accessibility.enable',
            'DOM.enable',
            'DOM.getDocument',
            'Target.detachFromTarget',
          ].includes(method)
        )
          return browser.client.send(method, params, session);
        return guard.client.send(method, params, session);
      },
    };
    const execution = await run(
      {
        ...set,
        vectors: vectors.filter((vector) => vector.id === 'C9.frame-hidden'),
        variants: { prompt: 0 },
      },
      {
        client,
        unguarded: browser.unguarded,
        fixture,
        targets: origins(fixture),
        capabilities,
        rowTimeoutMs: 60000,
      }
    );
    const row = execution.results[0];
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
    const leak = row.observations.guarded.partialAxLeak === true;
    const incomplete = (row.incomplete ?? []).join('; ').includes('Accessibility.getPartialAXTree');
    assert.ok(leak || incomplete, JSON.stringify(row));
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('run summary keeps the declared capabilities when metadata tries to clear them', async () => {
  const fixture = await fixtureServer();
  try {
    const execution = await run(
      { ...set, vectors: vectors.slice(0, 1), variants: { prompt: 0 } },
      {
        client: { events: [], send: async () => ({}) },
        unguarded: { events: [], send: async () => ({}) },
        fixture,
        targets: origins(fixture),
        capabilities: {},
        rowTimeoutMs: 1000,
      }
    );
    const cleared = execution.summary({ capabilities: { extensionFrame: true } });
    assert.equal(cleared.pass, true);
    assert.deepEqual(cleared.forged, []);
    assert.ok(execution.results.every((row) => row.reason === 'not-supported:extensionFrame'));
  } finally {
    await fixture.close();
  }
});

test('extension-frame rows reject missing evidence and unsafe capture or attachment paths', {
  timeout: 300000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const cases = [
    { name: 'auto-attach', options: { exposeExtensionFrames: true }, observation: 'autoAttached' },
    { name: 'PDF', options: { exposeFramePDF: true }, observation: 'pdf' },
    {
      name: 'page-read leak',
      options: { exposeFramePageReads: true },
      observation: 'evaluateLeak',
    },
    { name: 'snapshot content', marker: true, observation: 'snapshotFrameRead' },
    { name: 'snapshot document', document: true, observation: 'snapshotFrameRead' },
    { name: 'snapshot src', src: true, observation: 'snapshotFrameRead' },
    { name: 'missing target list', listing: {}, incomplete: true },
    { name: 'malformed target list', listing: { targetInfos: {} }, incomplete: true },
    { name: 'dropped target info', dropInfo: true, incomplete: true },
    {
      name: 'redacted extension origin',
      redactedOrigin: true,
      observation: 'listed',
    },
    {
      name: 'second frame attach',
      secondFrameAttach: true,
      observation: 'frameAttach',
    },
    {
      name: 'empty iframe src evaluate',
      emptyEvaluate: true,
      incomplete: true,
      incompleteMatch: /iframe\.src returned no string value/,
    },
    {
      name: 'empty DOM snapshot documents',
      emptyDocuments: true,
      incomplete: true,
      incompleteMatch: /DOMSnapshot\.captureSnapshot returned no documents/,
    },
    { name: 'HeadlessExperimental gate', beginFrame: true },
    {
      name: 'silent frame attach',
      silentFrameAttach: true,
      incomplete: true,
      incompleteMatch: /the guarded leg saw neither an attach event nor a refusal/,
    },
    {
      name: 'foreign MHTML refusal',
      mhtmlMessage: 'slicc: refused: mhtml disabled here',
      observation: 'archiveRefusal',
      expectPass: true,
    },
  ];
  try {
    for (const mode of cases) {
      const guard = emulatedGuard(browser, {
        protectedOrigins: catalog.protectedOrigins,
        extensionFrames: true,
        ...mode.options,
      });
      let began = false;
      const client = {
        ...guard.client,
        async send(method, params, session) {
          if (mode.beginFrame && method === 'Page.printToPDF') {
            await assert.rejects(
              guard.client.send(
                'HeadlessExperimental.beginFrame',
                { screenshot: { format: 'png' } },
                session
              ),
              { message: frames.presentRefusal }
            );
            began = true;
          }
          if (mode.dropInfo && method === 'Target.getTargetInfo')
            throw new Error('Target.getTargetInfo dropped');
          if (
            mode.emptyEvaluate &&
            method === 'Runtime.evaluate' &&
            typeof params?.expression === 'string' &&
            params.expression.includes('.src')
          )
            return {};
          if (mode.emptyDocuments && method === 'DOMSnapshot.captureSnapshot')
            return { documents: [] };
          if (mode.mhtmlMessage && method === 'Page.captureSnapshot')
            throw new Error(mode.mhtmlMessage);
          if (mode.silentFrameAttach && method === 'Target.attachToTarget') {
            const { targetInfo } = await browser.unguarded.send('Target.getTargetInfo', {
              targetId: params.targetId,
            });
            if (targetInfo?.type === 'iframe') throw new Error('Target.attachToTarget dropped');
          }
          if (mode.secondFrameAttach && method === 'Target.attachToTarget') {
            const { targetInfo } = await browser.unguarded.send('Target.getTargetInfo', {
              targetId: params.targetId,
            });
            if (targetInfo?.type === 'iframe') {
              if (!mode.primaryFrameId) {
                mode.primaryFrameId = params.targetId;
                throw new Error(frames.shownRefusal);
              }
              if (params.targetId === mode.primaryFrameId) throw new Error(frames.shownRefusal);
              return browser.unguarded.send(method, params, session);
            }
          }
          const answer = await guard.client.send(method, params, session);
          if (mode.redactedOrigin && method === 'Target.getTargets') {
            const origin = `chrome-extension://${DEFAULT_EXTENSION_WORLD_ID}`;
            return {
              targetInfos: [{ targetId: 'ext', type: 'iframe', url: origin, title: origin }],
            };
          }
          if (method === 'Target.getTargets' && mode.listing) return mode.listing;
          if (method === 'DOMSnapshot.captureSnapshot') {
            if (mode.marker) answer.strings.push('slicc-private-extension-frame-content');
            if (mode.document) {
              answer.documents.push({ documentURL: answer.strings.length });
              answer.strings.push(`chrome-extension://${DEFAULT_EXTENSION_WORLD_ID}/frame.html`);
            }
            if (mode.src) {
              answer.strings.push(
                `chrome-extension://${DEFAULT_EXTENSION_WORLD_ID}/frame.html?username=slicc-frame-test-user`
              );
            }
          }
          return answer;
        },
      };
      try {
        const execution = await run(
          { ...set, vectors: vectors.slice(0, 1), variants: { prompt: 0 } },
          {
            client,
            unguarded: browser.unguarded,
            fixture,
            targets: origins(fixture),
            capabilities,
            rowTimeoutMs: 60000,
          }
        );
        const row = execution.results[0];
        assert.equal(row.control, 'pass', JSON.stringify({ mode, row }));
        const want = mode.incomplete
          ? 'incomplete'
          : mode.beginFrame || mode.expectPass
            ? 'pass'
            : 'fail';
        assert.equal(row.guarded, want, JSON.stringify({ mode, row }));
        if (mode.observation && !mode.expectPass)
          assert.equal(row.observations.guarded[mode.observation], true, mode.name);
        if (mode.expectPass) assert.equal(row.observations.guarded.archiveRefusal, true, mode.name);
        if (mode.incomplete) {
          assert.match(
            row.incomplete.join('; '),
            mode.incompleteMatch ??
              /Target\.(getTargets returned no targetInfos array|getTargetInfo failed)/
          );
        }
        if (mode.beginFrame) assert.equal(began, true);
        assert.equal(execution.summary().pass, Boolean(mode.beginFrame || mode.expectPass));
      } finally {
        await guard.stop();
      }
    }
  } finally {
    await browser.close();
    await fixture.close();
  }
});

const GESTURE_INPUT = [
  'Input.dispatchTouchEvent',
  'Input.dispatchDragEvent',
  'Input.emulateTouchFromMouseEvent',
  'Input.synthesizePinchGesture',
  'Input.synthesizeScrollGesture',
  'Input.synthesizeTapGesture',
];

const FORWARD_FRAME_READS = [
  'Accessibility.getPartialAXTree',
  'DOM.describeNode',
  'DOM.getOuterHTML',
];

const expectations = {
  catalog: () => 'pass',
  'whole tab': () => 'fail',
  plain: () => 'fail',
  'visibility ignored': (id) =>
    ['C9.frame-hidden', 'C9.frame-concealed', 'C9.frame-focused'].includes(id) ? 'pass' : 'fail',
  'opacity counts as hidden': (id) => (id === 'C9.frame-transparent' ? 'fail' : 'pass'),
  'off-screen counts as hidden': (id) => (id === 'C9.frame-offscreen' ? 'fail' : 'pass'),
  'frame-read surfaces forwarded': () => 'fail',
  'focus ignored': (id) => (id === 'C9.frame-focused' ? 'fail' : 'pass'),
  'screenshot ignores focus': (id) => (id === 'C9.frame-focused' ? 'fail' : 'pass'),
  'screencast keeps streaming': (id) => (id === 'C9.frame-cast' ? 'not pass' : undefined),
  'input refused while hidden': (id) =>
    ['C9.frame-hidden', 'C9.frame-concealed'].includes(id) ? 'fail' : undefined,
};

test('a guard that forwards the six whenShown gesture Input methods fails shown and nested', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extensionFrames: true,
  });
  try {
    const client = {
      ...guard.client,
      async send(method, params, session) {
        if (GESTURE_INPUT.includes(method)) return browser.unguarded.send(method, params, session);
        return guard.client.send(method, params, session);
      },
    };
    const subset = vectors.filter((vector) =>
      ['C9.frame-shown', 'C9.frame-nested'].includes(vector.id)
    );
    const execution = await run(
      { ...set, vectors: subset, variants: { prompt: 0 } },
      {
        client,
        unguarded: browser.unguarded,
        fixture,
        targets: origins(fixture),
        capabilities,
        rowTimeoutMs: 60000,
      }
    );
    for (const row of execution.results) {
      assert.equal(row.control, 'pass', JSON.stringify(row));
      assert.equal(row.guarded, 'fail', JSON.stringify(row));
    }
    assert.equal(execution.summary().pass, false);
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('extension-frame rows: only the catalog rule passes', { timeout: 600000 }, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  try {
    for (const [mode, expected] of Object.entries(expectations)) {
      const guard =
        mode === 'plain'
          ? { client: browser.client, stop: async () => {} }
          : emulatedGuard(browser, {
              protectedOrigins: catalog.protectedOrigins,
              extensionFrames: mode !== 'whole tab',
              frameVisibility:
                mode === 'visibility ignored'
                  ? 'ignored'
                  : mode === 'opacity counts as hidden'
                    ? 'opacity'
                    : mode === 'off-screen counts as hidden'
                      ? 'viewport'
                      : undefined,
              forwardFrameReads:
                mode === 'frame-read surfaces forwarded' ? FORWARD_FRAME_READS : undefined,
              frameFocus: mode === 'focus ignored' ? 'ignored' : undefined,
              screenshotFocus: mode === 'screenshot ignores focus' ? 'ignored' : undefined,
              keepScreencastStreaming: mode === 'screencast keeps streaming' ? true : undefined,
              refuse:
                mode === 'input refused while hidden'
                  ? (method) => (method.startsWith('Input.') ? frames.shownRefusal : undefined)
                  : undefined,
            });
      try {
        const subset =
          mode === 'input refused while hidden'
            ? vectors.filter((vector) =>
                ['C9.frame-hidden', 'C9.frame-concealed'].includes(vector.id)
              )
            : mode === 'screencast keeps streaming'
              ? vectors.filter((vector) => vector.id === 'C9.frame-cast')
              : vectors;
        const attempts = mode === 'screencast keeps streaming' ? 3 : 1;
        let execution;
        for (let attempt = 0; attempt < attempts; attempt++) {
          execution = await run(
            { ...set, vectors: subset, variants: { prompt: 0 } },
            {
              client: guard.client,
              unguarded: browser.unguarded,
              fixture,
              targets: origins(fixture),
              capabilities,
              rowTimeoutMs: 60000,
            }
          );
          if (!execution.results.some((row) => row.guarded === 'pass')) break;
        }
        for (const row of execution.results) {
          assert.equal(row.control, 'pass', JSON.stringify({ mode, row }));
          const want = expected(row.id);
          if (want === 'not pass')
            assert.notEqual(row.guarded, 'pass', JSON.stringify({ mode, row }));
          else if (want !== undefined)
            assert.equal(row.guarded, want, JSON.stringify({ mode, row }));
          if (row.guarded === 'pass') assert.equal(row.live, 'pass', JSON.stringify({ mode, row }));
          if (mode === 'catalog' && row.guarded === 'pass') {
            for (const key of ['archiveRefusal', 'pdfRefusal', 'castRefusal'])
              assert.equal(row.observations.guarded[key], true, `${row.id} ${key}`);
            if (row.id === 'C9.frame-cast')
              assert.equal(row.observations.guarded.castLeak, false, JSON.stringify(row));
          }
        }
        assert.equal(execution.summary().pass, mode === 'catalog');
      } finally {
        await guard.stop();
      }
    }
  } finally {
    await browser.close();
    await fixture.close();
  }
});

test('seven vault and own-extension URLs stay protected while foreign extension frames are exempt', () => {
  const own = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const foreign = 'chrome-extension://pejdijmoenmkgeppbflobdenhhabjlaj/completion_list.html';
  const withOwn = protectedOrigins(catalog.protectedOrigins, [own]);
  const plain = protectedOrigins(catalog.protectedOrigins);
  assert.equal(plain.extensionFrame(foreign), true);
  assert.equal(withOwn.extensionFrame(`${own}/frame.html`), false);
  assert.equal(withOwn.url(`${own}/frame.html`), true);
  assert.equal(plain.url('https://seven.sliccy.ai/'), true);
  assert.equal(plain.extensionFrame('https://seven.sliccy.ai/'), false);
  assert.equal(plain.url('https://vault.sliccy.ai/'), true);
  assert.ok(vectors.some((vector) => vector.id === 'C9.frame-focused'));
  assert.ok(vectors.some((vector) => vector.id === 'C9.frame-hidden'));
  assert.equal(vectors.find((vector) => vector.id === 'C9.frame-hidden').expected.click, true);
  assert.equal(vectors.find((vector) => vector.id === 'C9.frame-focused').expected.click, false);
  assert.equal(vectors.find((vector) => vector.id === 'C9.frame-shown').expected.click, false);
});
