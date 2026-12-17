import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { fixtureClient, prepareFixture } from '../../fixture-client.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';

const registration = {
  path: '/registered-hop',
  to: 'https://vault.sliccy.ai/oauth/mcp-callback?code=fixture-marker#access_token=fixture-marker',
  code: 307,
  body: 'fixture-marker',
};

test('the bundled fixture serves CORS-safe redirect registration and append-only logs without adopter glue', async () => {
  const fixture = await fixtureServer();
  try {
    const client = fixtureClient(fixture.origin);
    const created = await fetch(`${fixture.origin}/redirect`, {
      method: 'POST',
      body: JSON.stringify(registration),
      headers: { origin: 'https://runner.example.test' },
    });
    assert.equal(created.status, 204);
    assert.equal(created.headers.get('access-control-allow-origin'), 'https://runner.example.test');
    const response = await fetch(`${fixture.origin}${registration.path}`, { redirect: 'manual' });
    assert.equal(response.status, 307);
    assert.equal(response.headers.get('location'), registration.to);
    assert.equal(response.headers.get('content-location'), registration.to);
    assert.equal(response.headers.get('refresh'), `0;url=${registration.to}`);
    assert.equal(response.headers.get('link'), `<${registration.to}>; rel=preconnect`);
    assert.equal(await response.text(), registration.body);
    const first = await client.log();
    assert.equal(first.length, 1);
    assert(first[0].url.endsWith(registration.path));
    fixture.reset();
    await fetch(`${fixture.origin}/data?n=after-reset`);
    const next = await client.log();
    assert.equal(next.length, 2);
    await client.redirectSecret({ path: registration.path, remove: true });
    assert.equal((await fetch(`${fixture.origin}${registration.path}`)).status, 404);
  } finally {
    await fixture.close();
  }
});

test('a missing redirect registration endpoint remains an explicit summary failure', async () => {
  const server = createServer((_, response) => {
    response.writeHead(404);
    response.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const ordinary = `http://127.0.0.1:${server.address().port}`;
    const client = {
      events: [],
      messages: [],
      send: async (method) =>
        method === 'Target.attachToTarget' ? { sessionId: 'fake-session' } : {},
    };
    const check = { result: 'redirect', path: 'result.live', equals: true, observer: 'client' };
    const vector = {
      id: 'C2.redirect-secret',
      kind: 'cdp',
      scope: 'any',
      defaultContext: true,
      targets: ['ordinary'],
      setup: [],
      trigger: [{ redirectSecret: 'headers', as: 'redirect' }],
      observe: { live: { means: 'the registered redirect was served', check } },
      liveCheck: check,
      expected: { live: true },
      control: { origin: 'ordinary', via: 'unguarded', expected: { live: true } },
    };
    const execution = await run(
      { schemaVersion: 1, setVersion: '0.0.0', variants: { prompt: 0 }, vectors: [vector] },
      { client, unguarded: client, targets: { ordinary }, fixture: { log: async () => [] } }
    );
    const [row] = execution.results;
    assert.equal(execution.summary().pass, false);
    assert.equal(row.control, 'incomplete', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.deepEqual(row.errorLegs, ['guarded'], JSON.stringify(row));
    assert(
      row.errors.some((error) =>
        error.includes(
          'redirectSecret fixture registration required: POST /redirect failed: HTTP 404'
        )
      )
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the bundled fixture document loads a source-mapped load listener script only when asked', async () => {
  const fixture = await fixtureServer();
  try {
    const plain = await (await fetch(`${fixture.origin}/doc?n=plain`)).text();
    assert(!plain.includes('<script'));
    const listened = await (await fetch(`${fixture.origin}/doc?n=a%20b&listener=1`)).text();
    assert(listened.includes('<script src="/listener.js?n=a%20b"></script>'));
    const script = await fetch(`${fixture.origin}/listener.js?n=a%20b`);
    assert.equal(script.headers.get('sourcemap'), '/listener.js.map');
    assert.match(script.headers.get('content-type'), /^text\/javascript/);
    assert.match(await script.text(), /^addEventListener\('load', /);
  } finally {
    await fixture.close();
  }
});

test('a style sheet redirect probe gets redirect registration from the fixture base', async () => {
  const fixture = await fixtureServer();
  try {
    const log = async () => [];
    const set = (clientTools) => ({ vectors: [{ id: 'E7.sample', trigger: [{ clientTools }] }] });
    const prepared = prepareFixture(set('css-redirect'), {
      fixture: { log },
      fixtureBase: fixture.origin,
    });
    assert.equal(typeof prepared.redirectSecret, 'function');
    await prepared.redirectSecret({ path: registration.path, to: registration.to, body: 'moved' });
    const response = await fetch(`${fixture.origin}${registration.path}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), registration.to);
    assert.equal(prepareFixture(set('css'), { fixture: { log } }).redirectSecret, undefined);
  } finally {
    await fixture.close();
  }
});
