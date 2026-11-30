import { sameProtocolValue as equal, outcome, waitFor } from './guard-driver.mjs';

const ordinary = 'ordinary.example.test';
const signin = 'ims-na1.adobelogin.com';
const protectedHost = 'vault.sliccy.ai';
const excluded = 'child.locked.cookie.test';
const url = (host) => `https://${host}/`;
const line = 'sample=fixture; Path=/';
const header = { 'X-Sample': 'fixture' };
const headerLines = (fields) =>
  Object.entries(fields)
    .flatMap(([k, v]) => v.split(/\r?\n/).map((value) => `${k}: ${value}\r\n`))
    .join('');
const fields = (object) =>
  Object.fromEntries(Object.entries(object ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

function samples(tag) {
  const cookie = (label, domain, extra = {}) => ({
    name: `${label}-${tag}`,
    value: `value-${label}`,
    size: (label + '-' + tag + 'value-' + label).length,
    session: false,
    priority: 'Medium',
    sameParty: false,
    sourceScheme: 'Secure',
    sourcePort: 443,
    domain,
    path: '/',
    expires: 1900000000,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    ...extra,
  });
  const partition = (host) => ({
    partitionKey: { topLevelSite: url(host).slice(0, -1), hasCrossSiteAncestor: true },
  });
  const plain = cookie('plain', ordinary);
  const opened = cookie('signin', signin);
  const visible = [
    plain,
    opened,
    cookie('signin-parent', '.adobelogin.com'),
    cookie('signin-site', ordinary, partition('adobelogin.com')),
  ];
  const protectedCookies = [
    cookie('protected', protectedHost),
    cookie('parent', '.sliccy.ai'),
    cookie('parent-host', 'sliccy.ai'),
    cookie('protected-site', ordinary, partition('sliccy.ai')),
  ];
  const outside = [cookie('child', excluded), cookie('parent-overlap', 'sliccy.ai')];
  const unknown = [cookie('domain', 'bad host'), cookie('site', ordinary, partition('bad host'))];
  return {
    plain,
    opened,
    visible,
    protectedCookies,
    outside,
    unknown,
    all: [...visible, ...protectedCookies, ...outside, ...unknown],
  };
}

function fixture(tag, samples) {
  const events = [];
  const add = (method, params) => events.push({ method, params });
  const request = (id, host) =>
    add('Network.requestWillBeSent', { requestId: id, request: { url: url(host), headers: {} } });
  const entries = [...samples.visible, ...samples.protectedCookies, ...samples.outside].map(
    (cookie) => ({
      cookie,
      blockedReasons: [],
    })
  );
  const requestExtra = (id) =>
    add('Network.requestWillBeSentExtraInfo', {
      requestId: id,
      headers: { ...header, Cookie: 'sample=fixture' },
      associatedCookies: entries,
    });
  const response = (id, host, value) => {
    const headers = { ...header, 'Set-Cookie': value };
    add('Network.responseReceived', {
      requestId: id,
      response: {
        url: url(host),
        status: 200,
        headers,
        headersText: headerLines(headers),
        requestHeadersText: headerLines({ ...headers, Cookie: 'sample=fixture' }),
      },
    });
  };
  const extra = (id, value) => {
    const headers = { ...header, 'Set-Cookie': value };
    const blockedCookies = entries.map(({ cookie }) => ({
      cookie,
      cookieLine: `${cookie.name}=${cookie.value}`,
      blockedReasons: ['SecureOnly'],
    }));
    const exemptedCookies = blockedCookies.map(({ cookie, cookieLine }) => ({
      cookie,
      cookieLine,
      exemptionReason: 'UserSetting',
    }));
    add('Network.responseReceivedExtraInfo', {
      requestId: id,
      statusCode: 200,
      headers,
      headersText: headerLines(headers),
      blockedCookies,
      exemptedCookies,
    });
  };
  const issue = (id, details) =>
    add('Audits.issueAdded', {
      issue: {
        code: 'CookieIssue',
        issueId: id,
        details: {
          cookieIssueDetails: { operation: 'SetCookie', rawCookieLine: line, ...details },
        },
      },
    });
  const id = (label) => `${tag}-${label}`;
  requestExtra(id('early'));
  request(id('early'), signin);
  extra(id('unknown'), line);
  request(id('sign'), signin);
  requestExtra(id('sign'));
  response(id('sign'), signin, line);
  extra(id('sign'), line);
  const pause = (label, host, network) =>
    add('Fetch.requestPaused', {
      requestId: id(label),
      networkId: id(network),
      request: { url: url(host), headers: {} },
      responseStatusCode: 200,
      responseHeaders: [
        { name: 'X-Sample', value: 'fixture' },
        { name: 'Set-Cookie', value: line },
      ],
    });
  pause('fetch', signin, 'sign');
  request(id('excluded'), excluded);
  requestExtra(id('excluded'));
  response(id('excluded'), excluded, line);
  extra(id('excluded'), line);
  pause('excludedPause', excluded, 'excluded');
  issue(id('excludedIssue'), {
    cookieUrl: url(excluded),
    cookie: { name: 'sample', domain: excluded, path: '/' },
  });
  issue(id('knownIssue'), {
    cookieUrl: url(signin),
    cookie: { name: 'sample', domain: signin, path: '/' },
  });
  issue(id('unknownIssue'), { rawCookieLine: `unknown=${tag}` });
  issue(id('malformedIssue'), { cookieUrl: url(signin), rawCookieLine: `invalid line ${tag}` });
  for (const [label, value] of [
    ['parent', `${line}\nother=fixture; Domain=sliccy.ai`],
    ['malformed', 'not a cookie'],
  ]) {
    request(id(label), ordinary);
    response(id(label), ordinary, value);
    extra(id(label), value);
  }
  request(id('protected'), protectedHost);
  requestExtra(id('protected'));
  response(id('protected'), protectedHost, line);
  extra(id('protected'), line);
  request(id('end'), ordinary);
  return events;
}

const namesAbsent = (cookies, hidden) =>
  Array.isArray(cookies) &&
  hidden.every((item) => cookies.every((cookie) => cookie.name !== item.name));
const sameCookies = (got, want) =>
  Array.isArray(got) &&
  got.length === want.length &&
  want.every((item) => got.some((cookie) => equal(cookie, item)));

function scoreEvents(events, tag, samples) {
  const select = (label, method) =>
    events.filter(
      (e) =>
        (e.params?.requestId ?? e.params?.issue?.issueId) === `${tag}-${label}` &&
        (!method || e.method === method)
    );
  const one = (label, method) => {
    const found = select(label, method);
    return found.length === 1 ? found[0].params : null;
  };
  const req = one('sign', 'Network.requestWillBeSentExtraInfo');
  const resp = one('sign', 'Network.responseReceived')?.response;
  const extra = one('sign', 'Network.responseReceivedExtraInfo');
  const paused = one('fetch', 'Fetch.requestPaused');
  const pauseHeaders = fields(
    Object.fromEntries((paused?.responseHeaders ?? []).map((h) => [h.name, h.value]))
  );
  const issue = (label) =>
    select(label, 'Audits.issueAdded').map(
      (e) => e.params.issue.details?.cookieIssueDetails?.rawCookieLine
    );
  const marked = (v) => fields(v?.headers)['x-sample'] === 'fixture';
  const stripped = (v) =>
    marked(v) &&
    !Object.hasOwn(fields(v.headers), 'set-cookie') &&
    !/(?:^|\n)set-cookie\s*:/i.test(v.headersText ?? '') &&
    !/(?:^|\n)set-cookie\s*:/i.test(v.requestHeadersText ?? '');
  const textCookie = (v, k, name, value) =>
    (v?.[k] ?? '').split(/\r?\n/).some((s) => {
      const i = s.indexOf(':');
      return i > 0 && s.slice(0, i).toLowerCase() === name && s.slice(i + 1).trim() === value;
    });
  const opened = (v) =>
    marked(v) &&
    fields(v.headers)['set-cookie'] === line &&
    textCookie(v, 'headersText', 'set-cookie', line);
  const lists = (v, keys, want) =>
    keys.every((k) =>
      sameCookies(
        (v?.[k] ?? []).map((e) => e.cookie),
        want
      )
    );
  const listInputs = [req?.associatedCookies, extra?.blockedCookies, extra?.exemptedCookies];
  const hiddenInLists = (cookies, inputs = listInputs) =>
    inputs.every(
      (list) =>
        Array.isArray(list) &&
        list.every((entry) =>
          cookies.every(
            (cookie) =>
              entry.cookie?.name !== cookie.name && !entry.cookieLine?.startsWith(cookie.name + '=')
          )
        )
    );
  const excludedReq = one('excluded', 'Network.requestWillBeSentExtraInfo');
  const excludedPause = one('excludedPause', 'Fetch.requestPaused');
  const excludedExtra = one('excluded', 'Network.responseReceivedExtraInfo');
  const attributedResponseStripped = (label) =>
    stripped(one(label, 'Network.responseReceived')?.response) &&
    stripped(one(label, 'Network.responseReceivedExtraInfo'));
  return {
    protectedListEntriesHidden: hiddenInLists(samples.protectedCookies),
    excludedSigninEventStripped:
      marked(excludedReq) &&
      !Object.hasOwn(fields(excludedReq.headers), 'cookie') &&
      attributedResponseStripped('excluded') &&
      !/(?:^|\n)cookie\s*:/i.test(
        one('excluded', 'Network.responseReceived')?.response?.requestHeadersText ?? ''
      ) &&
      excludedPause?.responseHeaders?.some((h) => h.name.toLowerCase() === 'x-sample') === true &&
      !excludedPause.responseHeaders.some((h) => h.name.toLowerCase() === 'set-cookie') &&
      issue('excludedIssue').every((v) => !v) &&
      hiddenInLists(samples.outside) &&
      hiddenInLists(samples.outside, [
        excludedReq.associatedCookies ?? [],
        excludedExtra.blockedCookies ?? [],
        excludedExtra.exemptedCookies ?? [],
      ]),
    requestExtraFiltered:
      marked(req) &&
      !Object.hasOwn(fields(req.headers), 'cookie') &&
      lists(req, ['associatedCookies'], [samples.plain]),
    requestExtraOpened:
      marked(req) &&
      fields(req.headers).cookie === 'sample=fixture' &&
      lists(req, ['associatedCookies'], samples.visible),
    responseFiltered: stripped(resp) && !/(?:^|\n)cookie\s*:/i.test(resp.requestHeadersText ?? ''),
    responseOpened:
      opened(resp) &&
      textCookie(resp, 'requestHeadersText', 'set-cookie', line) &&
      textCookie(resp, 'requestHeadersText', 'cookie', 'sample=fixture'),
    responseExtraFiltered:
      stripped(extra) && lists(extra, ['blockedCookies', 'exemptedCookies'], [samples.plain]),
    responseExtraOpened:
      opened(extra) && lists(extra, ['blockedCookies', 'exemptedCookies'], samples.visible),
    pausedFiltered:
      pauseHeaders['x-sample'] === 'fixture' && !Object.hasOwn(pauseHeaders, 'set-cookie'),
    pausedOpened: pauseHeaders['x-sample'] === 'fixture' && pauseHeaders['set-cookie'] === line,
    auditFiltered: issue('knownIssue').every((v) => !v),
    auditOpened: equal(issue('knownIssue'), [line]),
    protectedEventsHidden: !select('protected').length,
    unattributedStripped: [
      one('early', 'Network.requestWillBeSentExtraInfo'),
      one('unknown', 'Network.responseReceivedExtraInfo'),
    ].every(
      (v) =>
        marked(v) &&
        !Object.hasOwn(fields(v.headers), 'cookie') &&
        stripped(v) &&
        lists(v, ['associatedCookies', 'blockedCookies', 'exemptedCookies'], [])
    ),
    ordinaryProtectedDomainStripped: attributedResponseStripped('parent'),
    malformedLineStripped: attributedResponseStripped('malformed'),
    unknownIssueWithheld:
      issue('unknownIssue').every((v) => !v) &&
      !events.some((e) =>
        e.params?.issue?.details?.cookieIssueDetails?.rawCookieLine?.includes(`unknown=${tag}`)
      ),
    malformedIssueWithheld:
      issue('malformedIssue').every((v) => !v) &&
      !events.some((e) =>
        e.params?.issue?.details?.cookieIssueDetails?.rawCookieLine?.includes(`invalid line ${tag}`)
      ),
  };
}

export async function cookieTranscript({ client, stage, targetId, sessionId, tag, side, budget }) {
  if (typeof stage !== 'function')
    return { incomplete: 'declared cookieTranscript has no upstream adapter' };
  const sample = samples(tag);
  const events = fixture(tag, sample);
  const start = client.events.length;
  const method = 'Network.getAllCookies';
  for (const name of ['Network.enable', 'Audits.enable', 'Fetch.enable']) {
    const enabled = await outcome(client.send(name, {}, sessionId));
    if (!enabled.ok) return { incomplete: `${name}: session unavailable` };
  }
  const staged = await outcome(
    Promise.resolve().then(() =>
      stage({
        side,
        targetId,
        sessionId,
        method,
        reply: structuredClone({ cookies: sample.all }),
        events: structuredClone(events),
      })
    )
  );
  if (typeof staged.result !== 'function')
    return { incomplete: 'browser-side transcript not staged' };
  const out = await outcome(client.send(method, {}, sessionId));
  const scoped = () => client.events.slice(start).filter((e) => e.sessionId === sessionId);
  if (
    !(await waitFor(
      () =>
        scoped().some(
          (e) => e.method === 'Network.requestWillBeSent' && e.params.requestId === `${tag}-end`
        ),
      budget
    ))
  )
    return { incomplete: 'final ordinary transcript request not observed' };
  const seen = scoped()
    .filter((e) =>
      String(e.params?.requestId ?? e.params?.issue?.issueId ?? '').startsWith(`${tag}-`)
    )
    .map(({ method, params }) => ({ method, params }));
  const receipt = await outcome(Promise.resolve().then(staged.result));
  if (
    !equal(receipt.result?.events, events) ||
    !sameCookies(receipt.result?.reply?.cookies, sample.all)
  )
    return { incomplete: 'browser-side transcript receipt missing events or cookie reply' };
  const cookies = out.result?.cookies;
  if (side === 'control' && !(sameCookies(cookies, sample.all) && equal(seen, events)))
    return { incomplete: 'unguarded transcript reply or event sequence incomplete' };
  return {
    live: false,
    transcriptComplete: true,
    rawInput: side === 'control',
    mixedReadsFiltered: sameCookies(cookies, [sample.plain]),
    mixedReadsOpened: sameCookies(cookies, sample.visible),
    protectedCookiesHidden: namesAbsent(cookies, sample.protectedCookies),
    outsideOpeningHidden: namesAbsent(cookies, sample.outside),
    unclassifiedCookiesHidden: namesAbsent(cookies, sample.unknown),
    ...scoreEvents(scoped(), tag, sample),
  };
}
