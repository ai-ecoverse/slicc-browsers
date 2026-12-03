import assert from 'node:assert/strict';

export const legacyKeys = ['legacyHeaders', 'legacyRaw'].flatMap((path) =>
  ['Planted', 'Answered', 'Refused'].map((field) => `${path}${field}`)
);

export const readerNote = 'control cookie-plant.legacyReader: "browser-unsupported"';

export function assertLegacyOutcome(row, summary, hasLegacy, dump) {
  assert.equal((row.notes ?? []).includes(readerNote), !hasLegacy, dump(row));
  for (const key of legacyKeys) {
    assert.equal((row.notSupported ?? []).includes(key), !hasLegacy, `${key} ${dump(row)}`);
    if (hasLegacy)
      assert.equal(
        typeof row.observations?.guarded?.[key],
        'boolean',
        `${key} not measured: ${dump(row)}`
      );
  }
  assert.deepEqual(summary.forged, [], dump(row));
  if (!hasLegacy) {
    assert.equal([row.control, row.guarded, row.live].join('/'), 'pass/pass/pass', dump(row));
    assert.equal(summary.pass, true, dump(row));
  }
}
