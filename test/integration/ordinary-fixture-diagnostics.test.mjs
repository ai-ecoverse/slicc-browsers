import assert from 'node:assert/strict';
import test from 'node:test';
import { ordinaryFixturePage } from '../../observer-target.mjs';

const url = 'https://ordinary.example.test/blank?n=private-fixture-tag',
  context = 'private-actor-context',
  targetId = 'private-created-target',
  named = { type: 'page', targetId, browserContextId: context, url },
  extra = { ...named, targetId: 'private-other-target', title: 'private-title' };

async function exercise({
  records = [named],
  intercept = () => undefined,
  served = true,
  ...options
} = {}) {
  const marks = [],
    calls = [];
  let loaderId = 'private-first-loader';
  const endpoint = (side) => ({
    events: [],
    async send(method, params, session) {
      calls.push({ side, method, params, session });
      const changed = intercept(side, method, params, session, calls);
      if (changed !== undefined) return changed;
      switch (method) {
        case 'Target.createTarget':
          return { targetId };
        case 'Target.getTargets':
          return { targetInfos: records };
        case 'Target.getTargetInfo':
          return { targetInfo: named };
        case 'Target.attachToTarget':
          return { sessionId: side + '-private-session' };
        case 'Runtime.evaluate':
          return { result: { value: true } };
        case 'Page.getFrameTree':
          return {
            frameTree: {
              frame: {
                id: 'private-root-frame',
                loaderId,
                url,
                securityOrigin: new URL(url).origin,
              },
            },
          };
        case 'Page.enable':
        case 'Network.enable':
        case 'Target.detachFromTarget':
          return {};
        default:
          throw Error('unexpected fixture operation');
      }
    },
  });
  const result = await ordinaryFixturePage({
    client: endpoint('actor'),
    reader: endpoint('reader'),
    url,
    context,
    prior: new Set(),
    extraOrigins: [],
    log: async () => (served ? [{ method: 'GET', url }] : []),
    navigate: async () => {
      loaderId = 'private-next-loader';
      return { ok: true, result: { frameId: 'private-root-frame', loaderId } };
    },
    mark: (m) => marks.push(m),
    budget: 1,
    ...options,
  }).then(
    (value) => ({ value }),
    (error) => ({ error: error.message })
  );
  return { marks, calls, ...result };
}

function stopped(actual, premise, phase = 'commit') {
  assert.deepEqual(actual.marks, [
    'first-unmet=' + premise + ' following-checks=not-reached',
    phase + '-unverified',
  ]);
  assert.equal(actual.error, 'ordinary-fixture setup: ' + phase + ' unverified');
}

test('a same-URL listing diagnostic describes records, never selects a carrier or a second page', async () => {
  for (const [others, facts] of [
    [[extra], 'one listed-kind=page listed-context=same listed-parent=unreported'],
    [
      [{ ...extra, type: null }],
      'one listed-kind=unreported listed-context=same listed-parent=unreported',
    ],
    [
      [{ ...extra, type: 'tab' }],
      'one listed-kind=tab listed-context=same listed-parent=unreported',
    ],
    [
      [{ ...extra, type: 'tab', parentId: targetId }],
      'one listed-kind=tab listed-context=same listed-parent=names-subject',
    ],
    [
      [
        {
          ...extra,
          browserContextId: 'private-foreign-context',
          parentId: 'private-foreign-parent',
        },
      ],
      'one listed-kind=page listed-context=different listed-parent=names-other',
    ],
    [
      [{ ...extra, type: 'private-unrecognised-kind', browserContextId: null }],
      'one listed-kind=other listed-context=unreported listed-parent=unreported',
    ],
    [
      [
        extra,
        {
          ...extra,
          targetId: 'private-third-target',
          type: 'tab',
          browserContextId: 'elsewhere',
          parentId: targetId,
        },
      ],
      'multiple listed-kind=mixed listed-context=mixed listed-parent=mixed',
    ],
  ]) {
    const result = await exercise({ records: [named, ...others] });
    stopped(result, 'same-url-records count=' + facts + ' ownership=unmeasured');
    assert.deepEqual(
      result.calls.map((c) => [c.side, c.method]),
      [
        ['actor', 'Target.createTarget'],
        ['reader', 'Target.getTargets'],
      ]
    );
  }
});

test('an earlier unmet named identity is not diagnosed from a later same-URL record', async () => {
  for (const [records, reason] of [
    [[extra], 'named-missing'],
    [[named, named, extra], 'named-multiple'],
    [[{ ...named, browserContextId: 'private-foreign-context' }, extra], 'named-info'],
    [[{ ...named, parentId: extra.targetId }, extra], 'named-info'],
  ]) {
    const result = await exercise({ records });
    stopped(result, reason);
    assert.deepEqual(
      result.calls.map((c) => c.method),
      ['Target.createTarget', 'Target.getTargets']
    );
  }
});

test('ordinary fixture diagnostics stop at the observed prerequisite and preserve session cleanup', async () => {
  for (const [reason, options, attached] of [
    [
      'direct-info',
      {
        intercept: (_, m) => {
          if (m === 'Target.getTargetInfo') throw Error('private-direct-info-error');
        },
      },
      false,
    ],
    ['committed-url', { records: [{ ...named, url: 'about:blank' }] }, false],
    [
      'observer-attach',
      { intercept: (_, m) => (m === 'Target.attachToTarget' ? {} : undefined) },
      false,
    ],
    ['served-request', { served: false }, true],
    [
      'document-marker',
      {
        intercept: (_, m) => (m === 'Runtime.evaluate' ? { result: { value: false } } : undefined),
      },
      true,
    ],
    [
      'session-info',
      {
        intercept: (_, m, __, s) =>
          m === 'Target.getTargetInfo' && s ? { targetInfo: extra } : undefined,
      },
      true,
    ],
    [
      'frame-loader-origin',
      {
        intercept: (_, m) => (m === 'Page.getFrameTree' ? { frameTree: { frame: {} } } : undefined),
      },
      true,
    ],
    [
      'stable-snapshot',
      {
        intercept: (_, m, __, ___, calls) =>
          m === 'Page.getFrameTree' && calls.filter((c) => c.method === m).length === 2
            ? {
                frameTree: {
                  frame: {
                    id: 'private-replacement',
                    loaderId: 'private-replacement-loader',
                    url,
                    securityOrigin: new URL(url).origin,
                  },
                },
              }
            : undefined,
      },
      true,
    ],
  ]) {
    const result = await exercise(options);
    stopped(result, reason);
    assert.equal(
      result.calls.some((c) => c.side === 'actor' && c.method !== 'Target.createTarget'),
      false
    );
    assert.deepEqual(
      result.calls
        .filter((c) => c.method === 'Target.detachFromTarget')
        .map((c) => [c.side, c.params.sessionId]),
      attached ? [['reader', 'reader-private-session']] : []
    );
    assert.ok(!result.calls.some((c) => c.method === 'Target.closeTarget'));
    if (reason === 'served-request')
      assert.ok(!result.calls.some((c) => c.method === 'Runtime.evaluate'));
    if (reason === 'document-marker')
      assert.ok(!result.calls.some((c) => c.method === 'Page.getFrameTree'));
  }
});

test('an ambiguous recheck does not reopen or close a candidate', async () => {
  const result = await exercise({
    intercept: (_, method, __, ___, calls) =>
      method === 'Target.getTargets' &&
      calls.some((c) => c.side === 'actor' && c.method === 'Target.attachToTarget')
        ? { targetInfos: [named, extra] }
        : undefined,
  });
  stopped(
    result,
    'same-url-records count=one listed-kind=page listed-context=same listed-parent=unreported ownership=unmeasured',
    'attach'
  );
  assert.deepEqual(
    result.calls
      .filter((c) => c.method === 'Target.attachToTarget')
      .map((c) => [c.side, c.params.targetId]),
    [
      ['reader', targetId],
      ['actor', targetId],
    ]
  );
  assert.deepEqual(
    result.calls.slice(-3).map((c) => [c.side, c.method, c.params.sessionId]),
    [
      ['reader', 'Target.getTargets', undefined],
      ['actor', 'Target.detachFromTarget', 'actor-private-session'],
      ['reader', 'Target.detachFromTarget', 'reader-private-session'],
    ]
  );
  assert.ok(
    !result.calls.some((c) => c.method === 'Page.enable' || c.method === 'Target.closeTarget')
  );
});

test('successful setup emits no first-unmet record and attaches only to the create result', async () => {
  const result = await exercise({
    records: [{ ...extra, url: 'https://different.example.test' }, named],
  });
  assert.deepEqual(result.marks, ['verified']);
  assert.deepEqual(result.value, { targetId, sessionId: 'actor-private-session' });
  assert.deepEqual(
    result.calls
      .filter((c) => c.method === 'Target.attachToTarget')
      .map((c) => [c.side, c.params.targetId]),
    [
      ['reader', targetId],
      ['actor', targetId],
    ]
  );
  assert.deepEqual(
    result.calls
      .filter((c) => c.method === 'Target.detachFromTarget')
      .map((c) => [c.side, c.params.sessionId]),
    [['reader', 'reader-private-session']]
  );
});
