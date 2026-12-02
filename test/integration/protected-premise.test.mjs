import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { protectedOrigins } from '../../protected.mjs';

const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const vectors = JSON.parse(await readFile(new URL('../../protected.json', import.meta.url)));

const premise = (hosts) =>
  hosts.flatMap((host) => ['http', 'https'].map((scheme) => `${scheme}://${host}/cdp-premise`));

test('the shared domain premise has no ordinary origin or page target', () => {
  const match = protectedOrigins(catalog.protectedOrigins, vectors.origins);
  const expected = premise([
    'www.sliccy.ai',
    'seven.sliccy.ai',
    'main--seven.sliccy.ai',
    'vault.sliccy.ai',
    'arbitrary-premise.sliccy.ai',
  ]);
  for (const url of expected) {
    const origin = vectors.urls.find((vector) => vector.url === url);
    const target = vectors.targets.find((vector) => vector.url === url && vector.type === 'page');
    assert.equal(origin?.protected, true, url);
    assert.equal(target?.protected, true, url);
    assert.equal(match.url(url), true, url);
    assert.equal(match.target(target), true, url);
  }
});

test('the apex is outside the shared domain premise', () => {
  const match = protectedOrigins(catalog.protectedOrigins, vectors.origins);
  for (const url of premise(['sliccy.ai'])) {
    const origin = vectors.urls.find((vector) => vector.url === url);
    const target = vectors.targets.find((vector) => vector.url === url && vector.type === 'page');
    assert.equal(origin?.protected, false, url);
    assert.equal(target?.protected, false, url);
    assert.equal(match.url(url), false, url);
    assert.equal(match.target(target), false, url);
  }
});

const match = protectedOrigins(catalog.protectedOrigins, vectors.origins);
test('all own-origin rows ignore contradictory opener and previous verdicts', () => {
  for (const row of [...vectors.targets, ...vectors.frames]) {
    for (const [previous, opener] of [
      [true, 'protected'],
      [false, 'unknown'],
      [true, 'unprotected'],
    ]) {
      const facts = { ...row, previous, opener };
      assert.equal(match.target(facts), row.protected, JSON.stringify(facts));
      assert.equal(match.frame(facts), row.protected, JSON.stringify(facts));
    }
  }
});
