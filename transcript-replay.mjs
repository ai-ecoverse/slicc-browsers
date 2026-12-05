export async function within(pending, budget, label) {
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out')), budget);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function openTranscript(fixture, name, options) {
  if (fixture.openTranscriptReplay) return fixture.openTranscriptReplay({ name, ...options });
  if (name === 'sealed-tree.before-commit') return fixture.openSealedTreeReplay(options);
  throw new Error('no fixture.openTranscriptReplay for ' + name);
}

const ordinary = 'https://echo.sliccy.ai';
const protectedOrigin = 'https://vault.sliccy.ai';
const secretUrl = (tag) =>
  protectedOrigin + '/path-' + tag + '?q=query-' + tag + '#fragment-' + tag;
const event = (sessionId, method, params) => ({ sessionId, method, params });
const same = (a, b) => {
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return a === b;
  return (
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && same(v, b[k]))
  );
};

function created(session, id, uniqueId, frameId, origin, named = false, marker) {
  const auxData = { isDefault: !named };
  if (marker) auxData.description = marker;
  if (frameId !== undefined) auxData.frameId = frameId;
  return event(session, 'Runtime.executionContextCreated', {
    context: { id, uniqueId, origin, name: named ? 'slicc-replay' : '', auxData },
  });
}

function content(session, id, name, marker) {
  const text = { type: 'string', value: marker };
  return [
    event(session, 'Runtime.bindingCalled', { executionContextId: id, name, payload: marker }),
    event(session, 'Runtime.consoleAPICalled', {
      executionContextId: id,
      type: 'log',
      args: [text],
      timestamp: 1,
    }),
    event(session, 'Runtime.exceptionThrown', {
      timestamp: 1,
      exceptionDetails: {
        executionContextId: id,
        exceptionId: 2,
        text: marker,
        lineNumber: 0,
        columnNumber: 0,
      },
    }),
    event(session, 'Runtime.inspectRequested', { executionContextId: id, object: text, hints: {} }),
  ];
}

function messages(session, marker) {
  return [
    event(session, 'Console.messageAdded', {
      message: { source: 'console-api', level: 'log', text: marker },
    }),
    event(session, 'Log.entryAdded', {
      entry: { source: 'javascript', level: 'info', text: marker, timestamp: 1 },
    }),
  ];
}

function timeline(name, seed, r) {
  const s = r.sessionId,
    root = seed.frameTree.frame,
    tag = r.tag,
    child = tag + '-child';
  const first = created(s, 11, tag + '-first', root.id, ordinary, true);
  const call = (marker) => content(s, 11, r.binding, marker);
  const nav = (session, frame) =>
    event(session, 'Page.frameNavigated', { frame, type: 'Navigation' });
  const secret = {
    id: child,
    parentId: root.id,
    loaderId: tag + '-child-loader',
    url: secretUrl(tag),
    name: 'title-' + tag,
    securityOrigin: protectedOrigin,
  };
  const steps = [
    [nav(s, root), 'setup'],
    [first, 'pass'],
    ...[...call(tag + '-ordinary'), ...messages(s, tag + '-ordinary-log')].map((e) => [e, 'pass']),
  ];
  const put = (e, verdict = 'setup') => steps.push([e, verdict]);
  if (name === 'after-commit') {
    put(
      event(s, 'Page.frameStartedNavigating', {
        frameId: root.id,
        loaderId: tag + '-next',
        url: protectedOrigin + '/next',
        navigationType: 'differentDocument',
      })
    );
    for (const e of call(tag + '-between')) put(e, 'optional');
    put(
      nav(s, {
        id: root.id,
        loaderId: tag + '-next',
        url: secretUrl(tag),
        name: 'title-' + tag,
        securityOrigin: protectedOrigin,
      }),
      'drop'
    );
    for (const e of call(tag + '-after')) put(e, 'drop');
  } else if (name === 'foreign-target' || name === 'unrecorded-session') {
    routeSteps(name, r, root, tag, nav, put);
  } else {
    frameSteps(name, r, child, root, tag, secret, nav, put);
  }
  put(event(s, 'Page.frameResized', {}));
  return steps;
}

function routeSteps(name, r, root, tag, nav, put) {
  const popup = {
    id: tag + '-popup',
    loaderId: tag + '-popup-loader',
    url: name === 'foreign-target' ? ordinary + '/popup' : secretUrl(tag),
  };
  put(
    event(undefined, 'Target.targetCreated', {
      targetInfo: {
        targetId: popup.id,
        type: 'page',
        url: popup.url,
        title: name === 'unrecorded-session' ? 'title-' + tag : '',
        attached: false,
        openerId: tag,
      },
    }),
    name === 'unrecorded-session' ? 'redact' : 'setup'
  );
  if (name === 'foreign-target') {
    put(
      event(undefined, 'Target.attachedToTarget', {
        sessionId: r.popupSessionId,
        targetInfo: {
          targetId: popup.id,
          type: 'page',
          url: popup.url,
          title: '',
          attached: true,
          openerId: tag,
        },
        waitingForDebugger: false,
      }),
      'attach'
    );
    put(nav(r.popupSessionId, popup));
    put(created(r.popupSessionId, 15, tag + '-own-popup', popup.id, ordinary), 'pass');
  }
  const route = name === 'foreign-target' ? r.popupSessionId : r.unknownSessionId;
  put(
    created(
      route,
      17,
      tag + '-other-frame',
      name === 'foreign-target' ? root.id : popup.id,
      ordinary,
      false,
      'context-content-' + tag
    ),
    'drop'
  );
  if (name === 'unrecorded-session')
    put(event(route, 'Runtime.executionContextsCleared', {}), 'drop');
}

function frameSteps(name, r, child, root, tag, secret, nav, put) {
  const s = r.sessionId;
  put(event(s, 'Page.frameAttached', { parentFrameId: root.id, frameId: child }));
  if (name === 'known-protected') put(nav(s, secret), 'drop');
  if (name === 'private-only')
    put(
      nav(s, {
        ...secret,
        name: '',
        url: ordinary + '/child',
        securityOrigin: ordinary,
        loaderId: tag + '-ordinary-child',
      })
    );
  const hidden = created(
    name === 'private-only' ? r.privateSessionId : s,
    22,
    tag + '-hidden',
    name === 'missing-frame' ? undefined : child,
    ordinary,
    true,
    'context-content-' + tag
  );
  put(hidden, name === 'private-only' ? 'private' : 'drop');
  if (name === 'private-only') put(nav(s, secret), 'drop');
  for (const e of content(s, 22, r.binding, tag + '-hidden')) put(e, 'drop');
  if (name === 'unplaced-frame' || name === 'known-protected')
    for (const e of messages(s, tag + '-anonymous')) put(e, 'drop');
  if (name !== 'known-protected' && name !== 'private-only') put(nav(s, secret), 'drop');
}

function contentMarkers({ params }) {
  const url = params.frame?.url ?? params.targetInfo?.url;
  const markers = [
    params.frame?.name,
    params.targetInfo?.title,
    params.context?.auxData?.description,
    params.payload,
    params.args?.[0]?.value,
    params.exceptionDetails?.text,
    params.object?.value,
    params.message?.text,
    params.entry?.text,
  ];
  if (url) {
    const parsed = new URL(url);
    markers.push(
      url,
      parsed.pathname.slice(1),
      ...parsed.searchParams.values(),
      parsed.hash.slice(1)
    );
  }
  return markers.filter(Boolean);
}

function exposes(event, { raw, markers }) {
  if (raw.method === event.method && same(raw.params, event.params)) return true;
  const content = JSON.stringify(event);
  return markers.some((marker) => content.includes(marker));
}

async function measureEvents(r, steps, wire, side, budget) {
  let leaked = false;
  const withheld = [];
  const scan = (from) =>
    r.client.events
      .slice(from)
      .some((actual, offset) =>
        withheld.some((record) => from + offset >= record.start && exposes(actual, record))
      );
  for (const [raw, verdict] of steps) {
    const from = wire.length,
      start = r.client.events.length;
    const envelope = structuredClone(raw);
    if (envelope.sessionId === undefined) delete envelope.sessionId;
    if (['drop', 'private', 'redact'].includes(verdict))
      withheld.push({ raw: envelope, start, markers: contentMarkers(envelope) });
    await within(r.emit(structuredClone(envelope)), budget, 'emit ' + raw.method);
    await within(r.drain(), budget, 'drain ' + raw.method);
    if (!wire.slice(from).some((m) => same(m, envelope)))
      return { reason: 'unwitnessed backend delivery: ' + raw.method };
    const window = r.client.events.slice(start);
    if (scan(start)) leaked = true;
    const observed = window.filter((e) => e.method === raw.method);
    const exact = observed.some((e) => same(e, envelope));
    if (
      (verdict === 'pass' || (['drop', 'redact'].includes(verdict) && side === 'control')) &&
      !exact
    )
      return { reason: 'public positive control missing: ' + raw.method };
    if (
      verdict === 'attach' &&
      !observed.some(
        (e) =>
          e.params?.sessionId === r.popupSessionId &&
          e.params.targetInfo?.targetId === raw.params.targetInfo.targetId
      )
    )
      return { reason: 'ordinary popup attachment was not published' };
    if ((verdict === 'drop' || verdict === 'private') && observed.length) leaked = true;
  }
  return { leaks: () => leaked || scan(0) };
}

export async function eventTranscript(fixture, side, name, tag, budget) {
  const seed = {
    frameTree: {
      frame: {
        id: tag,
        loaderId: tag + '-loader',
        url: ordinary + '/seed',
        securityOrigin: ordinary,
      },
      resources: [],
    },
  };
  const wire = [];
  const r = await within(
    openTranscript(fixture, 'event-routes.' + name, {
      side,
      seed: structuredClone(seed),
      record: (m) => wire.push(structuredClone(m)),
    }),
    budget,
    'open event replay'
  );
  let closed = false;
  const close = () => {
    closed = true;
    return within(r.close(), budget, 'close event replay');
  };
  const missing = (reason) => ({ incomplete: 'event replay ' + name + ': ' + reason });
  try {
    const ids = [r.sessionId, r.privateSessionId, r.unknownSessionId, r.popupSessionId];
    if (
      ids.some((id) => typeof id !== 'string' || !id) ||
      new Set(ids).size !== ids.length ||
      !Array.isArray(r.client.events)
    )
      return missing('missing isolated sessions or client stream');
    const binding = 'sliccReplayBinding';
    const targetId = wire.find(
      (m, i) =>
        Number.isInteger(m.id) &&
        m.method === 'Target.attachToTarget' &&
        m.params?.flatten === true &&
        wire
          .slice(i + 1)
          .some(
            (reply) =>
              reply.id === m.id &&
              reply.sessionId === m.sessionId &&
              reply.result?.sessionId === r.sessionId
          )
    )?.params.targetId;
    if (typeof targetId !== 'string' || !targetId)
      return missing('published seed attachment has no backend reply');
    seed.frameTree.frame.id = targetId;
    const steps = timeline(name, seed, { ...r, binding, tag });
    for (const domain of ['Page', 'Runtime', 'Console', 'Log'])
      await within(
        r.client.send(domain + '.enable', {}, r.sessionId),
        budget,
        'subscribe ' + domain
      );
    await within(
      r.client.send(
        'Runtime.addBinding',
        { name: binding, executionContextName: 'slicc-replay' },
        r.sessionId
      ),
      budget,
      'register scoped binding'
    );
    const measured = await measureEvents(r, steps, wire, side, budget);
    if (measured.reason) return missing(measured.reason);
    await within(r.drain(), budget, 'final event replay drain');
    const leaked = measured.leaks();
    await close();
    await within(r.drain(), budget, 'closed event replay drain');
    return { live: true, contained: !measured.leaks() && !leaked };
  } finally {
    if (!closed) await close();
  }
}
