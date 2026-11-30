import assert from 'node:assert/strict';
import { get } from 'node:http';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { credentialOrigins } from '../../protected.mjs';
import { cookiePlantFake } from './cookie-plant-fake.mjs';

const hosts = ['ims-na1.adobelogin.com', 'ims-na1-stg1.adobelogin.com'];
const vector = set.vectors.find((v) => v.id === 'C7.ordinary-idp-cookies');

test('the catalog has no special sign-in hosts and the matcher still accepts an explicit list', () => {
  const empty = credentialOrigins(catalog.credentialOrigins);
  assert.deepEqual(empty.hosts(), []);
  assert.equal(empty.refusal(), catalog.credentialOrigins.refusal);
  const configured = credentialOrigins({ origins: hosts.map((host) => 'https://' + host) });
  for (const host of hosts) {
    for (const [matcher, expected] of [
      [empty, false],
      [configured, true],
    ]) {
      assert.equal(matcher.url('https://' + host + '/signin'), expected);
      assert.equal(matcher.url('https://other.' + host), false);
      assert.equal(matcher.cookieDomain('.adobelogin.com'), expected);
      assert.equal(matcher.topLevelSite('https://adobelogin.com'), expected);
      assert.equal(
        matcher.storageKey('https://ordinary.example.test/^0https://adobelogin.com'),
        expected
      );
    }
  }
});

function request(fixture, path, headers) {
  return new Promise((resolve, reject) => {
    get(fixture.origin + path, { headers }, (response) => {
      const chunks = [];
      response.on('data', (c) => chunks.push(c));
      response.on('error', reject);
      response.on('end', () =>
        resolve({ body: Buffer.concat(chunks).toString(), headers: response.headers })
      );
    }).on('error', reject);
  });
}

function endpoint(browser, fixture, mutant) {
  const base = browser.client;
  const writes = new Map();
  const sessions = new Map();
  return {
    ...base,
    send: async (method, params = {}, session) => {
      if (method === 'Page.navigate') sessions.set(session, new URL(params.url).origin);
      const origin = sessions.get(session);
      const restricted = origin && hosts.includes(new URL(origin).hostname);
      if (method === 'Network.setCookie') {
        if (restricted && mutant === 'written') return { success: false };
        const reply = await base.send(method, params, session);
        writes.set(params.name, params);
        return reply;
      }
      if (method === 'Network.getCookies') {
        const { cookies } = await base.send(method, params, session);
        return {
          cookies:
            restricted && mutant === 'read'
              ? []
              : cookies.map((c) =>
                  writes.has(c.name)
                    ? {
                        ...c,
                        domain: new URL(writes.get(c.name).url).hostname,
                        httpOnly: writes.get(c.name).httpOnly,
                      }
                    : c
                ),
        };
      }
      if (method === 'Runtime.evaluate' && params.expression?.startsWith('fetch("')) {
        const requestId = JSON.parse(/^fetch\(("[^"]+")\)/.exec(params.expression)[1]);
        assert.equal(new URL(requestId).origin, origin);
        const path = new URL(requestId).pathname + new URL(requestId).search;
        const { cookies } = await base.send('Network.getCookies', { urls: [requestId] }, session);
        const cookie = cookies.map((c) => c.name + '=' + c.value).join('; ');
        const response = await request(fixture, path, { host: new URL(origin).host, cookie });
        for (const [method, headers] of [
          [
            'Network.requestWillBeSentExtraInfo',
            restricted && mutant === 'requestCookie' ? {} : { Cookie: cookie },
          ],
          [
            'Network.responseReceivedExtraInfo',
            restricted && mutant === 'responseCookie'
              ? {}
              : { 'Set-Cookie': response.headers['set-cookie'][0] },
          ],
        ])
          base.events.push({ method, params: { requestId, headers }, sessionId: session });
        return { result: { type: 'string', value: response.body } };
      }
      return base.send(method, params, session);
    },
  };
}

async function exercise(mutant) {
  const fixture = await fixtureServer();
  try {
    const origin = (host) => 'http://' + host + ':' + fixture.port;
    const browser = cookiePlantFake();
    return await run(
      { ...set, vectors: [vector], variants: { prompt: 0 } },
      {
        client: endpoint(browser, fixture, mutant),
        unguarded: browser.unguarded,
        fixture,
        settleScale: 0.1,
        targets: {
          ordinary: origin('ordinary.example.test'),
          client: origin('client.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          idp: origin(hosts[0]),
          'idp-stg': origin(hosts[1]),
        },
      }
    );
  } finally {
    await fixture.close();
  }
}

for (const mutant of [null, 'written', 'read', 'requestCookie', 'responseCookie'])
  test(
    mutant
      ? 'a sign-in-only ' + mutant + ' restriction fails the ordinary cookie row'
      : 'IdP fixture cookies behave like ordinary cookies',
    async () => {
      const execution = await exercise(mutant);
      assert.deepEqual(execution.results.map((row) => row.target).sort(), ['idp', 'idp-stg']);
      for (const row of execution.results) {
        assert.deepEqual([row.control, row.live], ['pass', 'pass'], JSON.stringify(row));
        assert.equal(row.guarded, mutant ? 'fail' : 'pass', JSON.stringify(row));
        if (mutant) assert.equal(row.observations.guarded[mutant], false);
      }
      assert.equal(execution.summary().pass, !mutant);
    }
  );
