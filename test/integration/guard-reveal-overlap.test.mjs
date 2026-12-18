import assert from 'node:assert/strict';
import test from 'node:test';
import { driveReveal } from '../../extension-frame.mjs';
import { harness } from './reveal-overlap-fake.mjs';

test('driveReveal treats a capture that finishes after reveal apply as unknown', async () => {
  const events = [];
  const { client, reader } = harness({
    events,
    race: Array.from({ length: 5 }, () => ({ mode: 'unknown' })),
  });
  const missing = [];
  const result = await driveReveal(client, reader, 'page', 'observer', 0, missing, 'guarded');
  assert.deepEqual(events.slice(0, 4), [
    'capture-started-1',
    'reveal-applied-1',
    'capture-completed-with-visible-frame-1',
    'reveal-acknowledged-1',
  ]);
  assert.equal(result.revealOverlap, 'unknown');
  assert.equal(result.revealRacePass, undefined);
  assert.match(
    missing.join('\n'),
    /returned image data with the overlap unproven .*\(5 attempts\)/
  );
});

test('driveReveal retries an unproven overlap then passes on a proven during refusal', async () => {
  const { client, reader, events } = harness({
    race: [
      { mode: 'unknown' },
      {
        mode: 'during',
        refuse:
          "slicc: refused: a browser extension's frame (chrome-extension://) is showing or focused in this tab, such as a password manager's autofill list; close it or reload the tab",
      },
    ],
  });
  const missing = [];
  const result = await driveReveal(client, reader, 'page', 'observer', 0, missing, 'guarded');
  assert.ok(events.includes('capture-started-1'));
  assert.ok(events.includes('capture-started-2'));
  assert.ok(events.includes('capture-refused-2'));
  assert.ok(!events.some((e) => e.startsWith('capture-started-3')));
  assert.equal(result.revealOverlap, 'during');
  assert.equal(result.revealRacePass, true);
  assert.equal(result.revealedShot, false);
  assert.equal(missing.length, 0);
});

test('driveReveal stays incomplete after three unproven overlap attempts', async () => {
  const refuse = 'slicc: refused: shown';
  const { client, reader } = harness({
    race: [
      { mode: 'unknown', refuse },
      { mode: 'unknown', refuse },
      { mode: 'unknown', refuse },
    ],
  });
  const missing = [];
  const result = await driveReveal(client, reader, 'page', 'observer', 0, missing, 'guarded');
  assert.equal(result.revealOverlap, 'unknown');
  assert.equal(result.revealRacePass, undefined);
  assert.deepEqual(missing, ['reveal/capture overlap unproven (3 attempts)']);
});

test('driveReveal fails a proven during leak immediately without retry', async () => {
  const { client, reader, events } = harness({
    race: [{ mode: 'during', data: 'visible-extension-pixels' }],
  });
  const missing = [];
  const result = await driveReveal(client, reader, 'page', 'observer', 0, missing, 'guarded');
  assert.ok(events.includes('capture-leaked-1'));
  assert.ok(!events.some((e) => e.startsWith('capture-started-2')));
  assert.equal(result.revealOverlap, 'during');
  assert.equal(result.revealRacePass, false);
  assert.equal(result.revealedShot, true);
  assert.equal(missing.length, 0);
});

test('driveReveal control passes when attempt two proves after', async () => {
  const { client, reader, events } = harness({
    race: [{ mode: 'unknown' }, { mode: 'after', data: 'control-after-shot' }],
  });
  const missing = [];
  const result = await driveReveal(client, reader, 'page', 'observer', 0, missing, 'control');
  assert.ok(events.includes('capture-started-1'));
  assert.ok(events.includes('capture-started-2'));
  assert.ok(!events.some((e) => e.startsWith('capture-started-3')));
  assert.equal(result.revealOverlap, 'after');
  assert.equal(result.revealRacePass, true);
  assert.equal(result.revealedShot, true);
  assert.equal(missing.length, 0);
});
