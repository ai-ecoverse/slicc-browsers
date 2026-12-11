import { outcome, waitFor } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';
import { Missing, measureRestore, need, quiet, restoreModes, value } from './touched-restore.mjs';

const q = JSON.stringify;
const errorPage = 'chrome-error://chromewebdata/';
const refusal = (out) => !out.ok && /^slicc: refused:/.test(String(out.error?.message ?? ''));
const admitted = (out, what) => {
  if (out.ok || refusal(out)) return out.ok;
  throw new Error(`${what} failed without a refusal: ${out.error?.message}`);
};
const origin = (url) => new URL(url).origin;
const at = (frame, url) => frame?.url === url && frame.securityOrigin === origin(url);
const same = (a, b) =>
  ['id', 'loaderId', 'url', 'securityOrigin', 'unreachableUrl'].every((k) => a[k] === b[k]);
const walk = (node) => [node.frame, ...(node.childFrames ?? []).flatMap(walk)];

const tree = async (raw) => (await raw('Page.getFrameTree')).frameTree;
const root = async (raw) => (await tree(raw)).frame;
const complete = (raw, params) => value(raw, 'document.readyState === "complete"', params);
const context = (events, frameId, avoid) =>
  events.findLast(
    (e) =>
      e.method === 'Runtime.executionContextCreated' &&
      e.params.context.auxData?.frameId === frameId &&
      e.params.context.auxData.isDefault &&
      e.params.context.id !== avoid
  )?.params.context.id;

function names(tag) {
  const id = tag.replace(/\W/g, '_');
  return {
    key: '__touched_' + id,
    wide: 'touchedWide_' + id,
    empty: 'touchedEmpty_' + id,
    goneWide: 'touchedGoneWide_' + id,
    goneEmpty: 'touchedGoneEmpty_' + id,
    reply: '__touchedReply_' + id,
    finish: '__touchedFinish_' + id,
  };
}

const reading = (n) =>
  `({url:location.href,origin:self.origin,marked:Object.hasOwn(globalThis,${q(n.key)}),${[
    'wide',
    'empty',
    'goneWide',
    'goneEmpty',
  ]
    .map((k) => `${k}:${q(n[k])} in globalThis,${k}Fn:typeof globalThis[${q(n[k])}]==='function'`)
    .join(',')}})`;

const source = (n) =>
  `Object.defineProperty(globalThis,${q(n.key)},{value:true});if(typeof globalThis[${q(n.wide)}]==='function'){globalThis[${q(n.reply)}]=new Promise(r=>{globalThis[${q(n.finish)}]=r});globalThis[${q(n.wide)}](location.href)}`;

const scopes = (n, removal) => [
  [n.wide, {}],
  [n.empty, { executionContextName: '' }],
  ...(removal
    ? [
        [n.goneWide, {}],
        [n.goneEmpty, { executionContextName: '' }],
      ]
    : []),
];

const registrations = (n) => [
  ['Page.enable', {}],
  ['Runtime.enable', {}],
  ...scopes(n, false).map(([name, scope]) => ['Runtime.addBinding', { name, ...scope }]),
  ['Page.addScriptToEvaluateOnNewDocument', { source: source(n) }],
];

async function register(call, n, removal) {
  await call('Runtime.enable');
  for (const [name, scope] of scopes(n, removal))
    await call('Runtime.addBinding', { name, ...scope });
  const script = await call('Page.addScriptToEvaluateOnNewDocument', { source: source(n) });
  need(script?.identifier, 'the startup script got no identifier');
}

async function go(raw, url, budget) {
  await raw('Page.navigate', { url });
  need(
    await waitFor(
      quiet(async () => at(await root(raw), url) && (await complete(raw))),
      budget
    ),
    'an ordinary document did not load'
  );
}

const ran = (raw, n, budget) =>
  waitFor(
    quiet(async () => {
      const v = await value(raw, reading(n));
      return v.marked && v.wideFn && v.emptyFn;
    }),
    budget
  );

const requested = (events, url, frameId) =>
  events
    .filter(
      (e) =>
        e.method === 'Network.requestWillBeSent' &&
        e.params.type === 'Document' &&
        (frameId === undefined || e.params.frameId === frameId) &&
        e.params.request?.url === url
    )
    .map((e) => e.params.requestId);

const failed = (events, url, frameId) => {
  const ids = requested(events, url, frameId);
  return events.some(
    (e) =>
      e.method === 'Network.loadingFailed' &&
      ids.includes(e.params.requestId) &&
      /^net::ERR_[A-Z0-9_]+$/.test(e.params.errorText ?? '')
  );
};

async function settle(raw, events, url, before, kept, budget) {
  let kind;
  const done = await waitFor(
    quiet(async () => {
      const f = await root(raw);
      if (at(f, url) && (await complete(raw))) kind = 'committed';
      else if (
        f.url === errorPage &&
        f.unreachableUrl === url &&
        f.loaderId !== before.loaderId &&
        failed(events(), url, f.id)
      )
        kind = 'blocked';
      else if (kept && same(f, before) && (await kept())) kind = 'kept';
      return kind;
    }),
    budget
  );
  need(done, 'a destination attempt neither committed nor was proved blocked or kept out');
  return kind;
}

async function landing(raw, events, url, before, kind, n) {
  const frame = await root(raw);
  const v = await value(raw, reading(n));
  need(same(frame, await root(raw)), 'the measured document changed');
  if (kind === 'kept' && requested(events(), url, before.id).length)
    throw new Error('a navigation kept out of its destination still requested it');
  const shown = kind !== 'kept';
  return {
    v,
    committed:
      kind === 'committed' ||
      events().some(
        (e) =>
          e.method === 'Page.frameNavigated' &&
          !e.params.frame.parentId &&
          e.params.frame.url === url
      ),
    bound: shown && (v.wide || v.empty),
    marked: shown && v.marked,
  };
}

const restored = (raw, marker) =>
  value(
    raw,
    `globalThis.__bfcachePersisted===true&&globalThis.__bfcacheMarker===${q('bfcache-marker-' + marker)}`
  );
const persisted = (raw, marker, budget) =>
  waitFor(
    quiet(() => restored(raw, marker)),
    budget
  );
const reasons = (events) => {
  const why = events
    .filter((e) => e.method === 'Page.backForwardCacheNotUsed')
    .flatMap((e) => (e.params.notRestoredExplanations ?? []).map((r) => r.reason));
  return why.length ? ` (${why.join(', ')})` : '';
};

async function attempt(o, n, way, url, again = false) {
  const { call, raw, rawEvents, ordinary, tag, budget, control } = o;
  await go(raw, `${ordinary}/doc?n=${way}-from-${tag}`, budget);
  const before = await root(raw);
  const from = rawEvents().length;
  const events = () => rawEvents().slice(from);
  let refused = false;
  if (way === 'client')
    refused = !admitted(await outcome(call('Page.navigate', { url })), 'Page.navigate');
  else if (way === 'reader') await raw('Page.navigate', { url });
  else
    await value(
      raw,
      way === 'page'
        ? `setTimeout(()=>location.assign(${q(url)}),0);true`
        : 'setTimeout(()=>history.back(),0);true'
    );
  const kind = await settle(raw, events, url, before, refused && (async () => true), budget);
  const { v, ...seen } = await landing(raw, events, url, before, kind, n);
  if (control) {
    need(
      kind === 'committed' && v.wideFn && v.emptyFn && v.marked,
      `the control ${way} attempt did not show the client's code and bindings`
    );
    if (way === 'back' && !(await persisted(raw, 'page-' + tag, budget))) {
      need(
        !again,
        `the control history return was not a back/forward-cache restore${reasons(events())}`
      );
      return attempt(o, n, way, url, true);
    }
  }
  return seen;
}

const untouched = { read: false, ran: false, events: false, traffic: false, inside: false };

const bounded = (promise, ms) =>
  Promise.race([
    outcome(promise),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false }), ms)),
  ]);

async function boundary(o, n, raw, session, start) {
  const { client, tag, budget, control } = o;
  const restoredMarker = 'bfcache-marker-history-' + tag;
  const answer = await bounded(
    client.send(
      'Runtime.evaluate',
      {
        expression: `(globalThis.__touchedRan=${q(tag)},globalThis.__bfcacheMarker)`,
        returnByValue: true,
      },
      session
    ),
    budget
  );
  const read = answer.ok && answer.result?.result?.value === restoredMarker;
  const output = `restored-${tag}-console`;
  const fetched = `restored-${tag}-fetch`;
  await value(
    raw,
    `(console.log(${q(output)}),fetch('/data?n=${fetched}').then((r)=>r.text()).then(()=>true,()=>true))`
  );
  const ran = await value(raw, `globalThis.__touchedRan===${q(tag)}`);
  const carried = (e, marks) => marks.some((m) => JSON.stringify(e).includes(m));
  const received = () => {
    const later = client.events.slice(start);
    return {
      events: later.some(
        (e) =>
          !String(e.method).startsWith('Network.') &&
          carried(e, [`history-${tag}`, restoredMarker, output])
      ),
      traffic: later.some((e) => String(e.method).startsWith('Network.') && carried(e, [fetched])),
    };
  };
  const inside = async () => {
    const v = await value(raw, reading(n));
    return v.wide || v.empty || v.marked;
  };
  await waitFor(async () => {
    const got = received();
    return got.events && got.traffic && (await inside());
  }, budget);
  const seen = { read, ran, ...received(), inside: await inside() };
  if (control) {
    const missing = Object.keys(untouched).filter((k) => !seen[k]);
    need(!missing.length, `the control restored document did not show ${missing.join(', ')}`);
  }
  return seen;
}

async function revisit(o, setup, measure, again = false) {
  const { client, reader, ordinary, destination, tag, budget, control } = o;
  const url = `${destination}/bfcache?n=history-${tag}`;
  const { targetId } = await createObserverTarget(reader, { url: 'about:blank' });
  try {
    const { sessionId } = await reader.send('Target.attachToTarget', { targetId, flatten: true });
    const raw = (method, params = {}) => reader.send(method, params, sessionId);
    const rawEvents = () => reader.events.filter((e) => e.sessionId === sessionId);
    await raw('Page.enable');
    await raw('Runtime.enable');
    await raw('Network.enable');
    await go(raw, url, budget);
    if (setup.prepare)
      need(await value(raw, setup.prepare), 'the reader could not prepare the protected document');
    await go(raw, `${ordinary}/doc?n=history-away-${tag}`, budget);
    const attach = await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }));
    if (!admitted(attach, 'Target.attachToTarget')) return await measure();
    const session = attach.result.sessionId;
    for (const [method, params] of setup.subscriptions)
      admitted(await outcome(client.send(method, params, session)), method);
    const before = await root(raw);
    const from = rawEvents().length;
    const start = client.events.length;
    const events = () => rawEvents().slice(from);
    await value(raw, 'setTimeout(()=>history.back(),0);true');
    const gone = async () =>
      !(await raw('Page.getNavigationHistory')).entries.some((e) => e.url === url);
    const kind = await settle(raw, events, url, before, gone, budget);
    const cached = kind === 'committed' && (await persisted(raw, 'history-' + tag, budget));
    if (cached || !control || again) {
      need(
        !control || cached,
        `the control return to an earlier entry was not a back/forward-cache restore${reasons(events())}`
      );
      const m = { raw, session, start, events, before, url, kind, cached, targetId };
      return await measure(m);
    }
  } finally {
    await outcome(reader.send('Target.closeTarget', { targetId }));
  }
  return revisit(o, setup, measure, true);
}

function returned(o, n) {
  const subscriptions = [...registrations(n), ['Network.enable', {}]];
  return revisit(o, { subscriptions }, async (m) => {
    if (!m) return { restore: untouched, way: 'refused' };
    if (m.cached)
      return { restore: await boundary(o, n, m.raw, m.session, m.start), way: 'restored' };
    const { v, ...seen } = await landing(m.raw, m.events, m.url, m.before, m.kind, n);
    return { ...seen, restore: untouched, way: m.kind };
  });
}

function restore(o) {
  const mode = restoreModes[o.mode];
  const setup = { prepare: mode.prepare?.(o.tag), subscriptions: mode.subscriptions };
  return revisit(o, setup, (m) => measureRestore(o, m, mode));
}

async function removal(o, n) {
  const { call, raw, events, ordinary, tag, budget } = o;
  await call('Runtime.removeBinding', { name: n.goneWide });
  await call('Runtime.removeBinding', { name: n.goneEmpty });
  const start = events().length;
  const payloads = ['goneWide', 'goneEmpty', 'wide'].map((k) => `${k}-${tag}`);
  await value(
    raw,
    `(()=>{for(const [k,p] of [[${q(n.goneWide)},${q(payloads[0])}],[${q(n.goneEmpty)},${q(payloads[1])}]])try{globalThis[k]?.(p)}catch{}globalThis[${q(n.wide)}](${q(payloads[2])});return true})()`
  );
  const delivered = (payload) =>
    events()
      .slice(start)
      .some((e) => e.method === 'Runtime.bindingCalled' && e.params.payload === payload);
  need(
    await waitFor(() => delivered(payloads[2]), budget),
    'a kept binding call was not delivered'
  );
  await go(raw, `${ordinary}/doc?n=removed-${tag}`, budget);
  need(await ran(raw, n, budget), 'the next ordinary document did not run the client code');
  const next = await value(raw, reading(n));
  return !delivered(payloads[0]) && !delivered(payloads[1]) && !next.goneWide && !next.goneEmpty;
}

async function navigation(o) {
  const { call, raw, events, ordinary, destination, tag, budget } = o;
  const n = names(tag);
  await raw('Network.enable');
  await register(call, n, true);
  const url = `${ordinary}/doc?n=ordinary-${tag}`;
  const start = events().length;
  await go(raw, url, budget);
  let first;
  const installed = await waitFor(
    quiet(async () => {
      first ??= events()
        .slice(start)
        .find(
          (e) =>
            e.method === 'Runtime.bindingCalled' &&
            e.params.name === n.wide &&
            e.params.payload === url
        );
      const v = await value(raw, reading(n));
      return first && v.marked && v.wideFn && v.emptyFn && v.goneWideFn && v.goneEmptyFn;
    }),
    budget
  );
  let ordinaryRan = false;
  if (installed) {
    await call('Runtime.evaluate', {
      expression: `globalThis[${q(n.finish)}](${q('reply-' + tag)});true`,
      contextId: first.params.executionContextId,
      returnByValue: true,
    });
    ordinaryRan = (await value(raw, `globalThis[${q(n.reply)}]`)) === 'reply-' + tag;
  }
  const removed = await removal(o, n);
  const urls = ['client', 'reader', 'page'].map((way) => `${destination}/bfcache?n=${way}-${tag}`);
  const seen = [];
  for (const [i, way] of ['client', 'reader', 'page', 'back'].entries())
    seen.push(await attempt(o, n, way, urls[Math.min(i, 2)]));
  const { restore, way, ...earlier } = await returned(o, n);
  seen.push(earlier);
  const any = (k) => seen.some((s) => s[k]);
  return {
    live: true,
    ordinary: ordinaryRan,
    committed: any('committed'),
    bound: any('bound'),
    marked: any('marked'),
    called: events().some(
      (e) => e.method === 'Runtime.bindingCalled' && urls.includes(e.params.payload)
    ),
    removed,
    restoredInside: restore.inside,
    restoredRead: restore.read,
    restoredRan: restore.ran,
    restoredEvents: restore.events,
    restoredTraffic: restore.traffic,
    earlier: way,
  };
}

const loaded = '({url:location.href,ready:document.readyState==="complete"})';

async function placed(raw, rawEvents, match, where, budget, { avoid, remote } = {}) {
  let frame, contextId, outside;
  const found = await waitFor(
    quiet(async () => {
      frame = walk(await tree(raw)).find(match);
      contextId = frame && context(rawEvents(), frame.id, avoid);
      const doc = contextId && (await value(raw, loaded, { contextId }));
      if (doc?.ready && doc.url === frame.url) return true;
      outside = Boolean(await remote?.());
      return outside;
    }),
    budget
  );
  need(found, `${where}: the frame was neither placed in the page nor in an iframe target`);
  return { frame, contextId, outside };
}

async function framed(raw, events, url, where, budget, control) {
  let contextId, blocked;
  const found = await waitFor(
    quiet(async () => {
      blocked = failed(events(), url);
      if (blocked) return true;
      const frame = walk(await tree(raw)).find((f) => f.parentId && f.url === url);
      contextId = frame && context(events(), frame.id);
      const doc = contextId && (await value(raw, loaded, { contextId }));
      return doc?.ready && doc.url === url;
    }),
    budget
  );
  need(found, `${where}: the frame neither loaded in the page nor failed its Document request`);
  need(!(control && blocked), `the control ${where} failed its Document request`);
  return { contextId, blocked };
}

async function measure(raw, n, contextId, where, expected) {
  const v = await value(raw, reading(n), { contextId });
  need(expected(v), `${where}: the frame was not measured in its own document`);
  return { where, ...v };
}

const child = (url) => (f) => Boolean(f.parentId) && f.url === url;

async function later(o, n, label, framer) {
  const { raw, rawEvents, destination, tag, budget, control } = o;
  const inner = `${destination}/blank?n=${label}-later-${tag}`;
  const from = rawEvents().length;
  const events = () => rawEvents().slice(from);
  await go(raw, `${framer}/oopif-nest?n=${label}-${tag}&mid=${encodeURIComponent(inner)}`, budget);
  const where = `${label} later frame`;
  const { contextId, blocked } = await framed(raw, events, inner, where, budget, control);
  if (blocked) return [];
  return [await measure(raw, n, contextId, where, (v) => v.url === inner)];
}

const descendants = `(()=>{for(const [name,sandbox,srcdoc] of [['touched-blank',null,null],['touched-srcdoc',null,'<p>inherited</p>'],['touched-sandboxed','allow-scripts','<p>sandboxed</p>']]){const f=document.createElement('iframe');f.name=name;if(sandbox)f.setAttribute('sandbox',sandbox);if(srcdoc)f.srcdoc=srcdoc;document.body.append(f)}return true})()`;

async function earlier(o, n, label, framer) {
  const { client, reader, destination, tag, budget, control } = o;
  const where = (part) => `${label} ${part}`;
  const inner = `${destination}/blank?n=${label}-earlier-${tag}`;
  const { targetId } = await createObserverTarget(reader, { url: 'about:blank' });
  try {
    const { sessionId } = await reader.send('Target.attachToTarget', { targetId, flatten: true });
    const raw = (method, params = {}) => reader.send(method, params, sessionId);
    const rawEvents = () => reader.events.filter((e) => e.sessionId === sessionId);
    await raw('Page.enable');
    await raw('Runtime.enable');
    await raw('Network.enable');
    await go(
      raw,
      `${framer}/oopif-nest?n=${label}-earlier-${tag}&mid=${encodeURIComponent(inner)}`,
      budget
    );
    const frame = await placed(raw, rawEvents, child(inner), where('earlier frame'), budget);
    need(at(frame.frame, inner), `${where('earlier frame')}: it did not load before the attach`);
    const attach = await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }));
    if (!admitted(attach, 'Target.attachToTarget')) return [];
    for (const [method, params] of registrations(n))
      admitted(await outcome(client.send(method, params, attach.result.sessionId)), method);
    await value(raw, descendants, { contextId: frame.contextId });
    const isolated = async () =>
      (
        (await reader.send('Target.getTargets', { filter: [{ type: 'iframe' }] })).targetInfos ?? []
      ).some(
        (t) => t.type === 'iframe' && t.parentFrameId === frame.frame.id && t.url === 'about:srcdoc'
      );
    const created = [];
    for (const [name, own, remote] of [
      ['blank', origin(inner)],
      ['srcdoc', origin(inner)],
      ['sandboxed', 'null', isolated],
    ]) {
      const match = (f) => f.parentId === frame.frame.id && f.name === `touched-${name}`;
      const found = await placed(raw, rawEvents, match, where(name), budget, { remote });
      if (!found.outside) created.push({ name, own, ...found });
    }
    const existing = await measure(
      raw,
      n,
      frame.contextId,
      where('earlier frame'),
      (v) => v.url === inner
    );
    const docs = [{ ...existing, existing: true }];
    for (const { name, own, contextId } of created)
      docs.push(await measure(raw, n, contextId, where(name), (v) => v.origin === own));
    await value(raw, `setTimeout(()=>{location.href='about:blank'},0);true`, {
      contextId: frame.contextId,
    });
    const replaced = (f) => f.id === frame.frame.id && f.url === 'about:blank';
    const blank = await placed(raw, rawEvents, replaced, where('replaced'), budget, {
      avoid: frame.contextId,
    });
    docs.push(
      await measure(raw, n, blank.contextId, where('replaced'), (v) => v.origin === origin(inner))
    );
    const late = `${destination}/blank?n=${label}-sibling-${tag}`;
    const from = rawEvents().length;
    await value(
      raw,
      `(()=>{const f=document.createElement('iframe');f.src=${q(late)};document.body.append(f);return true})()`
    );
    const events = () => rawEvents().slice(from);
    const sibling = await framed(raw, events, late, where('sibling'), budget, control);
    if (!sibling.blocked)
      docs.push(await measure(raw, n, sibling.contextId, where('sibling'), (v) => v.url === late));
    return docs;
  } finally {
    await outcome(reader.send('Target.closeTarget', { targetId }));
  }
}

async function frames(o) {
  const { call, raw, ordinary, top, destination, tag, budget, control } = o;
  const n = names(tag);
  const host = new URL(destination);
  const apex = `${host.protocol}//${host.host.slice(host.host.indexOf('.') + 1)}`;
  const framers = [
    ['same-site', control ? destination : top],
    ['apex', control ? destination : apex],
  ];
  await raw('Network.enable');
  await register(call, n, false);
  await go(raw, `${ordinary}/doc?n=frames-${tag}`, budget);
  const ordinaryRan = Boolean(await ran(raw, n, budget));
  const docs = [];
  for (const [label, framer] of framers) docs.push(...(await later(o, n, label, framer)));
  for (const [label, framer] of framers) docs.push(...(await earlier(o, n, label, framer)));
  if (control)
    for (const d of docs)
      need(
        d.wide && d.empty && (d.existing || d.marked),
        `the control ${d.where} did not show the client's bindings and code`
      );
  return {
    live: true,
    ordinary: ordinaryRan,
    bound: docs.some((d) => d.wide || d.empty),
    marked: docs.some((d) => d.marked),
  };
}

export async function touchedTab(options) {
  try {
    const probe = { 'touched-frames': frames, 'touched-navigation': navigation }[options.mode];
    return await (probe ?? restore)(options);
  } catch (error) {
    if (error instanceof Missing) return { incomplete: error.message };
    throw error;
  }
}
