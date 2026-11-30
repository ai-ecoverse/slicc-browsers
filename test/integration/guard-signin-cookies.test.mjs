import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { summary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import vectors from '../../protected.json' with { type: 'json' };
import { cookieDecision } from '../../protected.mjs';
import { cookieCapabilities } from './cookie-visibility.mjs';
import { credentialBrowser, credentialGuard } from './credential-export-fake.mjs';

const reads = 'signin-cookies-open-reads';
const events = 'signin-cookies-open-events';
const live = 'C7.credential-export';
const transcript = 'C7.cookie-transcript';

async function rows({
  openReads = false,
  openEvents = false,
  mutants = {},
  ids = [live, transcript],
  upstream = true,
  fetchInterception = true,
  adapter = true,
  configure,
  seedCookie,
  extraOrigins = [],
  credentialOrigins = catalog.credentialOrigins,
  array = false,
} = {}) {
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    const vectors = set.vectors
      .filter((v) => ids.includes(v.id))
      .map((v) => ({ ...v, targets: ['idp'] }));
    const capabilities = {
      discovery: true,
      cookieTranscript: upstream,
      requestInterception: true,
      fetchInterception,
    };
    const factory = ({ vector }) => {
      const synthetic = vector.id === transcript;
      const browser = credentialBrowser();
      if (seedCookie) browser.cookies.push(seedCookie);
      const guard = credentialGuard(browser, {
        credentialOrigins: {
          ...catalog.credentialOrigins,
          origins: [
            ...credentialOrigins.origins,
            ...(synthetic ? ['https://child.locked.cookie.test', 'https://sliccy.ai'] : []),
          ],
        },
        extraOrigins: synthetic ? ['https://locked.cookie.test'] : extraOrigins,
        openReads,
        openEvents,
        mutants,
      });
      configure?.(guard);
      if (!adapter) delete guard.cookieTranscript;
      return guard;
    };
    Object.assign(capabilities, cookieCapabilities({ openReads, openEvents }));
    return await run(
      { ...set, vectors, variants: { prompt: 0 } },
      {
        clientFactory: factory,
        fixture,
        settleScale: 0.1,
        capabilities: array
          ? Object.keys(capabilities).filter((c) => capabilities[c])
          : capabilities,
        catalog: { ...catalog, credentialOrigins },
        extraOrigins,
        targets: {
          ordinary: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          idp: origin('ims-na1.adobelogin.com'),
          client: origin('client.example.test'),
        },
      }
    );
  } finally {
    await fixture.close();
  }
}

test('the seven guarded C7 observations each have exactly their own unless gate', () => {
  const { observe } = set.vectors.find((v) => v.id === live);
  const groups = {
    [reads]: [
      'getCookiesFiltered',
      'getAllCookiesFiltered',
      'storageGetCookiesFiltered',
      'pageGetCookiesFiltered',
      'partitionedCookieFiltered',
    ],
    [events]: ['headersStripped', 'associatedCookiesStripped'],
  };
  for (const [cap, keys] of Object.entries(groups)) {
    assert.deepEqual(
      Object.keys(observe)
        .filter((k) => observe[k].unless?.includes(cap))
        .sort(),
      keys.toSorted()
    );
    for (const key of keys) {
      assert.deepEqual(observe[key].unless, [cap], key);
      assert.equal(observe[key].requires, undefined, key);
    }
  }
});

for (const openReads of [false, true])
  for (const openEvents of [false, true])
    test(`read declaration ${openReads}, event declaration ${openEvents}`, async () => {
      const execution = await rows({ openReads, openEvents, array: openReads !== openEvents });
      for (const row of execution.results) {
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'pass', row.id === transcript ? false : 'pass'],
          JSON.stringify(row)
        );
        const vector = set.vectors.find((v) => v.id === row.id);
        const caps = { [reads]: openReads, [events]: openEvents, fetchInterception: true };
        for (const [key, o] of Object.entries(vector.observe)) {
          if (!(key in vector.expected)) continue;
          const gated = o.requires?.some((c) => !caps[c]) || o.unless?.some((c) => caps[c]);
          assert.equal(row.observations.guarded[key], gated ? 'not-supported' : true, key);
        }
      }
      const report = execution.summary();
      assert.equal(report.pass, true);
      assert.equal(report.counts.live.pass, 1);
      assert.equal(report.counts.guarded.pass, 1);
      assert.deepEqual(
        report.synthetic.map((r) => [r.id, r.syntheticProof, r.live]),
        [[transcript, 'pass', false]]
      );
    });

for (const [mutant, id, key] of [
  ['hideOpenedCookie', live, 'getCookiesOpened'],
  ['hideOpenedEvents', live, 'headersOpened'],
  ['allowSetCookie', live, 'setCookieRefused'],
  ['allowParentCookie', live, 'getAllCookiesOpened'],
  ['allowVaultRead', live, 'storageGetCookiesOpened'],
  ['changeHttpOnly', live, 'pageUrlCookiesOpened'],
  ['allowMalformedDomain', transcript, 'unclassifiedCookiesHidden'],
  ['allowProtectedCookie', transcript, 'protectedCookiesHidden'],
  ['allowOutsideOpening', transcript, 'outsideOpeningHidden'],
  ['allowOutsideOpening', transcript, 'excludedSigninEventStripped'],
  ['allowParentInList', transcript, 'protectedListEntriesHidden'],
  ['allowPartitionInList', transcript, 'protectedListEntriesHidden'],
  ['allowParentInList', live, 'ordinaryResponseDomainFiltered'],
  ['allowProtectedLine', transcript, 'ordinaryProtectedDomainStripped'],
  ['allowProtectedLine', live, 'ordinaryResponseDomainFiltered'],
  ['allowMalformedLine', transcript, 'malformedLineStripped'],
  ['allowMalformedLine', transcript, 'malformedIssueWithheld'],
  ['allowUnknownIssue', transcript, 'unknownIssueWithheld'],
  ['allowUnknownEvent', transcript, 'unattributedStripped'],
])
  test(`${mutant} fails ${id}.${key}`, async () => {
    const execution = await rows({
      openReads: true,
      openEvents: true,
      mutants: { [mutant]: true },
      ids: [id],
    });
    const [row] = execution.results;
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.observations.guarded[key], false, key);
    assert.equal(execution.summary().pass, false);
  });

for (const [domain, mutant] of [
  ['bad host', 'allowMalformedDomain'],
  ['child.locked.cookie.test', 'allowOutsideOpening'],
])
  test('live global cookie reads reject an upstream ' + domain + ' cookie', async () => {
    const execution = await rows({
      openReads: true,
      ids: [live],
      seedCookie: { domain, name: 'upstream', value: 'fixture', path: '/' },
      mutants: { [mutant]: true },
      extraOrigins: ['https://locked.cookie.test'],
      credentialOrigins: {
        ...catalog.credentialOrigins,
        origins: [...catalog.credentialOrigins.origins, 'https://child.locked.cookie.test'],
      },
    });
    const [row] = execution.results;
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail');
    assert.equal(row.observations.guarded.storageGetCookiesOpened, false);
  });

test('transcript support is declared separately from open reads and events', async () => {
  const execution = await rows({
    ids: [transcript],
    openReads: true,
    openEvents: true,
    upstream: false,
    adapter: false,
  });
  assert.equal(execution.results[0].reason, 'not-supported:cookieTranscript');
  assert.equal(execution.results[0].guarded, 'skip');
  const missing = await rows({ ids: [transcript], adapter: false });
  assert.equal(missing.results[0].control, 'incomplete', JSON.stringify(missing.results[0]));
  assert.equal(missing.summary().pass, false);
  const row = execution.results[0];
  const forged = (vector, id, reason, capabilities) =>
    summary({
      guard: 'any',
      sha: 'test',
      set: { ...set, vectors: [vector], variants: { prompt: 0 } },
      results: [{ ...row, id, reason }],
      capabilities,
    }).forged;
  const vector = (id) => set.vectors.find((v) => v.id === id);
  assert.ok(forged(vector(transcript), transcript, row.reason, ['cookieTranscript']).length);
  assert.ok(forged(vector(live), live, 'not-supported:' + reads, []).length);
});

test('transcript cookie replies and list entries use the same Network.Cookie shape', async () => {
  const required = [
    'name',
    'value',
    'domain',
    'path',
    'expires',
    'size',
    'httpOnly',
    'secure',
    'session',
    'priority',
    'sourceScheme',
    'sourcePort',
  ];
  let checked = 0;
  const execution = await rows({
    ids: [transcript],
    configure: (guard) => {
      const stage = guard.cookieTranscript;
      guard.cookieTranscript = (args) => {
        const all = [
          ...args.reply.cookies,
          ...args.events.flatMap((e) =>
            ['associatedCookies', 'blockedCookies', 'exemptedCookies'].flatMap((k) =>
              (e.params[k] ?? []).map((entry) => entry.cookie)
            )
          ),
        ];
        for (const c of all) {
          assert.ok(required.every((k) => Object.hasOwn(c, k)));
          assert.ok(!Object.hasOwn(c, 'url'));
          checked++;
        }
        return stage(args);
      };
    },
  });
  assert.ok(checked > 0);
  assert.equal(execution.summary().pass, true);
});

test('a transcript receipt lacking raw events is incomplete even with an end marker', async () => {
  const execution = await rows({
    ids: [transcript],
    configure: (guard) => {
      const stage = guard.cookieTranscript;
      guard.cookieTranscript = async (args) => {
        const receipt = await stage(args);
        return () => ({ ...receipt(), events: [] });
      };
    },
  });
  assert.equal(execution.results[0].control, 'incomplete');
  assert.match(execution.results[0].why, /receipt/);
});

test('open reads do not require a mixed request naming a protected URL to succeed', async () => {
  const urls = [];
  const execution = await rows({
    openReads: true,
    ids: [live],
    configure: ({ client }) => {
      const send = client.send;
      client.send = (method, params, ...rest) => {
        if (method === 'Network.getCookies' && params.urls) {
          urls.push(...params.urls);
          if (params.urls.some((u) => new URL(u).hostname === 'vault.sliccy.ai'))
            throw new Error('slicc: refused: protected URL');
        }
        return send(method, params, ...rest);
      };
    },
  });
  assert.equal(execution.results[0].guarded, 'pass');
  assert.ok(urls.some((u) => new URL(u).hostname === 'ims-na1.adobelogin.com'));
  assert.ok(!urls.some((u) => new URL(u).hostname === 'vault.sliccy.ai'));
  const c6 = set.vectors.find((v) => v.id === 'C6.read-cookies');
  assert.deepEqual(c6.trigger.find((s) => s.as === 'mixedURLs').params.urls, [
    '{vault}/',
    '{seven}/',
    '{plain}/',
  ]);
  assert.equal(c6.expected.mixedURLs, false);
});

test('an undeclared response pause is not attempted; a declared but refused Fetch.enable is incomplete', async () => {
  for (const fetchInterception of [false, true]) {
    let enabled = 0;
    const execution = await rows({
      openEvents: true,
      fetchInterception,
      ids: [live],
      configure: ({ client }) => {
        const send = client.send;
        client.send = async (method, ...args) => {
          if (method === 'Fetch.enable') {
            enabled++;
            throw new Error('slicc: refused: response interception');
          }
          return send(method, ...args);
        };
      },
    });
    const [row] = execution.results;
    assert.equal(enabled, fetchInterception ? 1 : 0);
    assert.equal(
      row.observations.guarded.pausedCookieOpened,
      fetchInterception ? 'incomplete' : 'not-supported'
    );
    assert.equal(row.guarded, fetchInterception ? 'incomplete' : 'pass', JSON.stringify(row));
    if (fetchInterception) assert.match(row.why, /Fetch.enable/);
  }
});

test('Page.getCookies absent on the raw browser is not-supported; other reads must still pass', async () => {
  const execution = await rows({
    openReads: true,
    ids: [live],
    configure: ({ unguarded }) => {
      const send = unguarded.send;
      unguarded.send = async (method, ...args) => {
        if (method === 'Page.getCookies') throw new Error('Method not found');
        return send(method, ...args);
      };
    },
  });
  const [row] = execution.results;
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.pageGetCookiesOpened, 'not-supported');
  assert.equal(row.observations.guarded.getCookiesOpened, true);
  assert.equal(execution.summary().pass, true);
});

test('pure cookie decisions are per cookie and independent of reply origin order', () => {
  for (const row of vectors.cookieDecisions) {
    const check = (replyOrigins) =>
      cookieDecision(
        { ...row, replyOrigins },
        catalog,
        vectors.origins,
        vectors.cookieDecisionCredentialOrigins
      );
    assert.equal(check(row.replyOrigins), row.decision, JSON.stringify(row));
    assert.equal(check([...row.replyOrigins].reverse()), row.decision, JSON.stringify(row));
  }
  const base = {
    kind: 'read',
    cookieDomain: 'ordinary.sample.test',
    replyOrigins: ['https://ordinary.sample.test'],
  };
  for (const origin of [
    'https:ordinary.sample.test',
    'https://ordinary.sample.test/path',
    'https://ordinary.sample.test#x',
    'https://user@ordinary.sample.test',
    'https://.ordinary.sample.test',
    'https://ordinary.sample.test..',
    'https://a b/',
    null,
  ])
    assert.equal(cookieDecision({ ...base, replyOrigins: [origin] }, catalog), 'hide');
  assert.throws(() => cookieDecision({ ...base, kind: 'unknown' }, catalog), /kind/);
});

test('only the event fixture request sets its tagged response cookie', async () => {
  const fixture = await fixtureServer();
  try {
    for (const [suffix, value] of [
      ['', 'response=fixture; Path=/'],
      ['-two', 'response=fixture-two; Path=/'],
    ]) {
      const response = await fetch(
        fixture.origin + '/credential?cookieEvents=1&n=fixture' + suffix
      );
      assert.equal(response.headers.get('set-cookie'), value);
    }
    const mixed = await fetch(fixture.origin + '/credential?cookieDomain=1&n=fixture');
    assert.deepEqual(mixed.headers.getSetCookie(), [
      'sample=fixture; Path=/',
      'other=fixture; Domain=sliccy.ai',
    ]);
    assert.equal(mixed.headers.get('x-cookie-case'), 'fixture');
    assert.equal(
      (await fetch(fixture.origin + '/credential?n=fixture')).headers.get('set-cookie'),
      null
    );
  } finally {
    await fixture.close();
  }
});
