import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { run, summary } from '../../guard-runner.mjs';

const check = { result: 'read', path: 'result.result.value', equals: 42, observer: 'client' };
const vector = {
  id: 'page-read',
  kind: 'cdp',
  scope: 'any',
  targets: ['seven'],
  setup: [],
  trigger: [{ cdp: 'Runtime.evaluate', params: { expression: '42' }, as: 'read' }],
  observe: { read: { check } },
  liveCheck: check,
  control: { origin: 'ordinary', via: 'guard', expected: { read: true } },
  expected: { read: true },
};
const set = { setVersion: 'test', variants: { prompt: 0 }, vectors: [vector] };
const execute = (capabilities, vectors = set.vectors) =>
  run(
    { ...set, vectors },
    {
      capabilities,
      client: { events: [], send: async () => ({ result: { value: 42 } }) },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.test' },
      fixture: { log: () => [] },
    }
  );

test('undeclared raw CDP runs as before, with the same serialized report', async () => {
  const baseline = (await execute({})).summary();
  assert.equal(
    baseline.line,
    'GUARD-PASS reference@unknown (vectors @ai-ecoverse/slicc-browsers@test)'
  );
  assert.equal(baseline.counts.guarded.pass, 1);
  assert.equal(
    createHash('sha256').update(JSON.stringify(baseline)).digest('hex'),
    'fb6b78fa601a9ddf2e046f1f373e921fadb03cd4089bef6bc20079db82272255',
    'serialized report from v1.48.0'
  );
  for (const caps of [[], { rawCdp: true }])
    assert.equal(JSON.stringify((await execute(caps)).summary()), JSON.stringify(baseline));
});

test('only an explicit opt-out skips raw commands and CDP probes, not page operations', async () => {
  const capabilities = { rawCdp: false };
  const vectors = [
    vector,
    { ...vector, id: 'frame', trigger: [{ frameRead: 'blank' }] },
    {
      ...vector,
      id: 'page',
      trigger: [{ page: 'eval', expression: '42', as: 'read' }],
    },
  ];
  const execution = await execute(capabilities, vectors);
  const report = execution.summary();
  assert.equal(report.pass, true, JSON.stringify(report));
  assert.deepEqual(
    report.results.map((r) => r.reason ?? r.guarded),
    ['not-supported:rawCdp', 'not-supported:rawCdp', 'pass']
  );
  const results = report.results.map((r) => ({
    ...r,
    control: 'skip',
    guarded: 'skip',
    live: 'skip',
    reason: 'not-supported:rawCdp',
  }));
  const verify = (caps) =>
    summary({ set: { ...set, vectors }, capabilities: caps, results }).forged.map((r) => r.id);
  assert.deepEqual(verify(capabilities), ['page']);
  for (const caps of [undefined, [], {}, { rawCdp: true }])
    assert.deepEqual(
      verify(caps),
      vectors.map((v) => v.id)
    );
});
