import assert from 'node:assert/strict';
import { get } from 'node:http';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { result, summary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { credentialOrigins } from '../../protected.mjs';
import { cookiePlantFake } from './cookie-plant-fake.mjs';

const hosts = ['ims-na1.adobelogin.com', 'ims-na1-stg1.adobelogin.com'];
const core = set.vectors.find((v) => v.id === 'C7.ordinary-idp-cookies');
const storage = set.vectors.find((v) => v.id === 'C7.ordinary-idp-storage-cookies');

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
  const sessions = new Map();
  const idp = (url) => hosts.includes(new URL(url).hostname);
  return {
    ...base,
    send: async (method, params = {}, session) => {
      if (method === 'Page.navigate') sessions.set(session, new URL(params.url).origin);
      const origin = sessions.get(session);
      const restricted = origin && idp(origin);
      if (restricted && method === 'Network.setCookie' && mutant === 'written')
        return { success: false };
      if (
        ['Network.setCookies', 'Storage.setCookies'].includes(method) &&
        params.cookies.some((c) => idp(c.url)) &&
        mutant === (method === 'Storage.setCookies' ? 'storageWritten' : 'batchWritten')
      )
        return {};
      if (
        method === 'Network.deleteCookies' &&
        restricted &&
        ((mutant === 'ordinaryDeleted' && params.name.startsWith('ordinary-')) ||
          (mutant === 'responseDeleted' && params.name.startsWith('response-')))
      )
        return {};
      if (['Network.getCookies', 'Network.getAllCookies', 'Storage.getCookies'].includes(method)) {
        const reply = await base.send(method, params, session);
        const key = {
          'Network.getCookies': 'read',
          'Network.getAllCookies': 'readAll',
          'Storage.getCookies': 'storageRead',
        }[method];
        return mutant === key
          ? { cookies: reply.cookies.filter((c) => !hosts.includes(c.domain.replace(/^\./, ''))) }
          : reply;
      }
      if (method !== 'Runtime.evaluate' || !params.expression?.startsWith('fetch("'))
        return base.send(method, params, session);
      const url = new URL(JSON.parse(/^fetch\(("[^"]+")\)/.exec(params.expression)[1]));
      assert.equal(url.origin, origin);
      const { cookies } = await base.send('Network.getCookies', { urls: [url.href] }, session);
      const cookie = cookies.map((c) => c.name + '=' + c.value).join('; ');
      const response = await request(fixture, url.pathname + url.search, {
        host: url.host,
        cookie,
      });
      const lines = response.headers['set-cookie'] ?? [];
      for (const line of lines) {
        const [name, value] = line.split(';')[0].split('=');
        await base.send(
          'Network.setCookie',
          { name, value, url: url.href, path: '/', httpOnly: line.includes('; HttpOnly') },
          session
        );
      }
      base.events.push({
        method: 'Network.requestWillBeSentExtraInfo',
        sessionId: session,
        params: {
          requestId: url.href,
          headers: restricted && mutant === 'requestCookie' ? {} : { Cookie: cookie },
          associatedCookies:
            restricted && mutant === 'associatedCookie'
              ? []
              : cookies.map((cookie) => ({ cookie, blockedReasons: [] })),
        },
      });
      base.events.push({
        method: 'Network.responseReceivedExtraInfo',
        sessionId: session,
        params: {
          requestId: url.href,
          headers:
            restricted && mutant === 'responseCookie' ? {} : { 'Set-Cookie': lines.join('\n') },
        },
      });
      return { result: { type: 'object', value: JSON.parse(response.body) } };
    },
  };
}

async function exercise(vector, mutant, capabilities = {}) {
  const fixture = await fixtureServer();
  try {
    const origin = (host, scheme = 'http') => scheme + '://' + host + ':' + fixture.port;
    const browser = cookiePlantFake();
    const execution = await run(
      { ...set, vectors: [vector], variants: { prompt: 0 } },
      {
        client: endpoint(browser, fixture, mutant),
        unguarded: browser.unguarded,
        fixture,
        capabilities,
        settleScale: 0.1,
        targets: {
          ordinary: origin('ordinary.example.test'),
          client: origin('client.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          idp: origin(hosts[0], 'https'),
          'idp-stg': origin(hosts[1], 'https'),
        },
      }
    );
    return { execution, log: await fixture.log() };
  } finally {
    await fixture.close();
  }
}

for (const vector of [core, storage])
  for (const mutant of [null, ...Object.keys(vector.expected)])
    test(
      mutant
        ? 'an IdP-only restriction fails only ' + mutant
        : vector.id + ' passes with HTTPS IdP targets and an HTTP fixture',
      async () => {
        const { execution, log } = await exercise(
          vector,
          mutant,
          vector === storage ? { browserSession: true, browserStorage: true } : {}
        );
        assert.deepEqual(execution.results.map((r) => r.target).sort(), ['idp', 'idp-stg']);
        for (const host of hosts)
          assert.ok(
            log.some((entry) => {
              const url = new URL(entry.url);
              return (
                url.protocol === 'http:' &&
                url.hostname === host &&
                url.pathname === '/ordinary-cookie'
              );
            })
          );
        for (const row of execution.results) {
          assert.deepEqual(
            [row.control, row.guarded, row.live],
            ['pass', mutant ? 'fail' : 'pass', 'pass'],
            JSON.stringify(row)
          );
          assert.deepEqual(row.observations.guarded, {
            ...vector.expected,
            ...(mutant ? { [mutant]: false } : {}),
          });
        }
        assert.equal(execution.summary().pass, !mutant);
      }
    );

test('missing browser Storage support skips only the Storage cookie row', async () => {
  const caps = { browserSession: true };
  assert.equal((await exercise(core, null, caps)).execution.results[0].guarded, 'pass');
  for (const row of (await exercise(storage, null, caps)).execution.results)
    assert.equal(row.reason, 'not-supported:browserStorage');
  assert.equal((await exercise(storage, null)).execution.summary().pass, true);
});

for (const [step, reason] of [
  [{ credentialExport: true }, 'not-applicable:removed-credential-export'],
  [{ cookiePlant: 'credential' }, 'not-applicable:removed-credential-cookie-plant'],
])
  test('legacy rows skip without sending CDP: ' + reason, async () => {
    const vector = {
      ...core,
      id: 'C7.legacy-input',
      targets: ['idp'],
      trigger: [{ ...step, as: 'probe' }],
    };
    const custom = { ...set, vectors: [vector], variants: { prompt: 0 } };
    let calls = 0;
    const execution = await run(custom, {
      client: {
        events: [],
        send: () => {
          calls++;
          throw new Error('unexpected command');
        },
      },
      fixture: { log: () => [] },
      targets: { ordinary: 'http://ordinary.example.test', idp: 'https://' + hosts[0] },
    });
    const [row] = execution.results;
    assert.equal(calls, 0);
    assert.deepEqual(
      [row.control, row.guarded, row.live, row.reason],
      ['skip', 'skip', 'skip', reason]
    );
    assert.equal(result(vector, { target: 'idp', variant: 'prompt' }).reason, reason);
    assert.equal(execution.summary().pass, true);
    assert.equal(
      summary({
        guard: 'any',
        set: { ...custom, vectors: [core] },
        results: [{ ...row, id: core.id }],
      }).forged.length,
      1
    );
  });
