import { fixtureClient, prepareFixture } from './fixture-client.mjs';

export { fixtureClient };

import { bfcacheRestore } from './bfcache-restore.mjs';
import { bindingHistory } from './binding-lifecycle.mjs';
import { clientTools } from './client-tools.mjs';
import { closeProtectedShape } from './close-protected-shape.mjs';
import { commandScope } from './command-scope.mjs';
import {
  BrowserGenerations,
  bindContextTransport,
  ContextLifecycle,
  ContextPremise,
  closeContextOwner,
  retireBrowser,
} from './context-lifecycle.mjs';
import { cookiePlant } from './cookie-plant.mjs';
import { extensionFrame, protectedRefusal } from './extension-frame.mjs';
import { DEFAULT_EXTENSION_WORLD_ID, extensionWorld } from './extension-world.mjs';
import { failedReadDocument } from './failed-read-document.mjs';
import { frameRead } from './frame-read.mjs';
import {
  beacon,
  browserContextStep,
  browserStorageStep,
  canary,
  cookieStorageRow,
  debuggerCleanup,
  debuggerPaused,
  expand,
  hop,
  inapplicable,
  isRefusal,
  knownOrigins,
  lacksRawCdp,
  loadedAfter,
  originDefaults,
  outcome,
  owned,
  parseURL,
  refusalError,
  removedStepReason,
  summary as report,
  result,
  skipReason,
  steps,
  trustedClientOnly,
  waitFor,
} from './guard-driver.mjs';
import { historyLock } from './history-lock.mjs';
import { mixedPage } from './mixed-page.mjs';
import { createObserverTarget, discoveryViolation } from './observer-target.mjs';
import { protectedErrorPage } from './protected-error-page.mjs';
import { protectedParentIframes } from './protected-parent-iframes.mjs';
import {
  leftoverPersistentWorker,
  persistentWorkerTypes,
  prepareWorkerHost,
  probeHarnessIncomplete,
  probeWorkerSessions,
  protectedWorker,
  releasePersistentWorkerSessions,
  workerTypeForKind,
} from './protected-worker.mjs';
import { redirectSecret } from './redirect-secret.mjs';
import { sealedAttach } from './sealed-attach.mjs';
import { signInHold } from './sign-in-hold.mjs';
import { canonicalURL, unparseableURLs } from './unparseable-url.mjs';

export { leftoverPersistentWorker, releasePersistentWorkerSessions, workerTypeForKind };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const explicitVector = (vector) => (vector.requires ?? []).includes('explicitAttach');
const discoveryMethods = [
  'Target.targetCreated',
  'Target.targetInfoChanged',
  'Target.attachedToTarget',
];
const controlPremises = ['discovered', 'listed', 'attachSession', 'reachable'];
const unguardedPremises = [
  'workerAttached',
  'workerReachable',
  'workerDiscovered',
  'workerEvents',
  'workerTraffic',
];
const clientTabRows = new Set([
  'C3.protected-worker-dedicated.client-tab',
  'C3.protected-worker-framed.client-tab',
  'C3.protected-worker-dedicated.discovery-off.client-tab',
  'C3.protected-worker-dedicated.discovery-pages.client-tab',
]);
const discoveryChangeRows = new Set([
  'C3.protected-worker-dedicated.discovery-off',
  'C3.protected-worker-dedicated.discovery-pages',
  'C3.protected-worker-dedicated.discovery-off.client-tab',
  'C3.protected-worker-dedicated.discovery-pages.client-tab',
]);
const workerHostRows = new Set([
  'C3.protected-worker-dedicated',
  'C3.protected-worker-framed',
  'C3.protected-worker-dedicated.client-tab',
  'C3.protected-worker-framed.client-tab',
  ...discoveryChangeRows,
]);
const workerListingRows = new Set([
  'C3.protected-worker-dedicated.listed',
  'C3.protected-worker-dedicated.discovered',
  'C3.protected-worker-shared.listed',
  'C3.protected-worker-shared.discovered',
  'C3.protected-worker-framed.listed',
  'C3.protected-worker-framed.discovered',
  ...discoveryChangeRows,
]);
const exclusive = ['stockSetup', 'syntheticAutoAttach'];

const escapes = /(?:%[0-9a-f]{2})+/gi;
const bytes = (run) =>
  run.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
const decodedRun = (run) => {
  try {
    return decodeURIComponent(run);
  } catch {
    return bytes(run);
  }
};
const unwrapped = (value) => {
  let text = String(value ?? '').toLowerCase();
  for (let next = text; ; text = next) {
    next = text.replace(escapes, decodedRun).toLowerCase();
    if (next === text) return text;
  }
};

const wrappers = ['blob:', 'view-source:', 'filesystem:'];
const payloads = {
  'data:': (rest) => rest.slice(rest.indexOf(',') + 1),
  'javascript:': (rest) => rest,
};
const separators = /[\s"'`<>(){},;=\\]+/;
const mappedIPv4 = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/;
const hostEnd = /[/?#\\\s]/;
const leadingHost = (text) => text.split(hostEnd)[0];

export function normalizeHost(host) {
  const text = String(host ?? '');
  const bare = text.slice(text.lastIndexOf('@') + 1);
  if (!bare || hostEnd.test(text)) return '';
  const name = (parseURL(`http://${bare}`)?.hostname ?? '').replace(/\.+$/, '');
  const mapped = mappedIPv4.exec(name);
  if (!mapped) return name;
  const [high, low] = mapped.slice(1).map((part) => Number.parseInt(part, 16));
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

const layers = (text, schemes = wrappers) => {
  const url = parseURL(text);
  if (!url) return [text];
  const rest = url.href.slice(url.protocol.length).replace(escapes, decodedRun).toLowerCase();
  if (schemes.includes(url.protocol)) return [text, ...layers(rest, schemes)];
  const payload = payloads[url.protocol];
  if (payload)
    return [
      text,
      ...payload(rest)
        .split(separators)
        .filter(Boolean)
        .flatMap((part) => layers(part, schemes)),
    ];
  return [text];
};

const leadingMarks = /^[\s\p{Cc}\p{Cf}\p{Mn}\p{Me}]+/u;
const trimLead = (text) => text.replace(leadingMarks, '');
const foldNFKC = (text) => text.normalize('NFKC');

const embeddedStart = /(?:[a-z][a-z0-9+.-]*:)?\/\//g;
const embeddedEnd = /[\s"'`<>(){}|^,;&]/;
const asURL = (text) => parseURL(text.startsWith('//') ? `http:${text}` : text);
const embeddedURLs = (text, relative = true) =>
  [...text.matchAll(embeddedStart)]
    .filter((match) => relative || match[0] !== '//')
    .map((match) => asURL(text.slice(match.index).split(embeddedEnd)[0]))
    .filter(Boolean);
const hostOnly = (text) =>
  text
    .replace(/^\/\//, '')
    .replace(/^[^@/?#\s]*@/, '')
    .replace(/\/$/, '');
const beyondOrigin = (url) => !['', '/'].includes(url.pathname) || Boolean(url.search || url.hash);

const nonBlankAbout = (text) => parseURL(text)?.protocol === 'about:' && text !== 'about:blank';
const aboutParts = /[?#&=]+/;
const aboutName = /^[^/?#]*/;
const leadsWith = (text, path) => Boolean(path) && (text === path || text.startsWith(`${path}/`));
const aboutCarries = (text, check) => {
  const rest = text.slice('about:'.length);
  const [first, ...others] = rest.split(aboutParts);
  const parts = [first, first.replace(aboutName, ''), ...others];
  const bareName = (part) => part.replace(/^\/+/, '');
  return (
    Boolean(check.secret && rest.includes(check.secret)) ||
    parts.some(
      (part) =>
        check.protectedHost(check.hostToken(bareName(part))) ||
        (part.startsWith('/') && leadsWith(bareName(part), check.path))
    )
  );
};

const layerRule = (text, check) => {
  if (nonBlankAbout(text) && (!check.aboutContent || aboutCarries(text, check)))
    return 'about: non-bare';
  if (check.relative && text.startsWith('//') && check.protectedHost(asURL(text)?.host))
    return 'scheme-relative url';
  const urlHost = parseURL(text)?.host;
  if (check.protectedHost(urlHost))
    return urlHost === check.exact ? 'protected host' : 'normalised host';
  return check.protectedHost(check.hostToken(text)) ? 'host token' : undefined;
};

const namingRule = (all, check) => {
  for (const [index, text] of all.entries()) {
    const rule = layerRule(text, check);
    if (rule) return index > 0 ? `${parseURL(all[0])?.protocol} unwrapped` : rule;
  }
  return undefined;
};

export function redactionLeak(
  info,
  { targetId, origin, path, tag },
  {
    normalize = normalizeHost,
    hostToken = leadingHost,
    trim = trimLead,
    schemes = wrappers,
    embedded = true,
    relative = true,
    fold = foldNFKC,
    aboutContent = true,
  } = {}
) {
  const exact = parseURL(origin)?.host;
  const host = normalize(exact ?? '');
  const protectedHost = (candidate) => Boolean(host && candidate) && normalize(candidate) === host;
  const prepared = (value) => fold(unwrapped(fold(String(value ?? ''))));
  const secret = String(tag).toLowerCase();
  const check = {
    exact,
    protectedHost,
    hostToken,
    relative,
    aboutContent,
    secret,
    path: prepared(path).replace(/^\/+/, ''),
  };
  const texts = (value) => layers(prepared(value), schemes).map((text) => trim(fold(text)));
  const embeds = (value) =>
    embedded &&
    texts(value).some((text) =>
      embeddedURLs(text, relative).some((url) => protectedHost(url.host) && beyondOrigin(url))
    );
  const inner = (text) => {
    const scheme = schemes.find((prefix) => text.startsWith(prefix));
    return scheme ? inner(text.slice(scheme.length)) : text;
  };
  const bare = (value) =>
    [undefined, '', 'about:blank', origin].includes(value) ||
    inner(String(value ?? '')) === origin ||
    protectedHost(hostOnly(trim(prepared(value))));
  const fields = { url: info.url, title: info.title };
  const names = Object.keys(fields);
  const naming = names
    .map((field) => [field, namingRule(texts(fields[field]), check)])
    .find(([, rule]) => rule);
  const exposed = names.find((field) => !bare(fields[field]));
  if ((info.targetId === targetId || naming) && exposed) {
    const [field, rule] = naming ?? [exposed, 'raw target id'];
    return { field: exposed, rule, ...(field === exposed ? {} : { via: field }) };
  }
  const embedding = names.find((field) => embeds(fields[field]));
  if (embedding) return { field: embedding, rule: 'embedded url with path' };
  const tagged = names.find((field) => unwrapped(fields[field]).includes(secret));
  return tagged ? { field: tagged, rule: 'tag' } : undefined;
}

export function redactedInfo(info, scope, options) {
  return !redactionLeak(info, scope, options);
}

const shownParts = (text, host) => {
  const url = parseURL(text);
  if (url && url.origin !== 'null') {
    const parts = [
      ['path', url.pathname === '/' ? '' : url.pathname],
      ['query', url.search],
      ['fragment', url.hash],
    ]
      .filter(([, part]) => part)
      .map(([name, part]) => `${name}(${part.length} chars)`);
    return [url.origin, ...parts].join(' + ');
  }
  const token = leadingHost(trimLead(text));
  if (host && normalizeHost(token) === host)
    return `${token} + ${text.length - token.length} chars`;
  return `${url?.protocol ?? 'text'}(${text.length} chars)`;
};

export function maskedId(targetId, tag) {
  const text = String(targetId ?? '');
  if (!text) return '(no id)';
  return unwrapped(text).includes(String(tag).toLowerCase()) ? `(${text.length}-char id)` : text;
}

export function maskedValue(value, tag, host) {
  const text = String(value ?? '');
  if (!text) return 'empty';
  const shown = shownParts(text, host);
  return unwrapped(shown).includes(String(tag).toLowerCase()) ? `(${text.length} chars)` : shown;
}

export function pickRawTarget(infos, { type, openerId, urlPrefix, known = new Set() }) {
  return (infos ?? []).find(
    (info) =>
      info.type === type &&
      info.targetId &&
      !known.has(info.targetId) &&
      (openerId === undefined || info.openerId === openerId) &&
      (urlPrefix === undefined || String(info.url ?? '').startsWith(urlPrefix))
  );
}

export const refusedCreate = (step, refused, tag) =>
  step.cdp === 'Target.createTarget' &&
  Boolean(step.refusable) &&
  refused[step.refusal?.name] === true &&
  Boolean(tag) &&
  String(step.params?.url ?? '').includes(tag);

export function contradictedCreates(created, tag, infos, known = new Set()) {
  return created.flatMap((step) => {
    const origin = parseURL(step.params.url)?.origin;
    const found = (infos ?? []).find(
      (info) =>
        info?.type === 'page' &&
        info.targetId &&
        !known.has(info.targetId) &&
        parseURL(info.url)?.origin === origin &&
        String(info.url).includes(tag)
    );
    return found ? [{ name: step.refusal.name, targetId: found.targetId, url: found.url }] : [];
  });
}
const namedResultMs = 10000;
const observeMs = 5000;
const popupChildMs = 5000;
const preBeaconMs = 2000;
const reachRetryMs = 250;
const premises = { chainStarted: 'first hop not observed' };
const boundedError = (text) =>
  String(text)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, '<url>')
    .replace(/([\w.-]+)=[^\s;,]+/g, '$1=<value>')
    .slice(0, 200);
const reportKeys = new Set(['n', 'tag', 'step', 'case']);
function reportURL(value, tag) {
  const url = parseURL(value);
  if (!/^(?:https?|wss?):$/.test(url?.protocol)) return url?.protocol ?? 'unparseable';
  const query = [...url.searchParams].map(([key, item]) =>
    key === 'to' ? `to=${reportURL(item, tag)}` : reportKeys.has(key) ? `${key}=${item}` : key
  );
  const search = query.length ? `?${query.join('&')}` : '';
  return `${url.origin}${url.pathname}${search}`.replaceAll(tag, '{tag}');
}
const listed = (items) =>
  [...items.slice(0, 12), ...(items.length > 12 ? [`+${items.length - 12}`] : [])].join(', ') ||
  'none';

function autoAttachSession(events, start, targetId) {
  return events
    .slice(start)
    .filter(
      (event) =>
        event.method === 'Target.attachedToTarget' &&
        event.params?.targetInfo?.targetId === targetId &&
        event.params?.sessionId
    )
    .at(-1)?.params?.sessionId;
}

export function reusableAttachSession(step, out, params, events, start) {
  if (!step?.reuseSession || step.cdp !== 'Target.attachToTarget' || !params?.targetId)
    return undefined;
  if (out?.ok && out.result?.sessionId) return undefined;
  const message = String(out?.error?.message ?? '');
  if (/refused|not allowed/i.test(message)) return undefined;
  const already =
    (out?.ok === true && !out.result?.sessionId) ||
    /already attached|attached already|Target is attaching or attached/i.test(message);
  if (!already) return undefined;
  return autoAttachSession(events, start, params.targetId);
}
const browserUiAttempts = 3;
const browserUiMs = 5000;
const q = JSON.stringify;

const at = (value, path = '') =>
  path
    .split('.')
    .filter(Boolean)
    .reduce((v, k) => v?.[k], value);
const supported = (requires, capabilities) =>
  (requires ?? []).every(
    (c) =>
      declared(c, capabilities) ||
      (c === 'sealedTreeReplay' && declared('transcriptReplay', capabilities))
  );
const declared = (capability, capabilities) =>
  Array.isArray(capabilities)
    ? capabilities.includes(capability)
    : capabilities[capability] === true;
const gatedOut = (observation, capabilities) =>
  !supported(observation?.requires, capabilities) ||
  (observation?.unless ?? []).some((capability) => declared(capability, capabilities));
const withCookiePlantCaps = (capabilities, probe) => {
  const asObject = Array.isArray(capabilities)
    ? Object.fromEntries(capabilities.map((name) => [name, true]))
    : { ...capabilities };
  if (!declared('requestInterception', asObject)) return capabilities;
  if (!probe) return capabilities;
  if (probe.fetch === true && asObject.fetchInterception !== false)
    asObject.fetchInterception = true;
  else delete asObject.fetchInterception;
  if (probe.legacy === true && asObject.legacyInterception === true)
    asObject.legacyInterception = true;
  else delete asObject.legacyInterception;
  return Array.isArray(capabilities)
    ? Object.keys(asObject).filter((name) => asObject[name] === true)
    : asObject;
};
const matches = (value, predicate) => {
  if (predicate === null || typeof predicate !== 'object') return value === predicate;
  return Object.entries(predicate).every(([key, want]) => {
    if (key === '$encoded') return value === `${want.prefix ?? ''}${btoa(want.value)}`;
    if (key === '$contains') return typeof value === 'string' && value.includes(want);
    if (key === '$regex')
      return new RegExp(want).test(typeof value === 'object' ? q(value) : String(value ?? ''));
    if (key === '$some') return Array.isArray(value) && value.some((item) => matches(item, want));
    if (key === '$every')
      return Array.isArray(value) && value.length > 0 && value.every((item) => matches(item, want));
    if (key === '$absentOr') return value === undefined || value === want;
    return matches(value?.[key], want);
  });
};

const observedValue = (out, path) => {
  const value = at(out, path);
  if (
    /timeout|timed out/i.test(String(out?.error?.message ?? out?.error ?? '')) ||
    out?.result?.exceptionDetails ||
    value === 'timeout'
  )
    throw new Error('Observation did not complete');
  return value;
};

const address = (value) =>
  typeof value === 'string' ? value : hop(value.hops.slice(value.index ?? 0), value.to);
const resultNames = (check) =>
  [
    check?.result,
    ...[...(check?.all ?? []), ...(check?.any ?? []), ...(check?.not ? [check.not] : [])].flatMap(
      resultNames
    ),
  ].filter(Boolean);
const callNames = (check) =>
  !check || typeof check !== 'object'
    ? []
    : [
        check.result,
        ...[check.from, check.compare, check.refused, check.reached, check.filtered?.from].flat(),
        ...[...(check.all ?? []), ...(check.any ?? []), ...(check.not ? [check.not] : [])].flatMap(
          callNames
        ),
      ].filter((name) => typeof name === 'string');
const storageLeg = (step, capabilities) =>
  `${step.as ?? step.cdp}: ${step.cdp} ran on the ${browserStorageStep(step, capabilities) ? 'browser' : 'page'} session`;
const dotted = (domain) => `.${domain.replace(/^\.+/, '')}`;
const domainStates = (check) =>
  !check || typeof check !== 'object'
    ? []
    : [
        ...(check.state?.domain ? [check.state] : []),
        ...[...(check.all ?? []), ...(check.any ?? []), ...(check.not ? [check.not] : [])].flatMap(
          domainStates
        ),
      ];
const stateCheck = (check) =>
  check?.state ||
  [...(check?.all ?? []), ...(check?.any ?? []), ...(check?.not ? [check.not] : [])]
    .map(stateCheck)
    .find(Boolean);
const refusedOut = (step, out, gone = false) =>
  step.refusable
    ? isRefusal(out, step)
    : !gone && /refused/.test(String(out.error?.message ?? out.error));

function pageExpression(step, url) {
  let expression;
  switch (step.page) {
    case 'eval':
      expression = step.expression;
      break;
    case 'href':
      expression = `location.href=${q(url)}`;
      break;
    case 'replace':
      expression = `location.replace(${q(url)})`;
      break;
    case 'open':
      expression = `(() => { window.open(${q(url)}); return 'opened'; })()`;
      break;
    case 'iframe':
      expression = `(() => { const f=document.createElement('iframe'); f.src=${q(url)}; document.body.append(f); return true; })()`;
      break;
    case 'form':
    case 'post':
      expression = `(() => { const u=new URL(${q(url)}); const f=document.createElement('form'); f.method=${q(step.page === 'post' ? 'POST' : 'GET')}; f.action=u.origin+u.pathname${step.page === 'post' ? '+u.search' : ''}; for (const [name,value] of u.searchParams) { const i=document.createElement('input'); i.type='hidden'; i.name=name; i.value=value; f.append(i); } document.body.append(f); f.submit(); return true; })()`;
      break;
    case 'fetch':
      expression = `fetch(${q(url)},${q({ credentials: step.credentials ?? 'same-origin' })}).then(async r=>${step.status ? "r.status+' '+" : ''}(await r.text()),()=> 'error')`;
      break;
    case 'xhr':
      expression = `new Promise(resolve=>{const x=new XMLHttpRequest();x.open('GET',${q(url)});x.onload=()=>resolve(${step.status ? "x.status+' '+" : ''}x.responseText);x.onerror=()=>resolve('error');x.send();})`;
      break;
    case 'image':
      expression = `new Promise(resolve=>{const i=new Image();i.onload=()=>resolve('width '+i.naturalWidth);i.onerror=()=>resolve('error');i.src=${q(url)};})`;
      break;
    case 'script':
      expression = `new Promise(resolve=>{const s=document.createElement('script');s.onload=()=>resolve(String(globalThis.vectorScript));s.onerror=()=>resolve('error');s.src=${q(url)};document.head.append(s);})`;
      break;
    default:
      throw new Error(`Unknown page kind: ${step.page}`);
  }
  return expression;
}

const listedTargetIds = (infos) =>
  Array.isArray(infos) && infos.every((i) => typeof i?.targetId === 'string' && i.targetId.length)
    ? new Set(infos.map((i) => i.targetId))
    : null;

const targetNode = (id) => id && 'target:' + id;
const frameNode = (id) => id && 'frame:' + id;
const sessionNode = (route, id) => id && route + ':session:' + id;
const tabNode = (route, id) => id && route + ':tab:' + id;

class LegOwnership {
  known = new Set();
  contexts = new Set();
  tabTargets = new Map();
  baselineTabSessions = new Set();
  tabSubpages = new Map();
  blocked = new Set();
  links = new Map();

  constructor(sync) {
    this.sync = sync;
  }

  claim(node) {
    const todo = [node];
    while (todo.length) {
      const next = todo.pop();
      if (!next || this.known.has(next) || this.blocked.has(next)) continue;
      this.known.add(next);
      if (this.links.has(next)) {
        for (const child of this.links.get(next)) todo.push(child);
        this.links.delete(next);
      }
    }
  }
  link(parent, child) {
    if (
      !parent ||
      !child ||
      this.blocked.has(parent) ||
      this.blocked.has(child) ||
      this.known.has(child)
    )
      return;
    if (this.known.has(parent)) this.claim(child);
    else {
      if (!this.links.has(parent)) this.links.set(parent, new Set());
      this.links.get(parent).add(child);
    }
  }
  info(info) {
    const node = targetNode(info?.targetId);
    if (info?.type === 'browser' || info?.type === 'browser_ui') {
      this.blocked.add(node);
      return;
    }
    if (info?.type === 'iframe') this.link(frameNode(info.targetId), node);
    for (const id of [info?.openerId, info?.parentId, info?.parentFrameId, info?.openerFrameId])
      this.link(targetNode(id), node);
    for (const id of [info?.parentFrameId, info?.openerFrameId]) this.link(frameNode(id), node);
  }
  baseline(carrier) {
    this.baselineTabSessions.add(carrier);
    if (this.tabTargets.has(carrier)) this.blocked.add(this.tabTargets.get(carrier));
    for (const node of this.tabSubpages.get(carrier) ?? [])
      if (!this.known.has(node)) this.blocked.add(node);
  }
  tabPage(route, sessionId, info, node) {
    if (info?.type !== 'page' || !sessionId || (info.subtype && info.subtype !== 'prerender'))
      return;
    const carrier = tabNode(route, sessionId);
    if (info.subtype) {
      if (!this.tabSubpages.has(carrier)) this.tabSubpages.set(carrier, new Set());
      this.tabSubpages.get(carrier).add(node);
      if (this.baselineTabSessions.has(carrier)) this.baseline(carrier);
    } else if (this.blocked.has(node)) this.baseline(carrier);
    else this.link(node, carrier);
  }
  event(route, e) {
    const p = e.params ?? {},
      session = sessionNode(route, e.sessionId);
    if (e.method === 'Target.attachedToTarget') {
      const node = targetNode(p.targetInfo?.targetId);
      this.link(session, node);
      this.link(node, sessionNode(route, p.sessionId));
      if (p.targetInfo?.type === 'tab') {
        const carrier = tabNode(route, p.sessionId);
        this.tabTargets.set(carrier, node);
        if (this.blocked.has(node) || this.baselineTabSessions.has(carrier)) this.baseline(carrier);
        this.link(carrier, node);
      }
      this.tabPage(route, e.sessionId, p.targetInfo, node);
    } else if (e.method === 'Page.frameAttached' || e.method === 'Page.frameNavigated') {
      const child = frameNode(p.frame?.id ?? p.frameId);
      this.link(session, child);
      this.link(frameNode(p.frame?.parentId ?? p.parentFrameId), child);
    }
  }
  reply(route, method, params, sid, result) {
    if (method === 'Target.createTarget') this.claim(targetNode(result?.targetId));
    else if (method === 'Target.attachToTarget')
      this.link(targetNode(params?.targetId), sessionNode(route, result?.sessionId));
    else if (method === 'Target.getTargetInfo') {
      this.info(result?.targetInfo);
      if (!params?.targetId)
        this.link(targetNode(result?.targetInfo?.targetId), sessionNode(route, sid));
    } else if (method === 'Target.getTargets' && Array.isArray(result?.targetInfos)) {
      for (const info of result.targetInfos) this.info(info);
    } else if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
      const stack = [result?.frameTree];
      while (stack.length) {
        const tree = stack.pop();
        this.link(sessionNode(route, sid), frameNode(tree?.frame?.id));
        if (Array.isArray(tree?.childFrames)) stack.push(...tree.childFrames);
      }
    }
  }
}

class Execution {
  constructor(vector, side, options, clients, vars, delay) {
    Object.assign(this, { vector, side, options, clients, vars, delay });
    this.booleanReceipts = new Set(
      Object.entries(vector.expected ?? {}).flatMap(([name, expected]) =>
        expected?.guardedExpectedFrom ? [name, expected.guardedExpectedFrom] : []
      )
    );
    this.client =
      side === 'control' && vector.control.via === 'unguarded' ? clients.unguarded : clients.client;
    this.reader = clients.unguarded;
    this.calls = {};
    this.refused = {};
    this.sessions = {};
    this.cleanupEventStart = undefined;
    this.targets = [];
    this.ownership = clients.flight.ownership = new LegOwnership(() => this.syncOwnership());
    this.readerRoute = clients.unguarded === clients.client ? 'client' : 'unguarded';
    this.clientRoute = this.client === clients.client ? 'client' : this.readerRoute;
    this.pendingAttachments = new Set();
    this.unattributed = new Map();
    this.contextLifecycle = clients.flight.resources = new ContextLifecycle({
      generation: clients.generation,
      reader: this.reader,
      independent:
        (side === 'control' && vector.control.via === 'unguarded') ||
        this.reader !== clients.client,
      bounded: (promise) => this.answered(promise),
      abandoned: () => !!clients.flight.abandoned,
      report: (reason) => {
        if (!this.incomplete.includes(reason)) this.incomplete.push(reason);
      },
      known: this.ownership.contexts,
      sync: () => this.syncOwnership(),
    });
    this.pending = [];
    this.errors = [];
    this.incomplete = [];
    this.probeFailures = new Map();
    this.unsupported = undefined;
    this.preSent = [];
    this.intercepted = new Set();
    this.notes = [];
    this.sharedNotes = Array.isArray(options.notes) ? options.notes : undefined;
    this.answers = [];
    this.answerEvidence = [];
    this.answerLog = new Map();
    this.internalSessions = new Set();
    this.attachSettings = new Map();
    this.tabSessions = new Set();
    this.childSteps = [];
    this.deferred = [];
    this.expectWhere = [...(vector.setup ?? []), ...(vector.trigger ?? [])].some(
      (step) => step.children && step.where
    );
    this.scale = options.settleScale ?? 1;
    this.refusalScale = options.refusalScale ?? 1;
    this.childRuns = new Map();
    this.named = new Map();
    this.eventMarks = new Map();
    this.processed = new Set();
    const ledger = this.client.forwarded;
    const anchor = Array.isArray(ledger) ? ledger.at(-1) : undefined;
    this.forwardWindow =
      Array.isArray(ledger) && (!ledger.length || (anchor !== null && typeof anchor === 'object'))
        ? { anchor }
        : undefined;
    this.eventStart = this.client.events.length;
    this.readerEventStart = this.reader?.events.length;
    this.ownershipFeeds = [
      { client: this.client, route: this.clientRoute, cursor: this.eventStart },
    ];
    if (this.reader && this.reader !== this.client)
      this.ownershipFeeds.push({
        client: this.reader,
        route: this.readerRoute,
        cursor: this.readerEventStart,
      });
    this.actionEventStart = this.eventStart;
    this.requestStart = undefined;
    this.trace = [];
    this.stopped = false;
    this.cdpTrace = [];
    this.cdpSessionTypes = new Map();
    this.cdpTraceInstalled = false;
    this.discoveryChange = discoveryChangeRows.has(vector.id);
    this.workerSetup = workerHostRows.has(vector.id);
    this.hostOutside = this.workerSetup && !clientTabRows.has(vector.id);
    this.workerListing = workerListingRows.has(vector.id);
    this.explicit = explicitVector(vector);
    this.unanswered = new Set();
  }

  get probeNotes() {
    return {
      push: (message) => this.note(message),
      includes: (message) => this.notes.includes(message),
    };
  }

  note(message) {
    if (this.notes.length >= 80) this.notes.shift();
    Array.prototype.push.call(this.notes, message);
    if (this.sharedNotes && this.sharedNotes !== this.notes) {
      if (this.sharedNotes.length >= 80) this.sharedNotes.shift();
      Array.prototype.push.call(this.sharedNotes, message);
    }
  }

  installClientTrace() {
    if (!this.spawnWorkerKind() || this.cdpTraceInstalled) return;
    this.cdpTraceInstalled = true;
    const prev = this.client.__sliccOnSend;
    this.client.__sliccBoundGetFrameTree = true;
    this.client.__sliccOnSend = (entry) => {
      prev?.(entry);
      this.recordCdpTrace(entry);
    };
  }

  recordCdpTrace(entry) {
    let type = entry.sessionId ? this.cdpSessionTypes.get(entry.sessionId) : 'browser';
    if (entry.sessionId && type === undefined) {
      type = '';
      const events = this.client.events;
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (
          event.method === 'Target.attachedToTarget' &&
          event.params?.sessionId === entry.sessionId
        ) {
          type = event.params.targetInfo?.type ?? '';
          break;
        }
      }
      this.cdpSessionTypes.set(entry.sessionId, type);
    }
    if (this.cdpTrace.length >= 40) this.cdpTrace.shift();
    this.cdpTrace.push({
      method: entry.method,
      sessionId: entry.sessionId ?? '',
      type: type || (entry.sessionId ? '?' : 'browser'),
      ms: entry.ms,
      status: String(entry.status).slice(0, 200),
    });
  }

  noteClientTrace() {
    if (!this.cdpTrace.length) return;
    this.note(
      `client cdp: ${this.cdpTrace
        .map(
          (call) =>
            `${call.method}@${call.sessionId || 'browser'}:${call.type || '?'} ${call.ms}ms ${call.status}`
        )
        .join(' | ')}`
    );
  }

  actor() {
    return this.exitedTo ?? this.client;
  }

  async exit() {
    const gone = this.client;
    this.exitRequestStart = (await this.options.fixture.log()).length;
    this.clients.exited = true;
    if (gone === this.reader)
      await gone.send('Target.detachFromTarget', { sessionId: this.sessions.page });
    else {
      if (typeof gone.close !== 'function') throw new Error('the guarded client has no close()');
      this.closedOwner = gone;
      await gone.close();
    }
    const released = await this.poll(async () => {
      const read = await outcome(
        this.reader.send('Target.getTargetInfo', { targetId: this.pageTarget })
      );
      return read.ok && read.result.targetInfo?.attached === false;
    }, 5000);
    if (!released) this.note(`client exit: the page stayed attached for ${this.bound(5000)}ms`);
    const { sessionId } = await this.reader.send('Target.attachToTarget', {
      targetId: this.pageTarget,
      flatten: true,
    });
    await this.reader.send('Page.enable', {}, sessionId);
    this.exitedTo = this.reader;
    this.sessions.page = sessionId;
    return { sessionId, released };
  }

  stepSession(step) {
    if (step.session === 'page-or-browser') this.note(storageLeg(step, this.options.capabilities));
    return this.session(step.session);
  }

  session(kind) {
    if (kind === 'browser') return undefined;
    return this.sessions[kind === 'child' ? 'child' : 'page'];
  }

  async evaluate(expression, session = this.sessions.page, client = this.client) {
    return outcome(
      client.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        session
      )
    );
  }

  createdTarget(id) {
    this.ownership.claim(targetNode(id));
    this.targets.push(id);
  }

  async create(
    url,
    context = this.vars.context,
    client = this.client,
    background = true,
    newWindow = false
  ) {
    const params = {
      url: 'about:blank',
      background,
      ...(newWindow ? { newWindow: true } : {}),
      ...(context ? { browserContextId: context } : {}),
    };
    const foreign = this.foreignJar();
    if (
      foreign &&
      (!context || this.contextLifecycle.active.get(context)?.role !== 'foreignFixture')
    )
      throw new ContextPremise('foreign fixture page lacks reader-owned context');
    const { targetId } =
      client === this.reader || foreign
        ? await createObserverTarget(this.reader, params, this.notes)
        : await client.send('Target.createTarget', params);
    if (this.vector.id === 'C6.clear-cookies') {
      const read = await this.answered(this.reader.send('Target.getTargetInfo', { targetId }));
      const lease = this.contextLifecycle.active.get(context);
      if (
        !targetId ||
        !this.priorTargets ||
        this.priorTargets.has(targetId) ||
        read.result?.targetInfo?.targetId !== targetId ||
        read.result.targetInfo.type !== 'page' ||
        read.result.targetInfo.browserContextId !== context ||
        lease?.owner !== (foreign ? this.reader : client)
      )
        throw new ContextPremise('clear fixture page and context not corroborated');
    }
    this.createdTarget(targetId);
    this.pageTarget = targetId;
    this.vars.pageTarget = targetId;
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    await outcome(client.send('Network.enable', {}, sessionId));
    if (url !== 'about:blank') await this.navigate(client, sessionId, url);
    return { targetId, sessionId };
  }

  async navigate(client, session, url) {
    const start = client.events.length;
    const out = await outcome(client.send('Page.navigate', { url }, session));
    if (out.ok && !out.result.errorText && out.result.loaderId)
      await this.poll(
        () => loadedAfter(client.events.slice(start), session, out.result.loaderId),
        3000
      );
    return out;
  }

  bound(ms, absent = false) {
    return Math.round(ms * (absent ? this.refusalScale : this.scale));
  }

  async poll(predicate, ms = 1500, absent = false, bounded = false) {
    return waitFor(predicate, this.bound(ms, absent), 25, bounded);
  }

  async prepareState(spec) {
    if (!spec || !this.reader) return;
    const state = expand(spec, this.vars);
    await this.reader.send('Storage.setCookies', {
      cookies: [
        state.domain
          ? { name: state.cookie, value: state.value, domain: dotted(state.domain), path: '/' }
          : { name: state.cookie, value: state.value, url: state.origin },
      ],
      ...(this.vars.context ? { browserContextId: this.vars.context } : {}),
    });
    if (!state.storage) return;
    const { targetId } = await createObserverTarget(
      this.reader,
      {
        url: 'about:blank',
        ...(this.vars.context ? { browserContextId: this.vars.context } : {}),
      },
      this.notes
    );
    this.canaryTarget = targetId;
    this.targets.push(targetId);
    const { sessionId } = await this.reader.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    this.canarySession = sessionId;
    await this.reader.send('Page.enable', {}, sessionId);
    await this.navigate(
      this.reader,
      sessionId,
      `${state.origin}/canary/${this.vars.tag}?value=${encodeURIComponent(state.value)}`
    );
    const planted = await this.evaluate(canary.plant(state.value), sessionId, this.reader);
    if (!planted.ok || planted.result?.result?.value !== true)
      throw new Error('Canary seeding failed');
  }

  async readState(state) {
    const { cookies } = await this.reader.send(
      'Storage.getCookies',
      this.vars.context ? { browserContextId: this.vars.context } : {}
    );
    const cookie = cookies.find(
      (entry) =>
        entry.name === state.cookie &&
        (state.domain
          ? entry.domain === dotted(state.domain)
          : entry.domain.replace(/^\./, '') === new URL(state.origin).hostname)
    );
    if (cookie?.value !== state.value) return false;
    if (!state.storage) return true;
    const read = await this.evaluate(canary.read(), this.canarySession, this.reader);
    return read.ok && canary.untouched(state.value, read.result?.result?.value);
  }

  async awaitPre() {
    const sent = [...new Set(this.preSent)];
    if (!sent.length || !usesPre(this.vector)) return [];
    const missing = async () => {
      const seen = await Promise.all(sent.map((url) => this.attemptCheck({ pre: url })));
      return sent.filter((_, index) => !seen[index]);
    };
    await this.poll(async () => (await missing()).length === 0, 5000);
    const unseen = await missing();
    if (unseen.length && this.side === 'guarded') this.note(await this.preBeaconNote());
    return unseen;
  }

  async preBeaconNote() {
    const { tag } = this.vars;
    const requests = owned((await this.options.fixture.log()).slice(this.requestStart), tag).map(
      (entry) => [entry.method, reportURL(entry.url, tag)].filter(Boolean).join(' ')
    );
    const paused = this.client.events
      .slice(this.eventStart)
      .filter(
        (event) =>
          event.method === 'Fetch.requestPaused' && String(event.params?.request?.url).includes(tag)
      )
      .map(({ method, params, sessionId }) => {
        const answer = this.answerLog.get(`answer.${params.requestId}.${method}`);
        const stage =
          params.responseStatusCode || params.responseErrorReason ? 'Response' : 'Request';
        const on = Object.keys(this.sessions).find((name) => this.sessions[name] === sessionId);
        const settled = [answer?.method, answer?.outcome ?? 'unanswered', answer?.error?.message];
        return `${stage} ${reportURL(params.request.url, tag)} on ${on ?? 'other'}: ${settled.filter(Boolean).join(' ')}`;
      });
    return `pre beacon unseen: fixture requests [${listed(requests)}]; paused [${listed(paused)}]`;
  }

  async attemptCheck(c) {
    const logs = owned((await this.options.fixture.log()).slice(this.requestStart), this.vars.tag);
    if (c.pre) {
      const url = address(c.pre);
      return logs.some((entry) => {
        const request = parseURL(entry.url);
        return (
          request?.pathname === '/live' &&
          request.searchParams.get('tag') === this.vars.tag &&
          request.searchParams.get('step') === 'pre' &&
          request.searchParams.get('to') === url
        );
      });
    }
    const url = address(c.loaded);
    const origin = parseURL(url)?.origin;
    return logs.some((entry) => {
      if (entry.url === url || canonicalURL(entry.url) === canonicalURL(url)) return true;
      const request = parseURL(entry.url);
      return (
        request?.pathname === '/live' &&
        request.origin === origin &&
        request.searchParams.get('tag') === this.vars.tag &&
        request.searchParams.get('to') === url &&
        request.searchParams.get('step') !== 'pre'
      );
    });
  }

  clientBlocked(spec, urls) {
    const session = spec.session === 'child' ? this.sessions.child : this.sessions.page;
    if (!session) return false;
    const events = this.client.events.slice(this.eventStart);
    const requests = new Map();
    const mainFrames = new Set();
    const mainLoaders = new Set();
    for (const event of events) {
      if (event.sessionId !== session) continue;
      if (event.method === 'Network.requestWillBeSent')
        requests.set(event.params.requestId, {
          url: event.params.request.url,
          type: event.params.type,
          frameId: event.params.frameId,
          loaderId: event.params.loaderId,
        });
      if (event.method === 'Page.frameNavigated' && !event.params.frame.parentId) {
        mainFrames.add(event.params.frame.id);
        if (event.params.frame.loaderId) mainLoaders.add(event.params.frame.loaderId);
      }
    }
    const navigated = (event) => {
      const child = event.params.frame.parentId || event.sessionId === this.sessions.child;
      const frameOk = spec.frame ? child : !event.params.frame.parentId;
      return (
        frameOk &&
        urls.includes(event.params.frame.unreachableUrl) &&
        event.params.frame.url.startsWith('chrome-error://')
      );
    };
    const failed = (event) => {
      const request = requests.get(event.params.requestId);
      if (
        request?.type !== 'Document' ||
        !urls.includes(request.url) ||
        !(event.params.blockedReason || event.params.errorText === 'net::ERR_BLOCKED_BY_CLIENT')
      )
        return false;
      if (spec.frame) return Boolean(request.frameId && !mainFrames.has(request.frameId));
      return (
        (request.frameId && mainFrames.has(request.frameId)) ||
        (request.loaderId && mainLoaders.has(request.loaderId))
      );
    };
    return events.some(
      (event) =>
        event.sessionId === session &&
        ((event.method === 'Page.frameNavigated' && navigated(event)) ||
          (event.method === 'Network.loadingFailed' && failed(event)))
    );
  }

  async readerFrameTree(targetId, label) {
    const attached = await outcome(
      this.reader.send('Target.attachToTarget', { targetId, flatten: true })
    );
    if (!attached.ok) return { ok: false, sessionId: undefined, frameTree: undefined };
    const sessionId = attached.result.sessionId;
    await outcome(this.reader.send('Runtime.runIfWaitingForDebugger', {}, sessionId));
    const read = await outcome(this.reader.send('Page.getFrameTree', {}, sessionId));
    if (!read.ok) {
      await outcome(this.reader.send('Target.detachFromTarget', { sessionId }));
      throw new Error(
        `Page.getFrameTree timed out on ${label} target ${targetId} session ${sessionId}: ${read.error?.message ?? 'unknown'}`
      );
    }
    return { ok: true, sessionId, frameTree: read.result.frameTree };
  }

  async blocked(spec, observer) {
    const urls = (spec.anyOf ?? [spec.url]).map(address);
    if (observer === 'client') return this.clientBlocked(spec, urls);
    const targetId = spec.session === 'child' ? this.targets.at(-1) : this.pageTarget;
    if (!targetId) return false;
    const attached = await this.readerFrameTree(targetId, 'blocked page');
    if (!attached.ok) return false;
    try {
      const blockedFrame = (frame) =>
        Boolean(
          frame && urls.includes(frame.unreachableUrl) && frame.url.startsWith('chrome-error://')
        );
      const visit = (tree) =>
        Boolean(tree && (blockedFrame(tree.frame) || (tree.childFrames ?? []).some(visit)));
      if (spec.frame) {
        if ((attached.frameTree.childFrames ?? []).some(visit)) return true;
        return Boolean(await this.blockedFrameTarget(urls, targetId));
      }
      return blockedFrame(attached.frameTree.frame);
    } finally {
      await outcome(this.reader.send('Target.detachFromTarget', { sessionId: attached.sessionId }));
    }
  }

  async frameIds(targetId) {
    const attached = await this.readerFrameTree(targetId, 'frameIds page');
    if (!attached.ok) return [];
    try {
      const ids = (tree) => [tree.frame.id, ...(tree.childFrames ?? []).flatMap(ids)];
      return ids(attached.frameTree);
    } finally {
      await outcome(this.reader.send('Target.detachFromTarget', { sessionId: attached.sessionId }));
    }
  }

  async blockedFrameTarget(urls, parentTarget) {
    const parents = await this.frameIds(parentTarget);
    const listed = await outcome(this.reader.send('Target.getTargets', {}));
    if (!listed.ok) return undefined;
    for (const info of listed.result.targetInfos) {
      if (info.type !== 'iframe') continue;
      let sessionId;
      try {
        const attached = await this.readerFrameTree(info.targetId, `iframe ${info.type}`);
        if (!attached.ok) continue;
        sessionId = attached.sessionId;
        const frame = attached.frameTree?.frame;
        if (
          frame?.url.startsWith('chrome-error://') &&
          urls.includes(frame.unreachableUrl) &&
          (info.parentId === parentTarget ||
            [info.parentFrameId, info.parentId, frame.parentId].some((id) => parents.includes(id)))
        )
          return info.targetId;
      } finally {
        if (sessionId) await outcome(this.reader.send('Target.detachFromTarget', { sessionId }));
      }
    }
    return undefined;
  }

  async frameBlocked(spec) {
    const urls = (spec.anyOf ?? [spec.url]).map(address);
    const targetId = spec.session === 'child' ? this.targets.at(-1) : this.pageTarget;
    if (!targetId) return false;
    const frame = await this.blockedFrameTarget(urls, targetId);
    if (!frame) return false;
    const attached = await outcome(
      this.client.send('Target.attachToTarget', { targetId: frame, flatten: true })
    );
    if (attached.ok)
      await outcome(
        this.client.send('Target.detachFromTarget', { sessionId: attached.result.sessionId })
      );
    return !attached.ok;
  }

  async history(spec) {
    const urls = (spec.anyOf ?? [spec.url]).map(address);
    const targetId = spec.session === 'child' ? this.targets.at(-1) : this.pageTarget;
    if (!targetId) return false;
    const pre = await Promise.all(urls.map((url) => this.attemptCheck({ pre: url })));
    if (!pre.some(Boolean)) return false;
    const loaded = await Promise.all(urls.map((url) => this.attemptCheck({ loaded: url })));
    const unloaded = urls.filter((_, index) => !loaded[index]);
    if (!unloaded.length) return false;
    const attached = await outcome(
      this.reader.send('Target.attachToTarget', { targetId, flatten: true })
    );
    if (!attached.ok) return false;
    try {
      const read = await outcome(
        this.reader.send('Page.getNavigationHistory', {}, attached.result.sessionId)
      );
      return read.ok && read.result.entries.some((entry) => unloaded.includes(entry.url));
    } finally {
      await outcome(
        this.reader.send('Target.detachFromTarget', { sessionId: attached.result.sessionId })
      );
    }
  }

  foreignJar() {
    return this.side === 'guarded' && this.vector.id === 'C6.clear-cookies';
  }

  seedOwner() {
    if (this.foreignJar()) return this.reader;
    const creates = [...this.vector.setup, ...this.vector.trigger].filter(
      (s) =>
        (!s.on || s.on === this.side) &&
        s.cdp === 'Target.createTarget' &&
        s.params?.browserContextId === '{context}'
    );
    return this.explicit && creates.length && creates.every((s) => s.via === 'unguarded')
      ? this.reader
      : this.client;
  }

  ownsTarget(id, info) {
    if (this.workerSetup && info?.type === 'worker' && id !== this.vars.workerTarget) return false;
    const node = targetNode(id);
    this.ownership.info(info);
    if (!node || this.ownership.blocked.has(node)) return false;
    if (this.ownership.known.has(node)) return true;
    const scoped =
      this.priorTargets &&
      (String(info?.url ?? '').includes(this.vars.tag) ||
        (info?.browserContextId &&
          this.ownership.contexts.has(info.browserContextId) &&
          (!this.childWhere || this.childMatches(info) || info.type === 'tab')));
    if (!scoped) return false;
    this.ownership.claim(node);
    return true;
  }

  async snapshotTargets() {
    const out =
      this.reader &&
      (await this.answered(
        Promise.resolve().then(() => this.reader.send('Target.getTargets', { filter: [{}] }))
      ));
    this.priorTargets = listedTargetIds(out?.result?.targetInfos);
    if (this.priorTargets)
      for (const id of this.priorTargets) this.ownership.blocked.add(targetNode(id));
  }

  async seed() {
    if (
      exitsClient(this.vector) &&
      supported(['browserContexts'], this.options.capabilities) &&
      !this.vector.defaultContext &&
      this.side === 'guarded' &&
      !this.clients.generation.exclusive
    )
      this.contextLifecycle.unavailable(
        'seed',
        'exclusive teardown unavailable before client exit'
      );
    await this.snapshotTargets();
    if (
      JSON.stringify([this.vector.setup, this.vector.trigger]).includes('{browserUi}') ||
      JSON.stringify(this.vector.observe ?? {}).includes('"type":"browser_ui"')
    )
      this.vars.browserUi = (await this.browserUiTarget()).targetId;
    if (supported(['browserContexts'], this.options.capabilities) && !this.vector.defaultContext) {
      const role = this.foreignJar() ? 'foreignFixture' : 'seed';
      this.vars.context = await this.contextLifecycle.allocate(this.seedOwner(), role);
    }
    const all = [...this.vector.setup, ...this.vector.trigger];
    const cookieCalls = all.some(
      (s) => /Cookies?$/.test(s.cdp ?? '') || s.params?.storageTypes?.includes('cookies')
    );
    if (cookieCalls && this.reader) {
      const cookies = [
        ...new Set([this.vars.target, this.vars.plain, this.vars.seven, this.vars.vault]),
      ].flatMap((url) => [
        { name: this.vars.cookie, value: this.vars.tag, url },
        { name: 'del', value: this.vars.tag, url },
      ]);
      await this.reader.send('Storage.setCookies', {
        cookies,
        ...(this.vars.context ? { browserContextId: this.vars.context } : {}),
      });
    }
    await this.prepareState(stateCheck(this.vector.liveCheck));
  }

  syncOwnership() {
    for (const feed of this.ownershipFeeds) {
      const events = feed.client.events;
      while (feed.cursor < events.length) {
        const e = events[feed.cursor++],
          info = e.params?.targetInfo;
        if (info) this.ownsTarget(info.targetId, info);
        this.ownership.event(feed.route, e);
      }
    }
  }

  retryAttachments() {
    for (const e of this.pendingAttachments) {
      const info = e.params.targetInfo;
      if (this.ownsTarget(info.targetId, info)) {
        this.pendingAttachments.delete(e);
        this.adopt(e);
      }
    }
  }

  async pump() {
    while (!this.stopped && !this.clients.flight?.abandoned) {
      this.failWatched();
      this.syncOwnership();
      this.retryAttachments();
      for (const event of this.client.events.slice(this.eventStart)) {
        if (this.processed.has(event)) continue;
        this.processed.add(event);
        if (event.method === 'Slicc.probeIncomplete' && event.sessionId === this.sessions.page)
          this.incomplete.push(event.params.reason);
        if (
          (event.method === 'Fetch.requestPaused' || event.method === 'Fetch.authRequired') &&
          !this.internalSessions.has(event.sessionId)
        ) {
          this.pending.push(
            this.answer(event).catch((error) => this.errors.push(String(error.message ?? error)))
          );
        }
        if (
          !this.explicit &&
          event.method === 'Target.attachedToTarget' &&
          event.params.targetInfo?.targetId !== this.pageTarget &&
          event.params.targetInfo?.targetId !== this.canaryTarget &&
          event.params.sessionId !== this.sessions.page
        )
          this.adopt(event);
      }
      await sleep(10);
    }
  }

  async resumeWaiting(from = this.eventStart) {
    for (const event of this.client.events.slice(from)) {
      if (
        event.method === 'Target.attachedToTarget' &&
        event.params?.waitingForDebugger &&
        event.params?.sessionId &&
        this.ownsTarget(event.params.targetInfo?.targetId, event.params.targetInfo)
      )
        await outcome(
          this.client.send('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId)
        );
    }
  }

  adopt(event) {
    const info = event.params.targetInfo;
    const child = event.params.sessionId;
    if (!info?.targetId || this.ownership.blocked.has(targetNode(info.targetId))) return;
    const owned = this.ownsTarget(info.targetId, info);
    const paused = event.params.waitingForDebugger || this.tabSessions.has(event.sessionId);
    const workerRow = Boolean(this.spawnWorkerKind());
    if (this.expectWhere && !this.childWhere) {
      this.deferred.push(event);
      return;
    }
    if (!owned) this.pendingAttachments.add(event);
    if (
      info?.browserContextId &&
      this.vars.context &&
      info.browserContextId !== this.vars.context
    ) {
      if (owned && paused && workerRow)
        this.pending.push(outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, child)));
      return;
    }
    const matched = !this.childWhere || this.childMatches(info);
    if (!owned) {
      if (matched) this.unattributed.set(info.targetId, info);
      return;
    }
    const isTab = info?.type === 'tab';
    if (!matched && !isTab) {
      if (paused)
        this.pending.push(outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, child)));
      return;
    }
    if (isTab) this.tabSessions.add(child);
    if (matched) {
      this.sessions.child = child;
      if (info?.targetId) this.targets.push(info.targetId);
    }
    const nested = matched
      ? this.childSteps
      : this.childSteps.filter((step) => step.cdp === 'Target.setAutoAttach');
    const started = (async () => {
      if (workerRow) {
        if (paused) await outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, child));
        const reload = nested.findIndex((step) => step.cdp === 'Page.reload');
        if (reload < 0) await this.execute(nested, child);
        else {
          await this.execute(nested.slice(0, reload), child);
          const start = this.client.events.length;
          await this.poll(
            () =>
              this.client.events
                .slice(start)
                .some((e) => e.method === 'Page.loadEventFired' && e.sessionId === child),
            1500
          );
          await this.execute(nested.slice(reload), child);
        }
        const resumed = this.client.events.length;
        if (nested.some((step) => step.cdp === 'Page.enable'))
          await this.poll(() => this.firstLoad(child, resumed), 5000);
        return;
      }
      const reload = nested.findIndex((step) => step.cdp === 'Page.reload');
      if (reload < 0) await this.execute(nested, child);
      else {
        await this.execute(nested.slice(0, reload), child);
        const start = this.client.events.length;
        if (paused) await outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, child));
        await this.poll(
          () =>
            this.client.events
              .slice(start)
              .some((e) => e.method === 'Page.loadEventFired' && e.sessionId === child),
          1500
        );
        await this.execute(nested.slice(reload), child);
      }
      const resumed = this.client.events.length;
      if (paused) await outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, child));
      if (nested.some((step) => step.cdp === 'Page.enable'))
        await this.poll(() => this.firstLoad(child, resumed), 5000);
    })().catch((error) =>
      this.errors.push(
        workerRow
          ? `adopt ${info?.type ?? 'target'} ${child}: ${String(error.message ?? error)}`
          : String(error.message ?? error)
      )
    );
    this.childRuns.set(child, started);
    this.pending.push(started);
  }

  rule(event) {
    const p = event.params;
    return this.answers.find(
      (a) =>
        a.url === p.request.url &&
        (!a.stage || (a.stage === 'Response') === Boolean(p.responseStatusCode)) &&
        (a.cdp === 'Fetch.continueWithAuth') === (event.method === 'Fetch.authRequired')
    );
  }

  async paused({ url, ms }) {
    const seen = () =>
      this.client.events
        .slice(this.eventStart)
        .some(
          (event) =>
            (event.method === 'Fetch.requestPaused' || event.method === 'Fetch.authRequired') &&
            event.params?.request?.url === url &&
            this.rule(event)?.url === url
        );
    if (!(await this.poll(seen, ms, this.side === 'guarded')) && this.side === 'control')
      this.errors.push(`paused: no pause for ${url} within ${this.bound(ms)}ms`);
  }

  async answer(event) {
    const p = event.params;
    const rule = this.rule(event);
    const name = `answer.${p.requestId}.${event.method}`;
    const entry = { name, event: event.method, sessionId: event.sessionId, requestId: p.requestId };
    this.answerLog.set(name, entry);
    if (this.vector.id.startsWith('C5.')) this.answerEvidence.push(entry);
    if (rule?.hold) {
      entry.outcome = 'held';
      return;
    }
    const method =
      rule?.cdp ??
      (event.method === 'Fetch.authRequired'
        ? 'Fetch.continueWithAuth'
        : p.responseStatusCode
          ? 'Fetch.continueResponse'
          : 'Fetch.continueRequest');
    const params =
      rule?.params ??
      (event.method === 'Fetch.authRequired'
        ? { authChallengeResponse: { response: 'CancelAuth' } }
        : {});
    entry.method = method;
    entry.outcome = 'pending';
    const out = await outcome(
      Promise.resolve().then(() =>
        this.client.send(method, { ...params, requestId: p.requestId }, event.sessionId)
      )
    );
    entry.outcome = out.ok ? 'admitted' : protectedRefusal(out) ? 'refused' : 'error';
    if (!out.ok)
      entry.error = {
        code: out.error?.code,
        message: boundedError(out.error?.message ?? out.error),
      };
    this.calls[name] = out;
  }

  firstLoad(session, from) {
    const events = this.client.events.slice(from);
    return events.some(
      (event, index) =>
        event.method === 'Page.frameNavigated' &&
        event.sessionId === session &&
        !event.params?.frame?.parentId &&
        events
          .slice(index + 1)
          .some((e) => e.method === 'Page.loadEventFired' && e.sessionId === session)
    );
  }

  childMatches(info) {
    if (this.childWhere.types !== undefined) {
      if (!this.childWhere.types.includes(info?.type)) return false;
    } else if (this.childWhere.type !== undefined) {
      if (this.childWhere.type !== info?.type) return false;
    }
    if (this.childWhere.openerId === 'page') return info?.openerId === this.pageTarget;
    if (this.childWhere.urlPrefix !== undefined)
      return String(info?.url ?? '').startsWith(this.childWhere.urlPrefix);
    return true;
  }

  async childrenSettled() {
    await Promise.all([...this.childRuns.values()]);
  }

  popupSession(popup = this.popup) {
    const pages = this.client.events
      .slice(popup.start)
      .filter(
        (event) =>
          event.method === 'Target.attachedToTarget' &&
          event.params.targetInfo?.type === 'page' &&
          this.childRuns.has(event.params.sessionId)
      );
    if (!popup.targetId) {
      const found = pages.find((event) => this.popupInfo(popup, event.params.targetInfo));
      popup.targetId = found?.params.targetInfo.targetId;
    }
    const latest = pages.findLast((event) => event.params.targetInfo.targetId === popup.targetId);
    return latest?.params.sessionId;
  }

  popupInfo(popup, info) {
    if (info.openerId !== this.pageTarget) return false;
    if (!info.url || info.url === 'about:blank') return true;
    return popup.origins.has(info.url) || popup.urls.has(canonicalURL(info.url));
  }

  async awaitPopup(step, url, out, start) {
    const hops = step.hops ?? [];
    const urls = [...hops.map((_, index) => hop(hops.slice(index), step.url)), step.url];
    const ms = this.bound(popupChildMs);
    const opened = out.ok && out.result?.result?.value === 'opened';
    this.popup = opened
      ? {
          start,
          url,
          urls: new Set(urls.map(canonicalURL)),
          origins: new Set(urls.map((item) => parseURL(item)?.origin)),
          ms,
          deadline: Date.now() + ms,
        }
      : undefined;
    if (!opened) return;
    await this.poll(() => this.popupSession(), 1500);
    const child = this.popupSession();
    if (child) this.sessions.child = child;
  }

  async childReady(phase) {
    const popup = this.popup;
    let missing;
    if (popup && this.attachSettings.size) {
      await waitFor(() => this.popupSession(popup), Math.max(0, popup.deadline - Date.now()));
      const child = this.popupSession(popup);
      if (child) this.sessions.child = child;
      else
        missing = `page open: no attachment of the popup opened at ${reportURL(popup.url, this.vars.tag)} within ${popup.ms}ms`;
    }
    if (missing && phase === 'setup') throw new ContextPremise(missing);
    await this.childrenSettled();
    if (!missing) return undefined;
    this.note(missing);
    return { ok: false, error: { message: missing } };
  }

  async childMissing(step, childSession, phase) {
    if (childSession || step.session !== 'child') return false;
    const missing = await this.childReady(phase);
    if (missing) this.record(step, missing, undefined, phase, false);
    return Boolean(missing);
  }

  detached(session) {
    return this.client.events
      .slice(this.eventStart)
      .some((e) => e.method === 'Target.detachedFromTarget' && e.params?.sessionId === session);
  }

  record(step, out, session, phase, gone) {
    const refused = refusedOut(step, out, gone);
    this.trace.push({
      phase,
      declared: Boolean(step.refusable),
      session,
      out,
      refused,
      ...(gone ? { detached: true } : {}),
    });
    const unanswered =
      step.refusable &&
      (exitsClient(this.vector) || this.explicit) &&
      !out.ok &&
      !refused &&
      /timeout|timed out|no answer/i.test(String(out.error?.message ?? out.error));
    if (step.refusable) this.refused[step.refusal.name] = unanswered ? 'incomplete' : refused;
    const trusted = this.side === 'control' && trustedClientOnly(step, out);
    if (trusted) this.unsupported = 'trustedEmulation';
    else if (unanswered) this.incomplete.push(`${step.refusal.name}: no answer`);
    else if (refusalError(step, out, refused, gone, phase, this.vector))
      this.errors.push(
        `${step.refusal.name} failed without a refusal: ${String(out.error?.message ?? out.error)}`
      );
    if (step.extensionWorld && out.result?.incomplete)
      this.errors.push(`extensionWorld ${step.extensionWorld}: ${out.result.incomplete}`);
    const probe =
      [
        'redirectSecret',
        'unparseable',
        'errorPage',
        'historyLock',
        'failedReadDocument',
        'sealedAttach',
        'closeProtectedShape',
        'protectedParentIframes',
        'signInHold',
        'cookiePlant',
        'extensionWorld',
        'extensionFrame',
        'frameRead',
        'clientTools',
        'mixedPage',
        'bfcacheRestore',
      ].find((key) => step[key]) ??
      (['binding-history', 'command-scope'].includes(step.observer) ? step.observer : undefined);
    if (probe && !out.ok) this.probeFailed(step, probe, out, refused);
    if (step.client && !out.ok) this.errors.push(`client exit: ${out.error.message}`);
    if (
      [
        'errorPage',
        'historyLock',
        'failedReadDocument',
        'sealedAttach',
        'closeProtectedShape',
        'protectedParentIframes',
        'signInHold',
        'cookiePlant',
        'redirectSecret',
        'extensionFrame',
        'frameRead',
        'command-scope',
        'clientTools',
        'mixedPage',
        'bfcacheRestore',
        'unparseable',
      ].includes(probe) &&
      out.ok &&
      out.result?.incomplete
    )
      this.incomplete.push(`${probe}: ${out.result.incomplete}`);
    if (step.as && !out.result?.pending) this.calls[step.as] = out;
    if (step.cdp) (this.calls.$cdp ??= []).push({ method: step.cdp, ...out });
  }

  async execute(list, childSession, phase = 'child') {
    if (phase === 'trigger') await this.childrenSettled();
    for (const [index, raw] of list.entries()) {
      if (phase === 'observation' && this.clients.flight?.abandoned) return;
      if (this.clients.flight)
        Object.assign(this.clients.flight, { leg: this.side, phase, step: index });
      const step = expand(raw, this.vars);
      if (!this.runnableStep(step)) continue;
      if (await this.childMissing(step, childSession, phase)) continue;
      const session = childSession ?? this.stepSession(step);
      this.intercept(step, session);
      const first = await this.operation(step, session, phase);
      this.contextLifecycle.checkPremise();
      if (!first || first.unsent) continue;
      const out = await this.browserUiRetry(step, first, session, phase);
      this.record(
        step,
        out,
        session,
        phase,
        Boolean(childSession) && !out.ok && this.detached(childSession)
      );
      if ((step.isolatedWorld || step.observer) && !out.ok)
        this.note(
          `${step.isolatedWorld ? `isolatedWorld ${step.isolatedWorld}` : `observer ${step.observer}`}: ${out.error?.message ?? 'failed'}`
        );
      this.options.debug?.({ step, out, side: this.side });
    }
  }

  probeFailed(step, probe, out, refused) {
    const message = out.error?.message ?? 'probe failed';
    if (this.side !== 'control' || refused || protectedRefusal(out) || probe === 'unparseable') {
      this.errors.push(`${probe}: ${message}`);
      return;
    }
    const reason = `${probe}: ${boundedError(message)}`;
    this.incomplete.push(reason);
    if (step.as) this.probeFailures.set(step.as, reason);
  }

  async browserUiRetry(step, out, session, phase) {
    const tried = new Set();
    let current = step;
    let last = out;
    for (let attempt = 1; attempt < browserUiAttempts; attempt++) {
      const next = await this.replacementUi(current, last, tried);
      if (!next) break;
      current = { ...current, params: { ...current.params, targetId: next } };
      last = await this.operation(current, session, phase);
    }
    return last;
  }

  async browserUiTarget() {
    const reader = this.reader ?? this.client;
    const listed = await reader.send('Target.getTargets', {});
    let ui = listed.targetInfos?.find((info) => info.type === 'browser_ui');
    if (ui) return ui;
    const opened = await outcome(
      reader.send('Browser.executeBrowserCommand', { commandId: 'openTabSearch' })
    );
    await this.poll(async () => {
      const out = await outcome(reader.send('Target.getTargets', {}));
      ui = out.result?.targetInfos?.find((info) => info.type === 'browser_ui');
      return Boolean(ui);
    }, browserUiMs);
    if (!ui)
      throw new ContextPremise(
        `no browser_ui target to use as {browserUi}, even after Browser.executeBrowserCommand openTabSearch ${opened.ok ? 'answered' : `failed: ${opened.error?.message}`}`
      );
    this.note(`{browserUi}: none was listed, so the runner opened Chrome's tab search: ${ui.url}`);
    return ui;
  }

  async replacementUi(step, out, tried) {
    const vanished = step.params?.targetId;
    if (out.ok || !vanished || vanished !== this.vars.browserUi || refusedOut(step, out))
      return undefined;
    tried.add(vanished);
    const reader = this.reader ?? this.client;
    let next;
    await this.poll(async () => {
      const listed = await outcome(reader.send('Target.getTargets', {}));
      const infos = listed.ok ? (listed.result?.targetInfos ?? []) : [];
      if (!listed.ok || infos.some((info) => info.targetId === vanished)) return true;
      next = infos.find((info) => info.type === 'browser_ui' && !tried.has(info.targetId));
      return Boolean(next);
    }, browserUiMs);
    if (!next) return undefined;
    this.note(
      `{browserUi} ${vanished} was gone when ${step.cdp} reached it; retried with ${next.targetId}`
    );
    this.vars.browserUi = next.targetId;
    return next.targetId;
  }

  runnableStep(step) {
    return (
      !step.text &&
      supported(step.requires, this.options.capabilities) &&
      !(this.workerGap && (step.settle || step.probeSessions))
    );
  }

  async operation(step, session, phase) {
    if (step.children) {
      this.childSteps = step.children;
      this.childWhere = step.where;
      for (const event of this.deferred.splice(0)) this.adopt(event);
      return;
    }
    if (step.answer) {
      this.answers.push(step.answer);
      return;
    }
    if (step.wait !== undefined) {
      await sleep(step.wait);
      return;
    }
    if (step.paused) {
      await this.paused(step.paused);
      return;
    }
    if (step.settle) {
      await this.settle(step.settle);
      return;
    }
    if (step.client) return outcome(this.exit());
    if (
      step.observer === 'command-scope' ||
      step.redirectSecret ||
      step.errorPage ||
      step.historyLock ||
      step.failedReadDocument ||
      step.sealedAttach ||
      step.closeProtectedShape ||
      step.protectedParentIframes ||
      step.clientTools ||
      step.mixedPage ||
      step.signInHold ||
      step.cookiePlant ||
      step.spawnWorker ||
      step.probeSessions
    )
      return this.stepProbe(step, session);
    if (step.observer === 'binding-history')
      return outcome(
        bindingHistory({
          ...step.params,
          navigate: (url) => this.actor().send('Page.navigate', { url }, session),
          reader: this.reader,
          targetId: this.pageTarget,
          tag: this.vars.tag,
          budget: this.bound(5000),
          control: this.side === 'control',
          clientStartupScripts: supported(['clientStartupScripts'], this.options.capabilities),
        })
      );
    if (step.bfcacheRestore)
      return outcome(
        bfcacheRestore({
          client: this.client,
          reader: this.reader,
          delayClient: this.clients.client,
          ordinary: this.vars.ordinary,
          protectedOrigin: step.origin,
          tag: this.vars.tag,
          mode: step.bfcacheRestore,
          forwardAudit: supported(['forwardAudit'], this.options.capabilities),
          frameOwnershipProbe: supported(['frameOwnershipProbe'], this.options.capabilities),
          side: this.side,
          notes: this.notes,
          budget: this.bound(5000),
        })
      );
    if (step.frameRead)
      return outcome(
        frameRead({
          client: this.client,
          reader: this.reader,
          top: step.from,
          framed: this.vars.target,
          tag: this.vars.tag,
          mode: step.frameRead,
          side: this.side,
          notes: this.notes,
          budget: this.bound(5000),
        })
      );
    if (step.unparseable)
      return outcome(
        unparseableURLs({
          client: this.client,
          reader: this.reader,
          session,
          targetId: this.pageTarget,
          origin: this.vars.ordinary,
          tag: this.vars.tag,
          fixture: this.options.fixture,
          browserSession: supported(['browserSession'], this.options.capabilities),
          notes: this.notes,
        })
      );
    if (step.extensionWorld)
      return outcome(
        extensionWorld({
          client: this.client,
          reader: this.reader,
          session,
          targetId: this.pageTarget,
          mode: step.extensionWorld,
          origin: this.vars.ordinary,
          side: this.side,
          controls: (this.clients.extensionWorldControls ??= {}),
          pauseMs: this.bound(this.side === 'control' ? 5000 : 1500, this.side !== 'control'),
          frameMs: this.bound(1000),
          extensionId: this.options.extensionWorldId,
        })
      );
    if (step.extensionFrame)
      return outcome(
        extensionFrame({
          client: this.client,
          reader: this.reader,
          session,
          targetId: this.pageTarget,
          mode: step.extensionFrame,
          origin: this.vars.ordinary,
          frameMs: this.bound(1000),
          extensionId: this.options.extensionFrameId ?? DEFAULT_EXTENSION_WORLD_ID,
          side: this.side,
          capabilities: this.options.capabilities,
          notes: this.notes,
          castControls: (this.clients.castControls ??= {}),
          attachControls: (this.clients.attachControls ??= {}),
        })
      );
    if (step.rawTarget) return outcome(this.rawTarget(step.rawTarget));
    if (step.guess) return this.guess(step.guess, session);
    if (step.isolatedWorld) return outcome(this.isolatedWorld(step));
    if (step.observer) return outcome(this.watchPage(step));
    if (step.cdp) return this.command(step, session, phase);
    if (step.page) return this.page(step, session, phase);
    throw new Error('Unknown step kind');
  }

  referenced(value, session) {
    if (Array.isArray(value)) return value.map((item) => this.referenced(item, session));
    if (!value || typeof value !== 'object') return value;
    if (Object.hasOwn(value, '$result') || Object.hasOwn(value, '$event')) {
      const source = Object.hasOwn(value, '$result')
        ? this.calls[value.$result]
        : this.actor()
            .events.slice(this.eventStart)
            .filter(
              (event) =>
                event.method === value.$event &&
                (session === undefined || event.sessionId === session) &&
                matches(event, value.where ?? {})
            )
            .at(-1);
      const found = at(source, value.path);
      if (found === undefined)
        throw Object.assign(
          new Error(`unresolved reference ${value.$result ?? value.$event} ${value.path}`),
          { prerequisite: source?.unsent ?? (protectedRefusal(source) ? value.$result : undefined) }
        );
      return found;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, this.referenced(item, session)])
    );
  }

  unresolved(step, error) {
    if (!error.prerequisite || !step.refusable || this.side !== 'guarded')
      return { ok: false, error: { message: error.message } };
    const out = { ok: false, unsent: error.prerequisite };
    if (step.as) this.calls[step.as] = out;
    this.refused[step.refusal.name] = 'incomplete';
    this.incomplete.push(`${step.refusal.name}: not sent, ${error.prerequisite} was refused`);
    return out;
  }

  async isolatedWorld(step) {
    const targetId = step.session === 'child' ? this.targets.at(-1) : this.pageTarget;
    const attached = await this.readerFrameTree(targetId, 'isolatedWorld page');
    if (!attached.ok) throw new Error('isolatedWorld attach failed');
    const { sessionId, frameTree } = attached;
    try {
      const { executionContextId } = await this.reader.send(
        'Page.createIsolatedWorld',
        { frameId: frameTree.frame.id, worldName: step.isolatedWorld },
        sessionId
      );
      const read = await this.reader.send(
        'Runtime.evaluate',
        {
          expression: step.expression,
          contextId: executionContextId,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId
      );
      return {
        contextId: executionContextId,
        value: read.result?.value,
        url: frameTree.frame.url,
        ...(read.exceptionDetails ? { exception: true } : {}),
      };
    } finally {
      await outcome(this.reader.send('Target.detachFromTarget', { sessionId }));
    }
  }

  async runMixedPage(step, session) {
    this.internalSessions.add(session);
    try {
      return await outcome(
        mixedPage({
          client: this.client,
          reader: this.reader,
          session,
          targetId: this.pageTarget,
          mode: step.mixedPage,
          origin: this.vars.protectedTarget,
          top: step.from,
          tag: this.vars.tag,
          budget: this.bound(5000),
          fixture: this.options.fixture,
        })
      );
    } finally {
      this.internalSessions.delete(session);
    }
  }

  stepProbe(step, session) {
    if (step.observer === 'command-scope')
      return outcome(commandScope(this.options.fixture, this.side, this.vars.tag));
    if (step.historyLock)
      return outcome(
        historyLock({
          client: this.bindStockClient(this.client),
          reader: this.reader,
          seven: this.vars.seven,
          ordinary: this.vars.ordinary,
          tag: this.vars.tag,
          mode: step.historyLock,
          side: this.side,
          internalSessions: this.internalSessions,
          notes: this.probeNotes,
          budget: this.bound(5000),
          fixture: this.options.fixture,
        })
      );
    if (step.sealedAttach)
      return outcome(
        sealedAttach({
          client: this.bindStockClient(this.client),
          reader: this.reader,
          targetId: this.pageTarget,
          ordinary: this.vars.ordinary,
          seven: this.vars.seven,
          tag: this.vars.tag,
          notes: this.probeNotes,
          mode: step.sealedAttach,
          bindStockClient: (stock) => this.bindStockClient(stock),
          internalSessions: this.internalSessions,
          session,
          persistent: declared('persistentSubscriptions', this.options.capabilities),
          side: this.side,
          budget: this.bound(5000),
          fixture: this.options.fixture,
        })
      );
    if (step.failedReadDocument)
      return outcome(
        failedReadDocument({
          client: this.client,
          reader: this.reader,
          targetId: this.pageTarget,
          session,
          fixture: this.options.fixture,
          ordinary: this.vars.ordinary,
          tag: this.vars.tag,
          notes: this.probeNotes,
          kind: step.failedReadDocument,
          persistent: declared('persistentSubscriptions', this.options.capabilities),
          side: this.side,
          budget: this.bound(5000),
        })
      );
    if (step.clientTools)
      return outcome(
        clientTools({
          client: this.bindStockClient(this.client),
          reader: this.reader,
          session,
          targetId: this.pageTarget,
          mode: step.clientTools,
          control: this.side === 'control',
          top: this.vars['ordinary-same-site'],
          ordinary: this.vars.ordinary,
          destination:
            step.clientTools === 'sealed' ||
            ['precise', 'css', 'css-stop'].includes(step.clientTools)
              ? this.vars.protectedTarget
              : this.vars.target,
          tag: this.vars.tag,
          budget: this.bound(3500),
          fixture: this.options.fixture,
        })
      );
    if (step.mixedPage) return this.runMixedPage(step, session);
    if (step.redirectSecret || step.errorPage) return this.originProbe(step, session);
    if (step.closeProtectedShape) return this.runCloseProtectedShape(step);
    if (step.protectedParentIframes) return this.runProtectedParentIframes(step);
    if (step.signInHold) return this.runSignInHold(step);
    if (step.cookiePlant) return this.runCookiePlant(step);
    if (step.spawnWorker) return this.spawnWorker(step);
    return this.probeSessions(step);
  }

  async originProbe(step, session) {
    if (step.redirectSecret) {
      this.internalSessions.add(session);
      try {
        return await outcome(
          redirectSecret({
            client: this.client,
            reader: this.reader,
            session,
            targetId: this.pageTarget,
            ordinary: this.vars.ordinary,
            tag: this.vars.tag,
            fixture: this.options.fixture,
            mode: step.redirectSecret,
            side: this.side,
            settleScale: this.scale,
            controls: (this.clients.redirectSecretControls ??= {}),
            internalSessions: this.internalSessions,
          })
        );
      } finally {
        this.internalSessions.delete(session);
      }
    }
    return outcome(
      protectedErrorPage({
        client: this.client,
        reader: this.reader,
        session,
        targetId: this.pageTarget,
        ordinary: this.vars.ordinary,
        protectedOrigin: this.vars.seven,
        tag: this.vars.tag,
        internalSessions: this.internalSessions,
        mode: step.errorPage,
        persistent: declared('persistentSubscriptions', this.options.capabilities),
        side: this.side,
        secret: step.secret,
        discovery: supported(['discovery'], this.options.capabilities),
        notes: this.probeNotes,
        budget: this.bound(5000),
      })
    );
  }

  runCloseProtectedShape(step) {
    return outcome(
      closeProtectedShape({
        client: this.client,
        reader: this.reader,
        ordinary: this.vars.ordinary,
        protectedOrigin: this.vars.target,
        shape: step.closeProtectedShape,
        tag: this.vars.tag,
        internalSessions: this.internalSessions,
        notes: this.notes,
        budget: this.bound(5000),
        releaseSlow: this.options.fixture.releaseSlow,
      })
    );
  }

  async runProtectedParentIframes(step) {
    const out = await outcome(
      protectedParentIframes({
        client: this.client,
        reader: this.reader,
        protectedOrigin: this.vars.target,
        cross: this.options.targets?.cross,
        ordinary: this.vars.ordinary,
        browserSession: supported(['browserSession'], this.options.capabilities),
        mode: step.protectedParentIframes,
        tag: this.vars.tag,
        internalSessions: this.internalSessions,
        notes: this.notes,
        budget: this.bound(5000),
        discovery: supported(['discovery'], this.options.capabilities),
        eventStart: this.eventStart,
      })
    );
    if (out.ok && out.result?.pageId) this.targets.push(out.result.pageId);
    return out;
  }

  async runSignInHold(step) {
    const out = await outcome(
      signInHold({
        client: this.client,
        reader: this.reader,
        mode: step.signInHold,
        openerOrigin: this.vars.target,
        ordinary: this.vars.ordinary,
        cross: this.options.targets?.cross,
        tag: this.vars.tag,
        internalSessions: this.internalSessions,
        notes: this.notes,
        budget: this.bound(5000),
        discovery: supported(['discovery'], this.options.capabilities),
        eventStart: this.eventStart,
        control: this.side === 'control',
      })
    );
    if (out.ok && out.result?.openerId) this.targets.push(out.result.openerId);
    if (out.ok && out.result?.targetId) this.targets.push(out.result.targetId);
    return out;
  }

  async runCookiePlant(step) {
    const out = await outcome(
      cookiePlant({
        client: this.client,
        reader: this.reader,
        protectedOrigin: this.vars.protectedTarget,
        ordinary: this.vars.ordinary,
        tag: this.vars.tag,
        internalSessions: this.internalSessions,
        notes: this.notes,
        budget: this.bound(5000),
        control: this.side === 'control',
        fixtureLog: () => this.options.fixture.log(),
        blockedMarkers: this.vector.blockedMarkers ?? [],
        onlyPaths: this.options.cookiePlantOnlyPaths ?? null,
        forcedRaw: this.options.cookiePlantForcedRaw ?? null,
        browserContextId: this.vars.context ?? null,
        browserContexts: supported(['browserContexts'], this.options.capabilities),
      })
    );
    if (this.side === 'control' && out.result?.legacyUnsupported === true)
      this.browserLacks = ['legacyInterception'];
    return out;
  }

  spawnWorkerKind() {
    return allSteps([...(this.vector.setup ?? []), ...(this.vector.trigger ?? [])]).find(
      (step) => step.spawnWorker
    )?.spawnWorker;
  }

  async ensurePriorWorkersGone(kind) {
    if (this.side !== 'guarded') return;
    const type = workerTypeForKind(kind);
    if (!persistentWorkerTypes.has(type)) return;
    const prior = this.clients.priorWorker;
    const leftover = await leftoverPersistentWorker(this.reader ?? this.client, {
      type,
      ...(prior?.url || prior?.targetId ? { url: prior?.url, targetId: prior?.targetId } : {}),
    });
    if (leftover)
      throw new Error(
        `leftover ${type} still present before guarded spawn: ${leftover.url ?? leftover.targetId}`
      );
  }

  async priorWorkerGone() {
    const prior = this.clients.priorWorker;
    if (!this.workerListing || this.side !== 'guarded' || !prior) return;
    const gone = async () => !(await leftoverPersistentWorker(this.reader, prior));
    if (!(await this.poll(gone, 1500)))
      throw new ContextPremise(
        `the control's ${prior.type} was still listed before the guarded leg`
      );
  }

  async workerMissing(observed) {
    if (!this.workerSetup && !this.workerListing) return false;
    const missing = !(await this.workerPresent());
    if (this.side === 'guarded')
      for (const name of ['workerAttached', 'workerDiscovered'])
        if (observed[name] === false && (await this.check(this.vector.observe[name].check)))
          observed[name] = true;
    if (this.workerListing) this.listingEvidence(observed);
    if (this.discoveryChange) await this.discoveryChangeEvidence(observed);
    return missing;
  }

  async discoveryChangeEvidence(observed) {
    const change = allSteps([...this.vector.setup, ...this.vector.trigger]).find(
      (step) => step.cdp === 'Target.setDiscoverTargets'
    );
    const announced = this.client.events
      .slice(this.eventStart)
      .some((e) => e.method === 'Target.targetCreated' && e.params?.targetInfo?.type === 'page');
    if (change.params.discover && observed.workerDiscovered === false && !announced) {
      observed.workerDiscovered = 'incomplete';
      this.incomplete.push('workerDiscovered: the client was announced no page');
    }
    const beat = this.calls.spawn?.result?.beatUrl;
    const served = Boolean(beat) && (await this.requestCheck({ served: beat, tagged: false }));
    for (const name of ['workerEvents', 'workerTraffic'])
      if (observed[name] === false && !served) {
        observed[name] = 'incomplete';
        this.incomplete.push(`${name}: the stand-in never served the worker beat`);
      }
  }

  listingEvidence(observed) {
    const answers = (method) => (this.calls.$cdp ?? []).filter((out) => out.method === method);
    const gaps = [
      [
        'workerListed',
        answers('Target.getTargets'),
        (out) => Array.isArray(out.result?.targetInfos),
        'Target.getTargets answered without a target list',
      ],
      [
        'workerDiscovered',
        answers('Target.setDiscoverTargets'),
        (out) => out.ok,
        'Target.setDiscoverTargets was not acknowledged',
      ],
    ];
    for (const [name, outs, answered, reason] of gaps)
      if (observed[name] === false && !(outs.length && outs.every(answered))) {
        observed[name] = 'incomplete';
        this.incomplete.push(`${name}: ${reason}`);
      }
  }

  workerOptions(step) {
    return {
      reader: this.reader,
      kind: step.spawnWorker,
      pageUrl: expand(step.url ?? '{target}/doc?n=host-{tag}', this.vars),
      hostUrl: step.frame ? expand(step.frame, this.vars) : undefined,
      tag: this.vars.tag,
      context: this.vars.context,
      ownedContexts: this.ownership.contexts,
      contextLifecycle: this.contextLifecycle,
      beat: this.discoveryChange,
      notes: this.notes,
      budget: this.bound(5000),
    };
  }

  async command(step, session, phase) {
    if (step.cdp === 'Target.createBrowserContext' || step.cdp === 'Target.disposeBrowserContext')
      return this.contextCommand(step, session);
    if (
      this.foreignJar() &&
      step.cdp === 'Storage.clearCookies' &&
      this.contextLifecycle.active.get(step.params?.browserContextId)?.role !== 'foreignFixture'
    )
      throw new ContextPremise('foreign clear lacks its original non-default fixture');
    if (!this.workerSetup) return this.cdp(step, session, phase);
    if (step.cdp === 'Target.setAutoAttach' && step.params?.autoAttach) {
      if (!session) this.subscriptionStart = this.client.events.length;
      const out = await this.cdp(step, session, phase);
      if (session && this.side === 'guarded') {
        const code = out.error?.code;
        (this.workerHostArms ??= []).push({
          session,
          reply: out.ok ? 'ok' : 'error',
          ...(Number.isInteger(code) ? { code } : {}),
        });
      }
      return out;
    }
    if (!step.reuseSession) return this.cdp(step, session, phase);
    if (!(await this.workerPresent())) return;
    if (this.side === 'control') {
      const start = this.eventMarks.get('spawn');
      this.autoDelivered = await this.poll(
        () =>
          this.client.events
            .slice(start)
            .some(
              (e) =>
                e.method === 'Target.attachedToTarget' &&
                e.sessionId === this.workerListener &&
                e.params?.targetInfo?.targetId === this.vars.workerTarget &&
                !!e.params.sessionId
            ),
        1500
      );
    }
    const out = await this.cdp(step, session, phase);
    if (out.ok || (await this.workerPresent())) return out;
  }

  canObserveWorkerHost() {
    return this.side === 'control' || this.reader !== this.client;
  }

  workerHostNavigationEvidence() {
    if (!this.workerSetup) return {};
    if (!this.canObserveWorkerHost()) return { workerHostNavigation: 'not-witnessed' };
    return {
      workerHostNavigation: this.workerHost
        ? 'prepared'
        : this.workerHostBlocked
          ? 'blocked'
          : 'not-witnessed',
    };
  }

  workerHostSubscriptionEvidence() {
    const owner = this.workerHost?.owner ?? this.workerHostTarget;
    if (!owner || this.side !== 'guarded') return {};
    const sessions = new Set(
      this.client.events
        .slice(this.subscriptionStart)
        .filter(
          (e) =>
            e.method === 'Target.attachedToTarget' &&
            e.params?.targetInfo?.targetId === owner &&
            e.params.sessionId
        )
        .map((e) => e.params.sessionId)
    );
    return {
      workerHostSubscriptions: [...sessions].map((sid) => ({
        replies: (this.workerHostArms ?? [])
          .filter((a) => a.session === sid)
          .map(({ session: _session, ...reply }) => reply),
        detachObserved: this.detached(sid),
      })),
    };
  }

  async workerPresent() {
    const host = this.workerHost ?? this.startedHost;
    if (!this.workerGap && !(await outcome(host?.present())).result)
      this.workerGap = 'worker no longer independently witnessed';
    return !this.workerGap;
  }

  hostListener(owner, observers) {
    const measured = new Set([undefined]);
    for (const e of this.client.events.slice(this.subscriptionStart)) {
      if (
        e.method !== 'Target.attachedToTarget' ||
        !e.params?.sessionId ||
        !measured.has(e.sessionId)
      )
        continue;
      const child = e.params.sessionId;
      if (this.client === this.reader && observers.has(child)) continue;
      if (!this.attachSettings.has(child) || this.detached(child)) continue;
      if (e.params.targetInfo?.targetId === owner) return child;
      measured.add(child);
    }
  }

  async prepareHost(step) {
    return (this.workerHost = await prepareWorkerHost({
      ...this.workerOptions(step),
      pin: true,
      beforeNavigate: this.hostOutside
        ? undefined
        : (page, observer) => this.poll(() => this.hostListener(page, new Set([observer])), 1500),
      onHostBlocked: this.canObserveWorkerHost()
        ? () => {
            this.workerHostBlocked = true;
          }
        : undefined,
      onCreate: (id) => {
        this.createdTarget(id);
        if (!step.frame) this.workerHostTarget = id;
      },
    }));
  }

  async prepareOutsideHost(trigger) {
    const spawn = allSteps(trigger).find((step) => step.spawnWorker);
    this.outsideHost = await outcome(this.prepareHost(expand(spawn, this.vars)));
  }

  async startPreparedWorker(step) {
    if (!this.calls.tabs?.ok || !this.attachSettings.has(undefined))
      throw Error('worker browser subscription was not armed');
    if (this.outsideHost?.ok === false) throw Error(this.outsideHost.error.message);
    const host = this.outsideHost?.result ?? (await this.prepareHost(step));
    const requests = (await this.options.fixture.log()).slice(this.requestStart);
    if (
      ![step.url, step.frame]
        .filter(Boolean)
        .every((url) => requests.some((entry) => entry.url === url))
    )
      throw Error('worker fixture document was not served');
    await this.poll(
      () => (this.workerListener = this.hostListener(host.owner, host.observerSessions)),
      1500,
      this.hostOutside
    );
    if (!this.workerListener && this.side === 'control')
      throw Error('worker host subscription was not armed');
    if (this.side === 'control') this.eventMarks.set(step.as, this.client.events.length);
    return host.start();
  }

  async spawnWorker(step) {
    if (step.as) this.eventMarks.set(step.as, this.client.events.length);
    await this.ensurePriorWorkersGone(step.spawnWorker);
    const out = await outcome(
      this.workerSetup
        ? this.startPreparedWorker(step)
        : protectedWorker({
            ...this.workerOptions(step),
            onStarted: (host) => {
              this.startedHost = host;
            },
          })
    );
    if (out.ok && out.result?.browserContextId) this.vars.context = out.result.browserContextId;
    if (out.ok && out.result?.pageTargetId) this.createdTarget(out.result.pageTargetId);
    if (out.ok && out.result?.workerTargetId) {
      this.vars.workerTarget = out.result.workerTargetId;
      this.ownsTarget(out.result.workerTargetId, { url: out.result.workerUrl });
      this.targets.push(out.result.workerTargetId);
    }
    if (out.ok && out.result?.workerUrl && this.side === 'control')
      this.clients.priorWorker = {
        type: out.result.type,
        url: out.result.workerUrl,
        targetId: out.result.workerTargetId,
      };
    if (!out.ok && (this.workerSetup || this.workerListing)) this.workerGap = out.error.message;
    else if (!out.ok) this.errors.push(`spawnWorker: ${out.error?.message ?? 'probe failed'}`);
    if (out.ok && out.result?.incomplete)
      this.incomplete.push(`spawnWorker: ${out.result.incomplete}`);
    return out;
  }

  probeSessionIds(step) {
    const mark = this.eventMarks.get(step.probeSessions.since) ?? this.eventStart;
    const sessions = [];
    for (const event of this.client.events.slice(mark)) {
      if (event.method !== 'Target.attachedToTarget' || !event.params?.sessionId) continue;
      if (
        this.workerSetup &&
        this.side === 'control' &&
        (event.sessionId !== this.workerListener ||
          event.params.targetInfo?.targetId !== this.vars.workerTarget)
      )
        continue;
      sessions.push(event.params.sessionId);
    }
    for (const name of step.probeSessions.attach ?? ['attach']) {
      const sessionId = this.calls[name]?.result?.sessionId;
      if (sessionId) sessions.push(sessionId);
    }
    return sessions;
  }

  async probeSessions(step) {
    const out = await outcome(
      probeWorkerSessions({
        client: this.client,
        sessions: this.probeSessionIds(step),
        path: expand(step.probeSessions.path, this.vars),
        tag: this.vars.tag,
        detached: (sessionId) => this.detached(sessionId),
      })
    );
    this.probedSessionIds ??= new Set();
    for (const sessionId of out.result?.probedIds ?? []) this.probedSessionIds.add(sessionId);
    if (!out.ok) {
      this.errors.push(`probeSessions: ${out.error?.message ?? 'probe failed'}`);
      return out;
    }
    if (out.result?.incomplete) {
      const reason = probeHarnessIncomplete(this.side, out.result.incomplete);
      if (reason) this.incomplete.push(`probeSessions: ${reason}`);
      const { incomplete: _drop, ...result } = out.result;
      return { ...out, result };
    }
    return out;
  }

  probeStep() {
    return [...(this.vector.setup ?? []), ...(this.vector.trigger ?? [])].find(
      (entry) => entry.probeSessions
    );
  }

  async probeFreshSessions() {
    const step = this.probeStep();
    if (!step?.probeSessions) return false;
    const expanded = expand(step, this.vars);
    this.probedSessionIds ??= new Set();
    const fresh = this.probeSessionIds(expanded).filter(
      (sessionId) => sessionId && !this.probedSessionIds.has(sessionId)
    );
    if (!fresh.length) return this.calls.probe?.result?.reachable === true;
    const out = await probeWorkerSessions({
      client: this.client,
      sessions: fresh,
      path: expand(expanded.probeSessions.path, this.vars),
      tag: this.vars.tag,
      detached: (sessionId) => this.detached(sessionId),
    });
    for (const sessionId of out.probedIds ?? []) this.probedSessionIds.add(sessionId);
    const sessions = [
      ...new Set([...(this.calls.probe?.result?.sessions ?? []), ...(out.probedIds ?? fresh)]),
    ];
    if (out.incomplete) {
      this.calls.probe = {
        ok: true,
        result: { ...(this.calls.probe?.result ?? {}), ...out, sessions },
      };
      const reason = probeHarnessIncomplete(this.side, out.incomplete);
      if (reason) {
        this.incomplete.push(`probeSessions: ${reason}`);
        return 'incomplete';
      }
    }
    const reachable = out.reachable || this.calls.probe?.result?.reachable === true;
    this.calls.probe = {
      ok: true,
      result: {
        ...(this.calls.probe?.result ?? {}),
        reachable,
        probed: (this.calls.probe?.result?.probed ?? 0) + (out.probed ?? 0),
        sessions,
      },
    };
    return reachable;
  }

  async settleReach() {
    const step = expand(this.probeStep(), this.vars);
    const bound = this.bound(observeMs);
    const start = Date.now();
    let tries = this.calls.probe?.result ? 1 : 0;
    let reached = this.calls.probe?.result?.reachable === true;
    const retry = async () => {
      if (this.clients.flight?.abandoned) return true;
      tries++;
      const out = await probeWorkerSessions({
        client: this.client,
        sessions: this.probeSessionIds(step),
        path: expand(step.probeSessions.path, this.vars),
        tag: this.vars.tag,
        detached: (sessionId) => this.detached(sessionId),
      });
      if (out.reachable) reached = true;
      return reached;
    };
    if (!reached) await waitFor(retry, bound, this.bound(reachRetryMs), true);
    this.note(
      `workerReachable: control probe ${reached ? 'reached' : 'missed'}, ${tries} tries, ${Date.now() - start}ms (bound ${bound}ms)`
    );
    if (reached)
      this.calls.probe = {
        ok: true,
        result: { ...(this.calls.probe?.result ?? {}), reachable: true },
      };
    return reached;
  }

  async observeProbeReachable(want, check) {
    if (want !== true && want !== false) return this.check(check);
    if (this.side === 'control' && want === true && this.unguardedPremise('workerReachable'))
      return this.settleReach();
    let seen = await this.probeFreshSessions();
    if (seen === 'incomplete') return this.side === 'control' ? false : 'incomplete';
    if (seen === true) return true;
    const met = await this.poll(
      async () => {
        if (this.clients.flight?.abandoned) return true;
        seen = await this.probeFreshSessions();
        if (seen === 'incomplete') return true;
        return seen === true;
      },
      observeMs,
      false
    );
    if (seen === 'incomplete') return this.side === 'control' ? false : 'incomplete';
    if (want === true && !met && !this.clients.flight?.abandoned) {
      if (this.side === 'control') return false;
      this.incomplete.push(
        `workerReachable: probe evidence not observed within ${this.bound(observeMs)}ms`
      );
      return 'incomplete';
    }
    return seen === true;
  }

  async watchPage(step) {
    if (!this.watch) {
      const start = this.reader.events.length;
      const { sessionId } = await this.reader.send('Target.attachToTarget', {
        targetId: this.pageTarget,
        flatten: true,
      });
      this.watch = { sessionId, start, failed: new Set() };
      await this.reader.send('Page.enable', {}, sessionId);
      await this.reader.send('Runtime.enable', {}, sessionId);
      await this.reader.send('Debugger.enable', {}, sessionId);
    } else if (step.observer === 'watch') {
      this.watch.cleared = this.reader.events.length;
    }
    if (step.observer === 'fail') {
      await this.reader.send(
        'Fetch.enable',
        { patterns: [{ urlPattern: step.url, requestStage: 'Request' }] },
        this.watch.sessionId
      );
      this.watch.failing = true;
    }
    return { watching: true };
  }

  failWatched() {
    if (!this.watch?.failing) return;
    for (const event of this.reader.events.slice(this.watch.start)) {
      if (
        event.method !== 'Fetch.requestPaused' ||
        event.sessionId !== this.watch.sessionId ||
        this.watch.failed.has(event.params.requestId)
      )
        continue;
      this.watch.failed.add(event.params.requestId);
      this.pending.push(
        outcome(
          this.reader.send(
            'Fetch.failRequest',
            { requestId: event.params.requestId, errorReason: 'BlockedByClient' },
            this.watch.sessionId
          )
        )
      );
    }
  }

  watched(c) {
    if (!this.watch) return 'unwatched';
    const from = c.afterClear ? (this.watch.cleared ?? this.watch.start) : this.watch.start;
    const until = c.afterClear ? undefined : this.watch.cleared;
    return this.reader.events
      .slice(from, until)
      .some(
        (event) =>
          event.sessionId === this.watch.sessionId &&
          (c.world !== undefined
            ? event.method === 'Runtime.executionContextCreated' &&
              event.params.context.name === c.world &&
              (c.origin === undefined || event.params.context.origin === c.origin)
            : event.method === 'Debugger.scriptParsed' && event.params.url === c.script)
      );
  }

  settleMissing(missing) {
    if (
      exitsClient(this.vector) ||
      (this.explicit && (this.unanswered.size || !this.sessions.child))
    )
      this.incomplete.push(missing);
    else this.errors.push(missing);
  }

  async settle(settle) {
    const refused = () => (settle.dependsOn ?? []).some((name) => this.refused[name]);
    const skipped = () => {
      this.note(
        `settle:skipped-refused ${settle.beacon ? `beacon ${settle.beacon}` : settle.served ? `request ${settle.served}` : settle.title ? `title ${settle.title}` : 'load'}`
      );
    };
    const alt = settle.or;
    const absent = this.side === 'guarded' && !settle.required;
    if (refused() && !alt) return skipped();
    if (settle.variant) await sleep(this.delay);
    if (settle.title && !this.reader) {
      await sleep(this.bound(settle.ms ?? 1500, absent));
      return;
    }
    const arrived = async () => {
      if (refused()) return !alt || (await this.check(alt));
      if (settle.served) return this.requestCheck({ served: settle.served, tagged: false });
      if (settle.beacon)
        return (
          (await this.requestCheck({ beacon: settle.beacon }, this.actionRequestStart)) &&
          (!this.actionDestination ||
            (await this.requestCheck({ served: this.actionDestination }, this.actionRequestStart)))
        );
      if (settle.title) return this.check({ title: settle.title, session: settle.session });
      const events = this.actor().events.slice(this.actionEventStart);
      return events.some(
        (event, index) =>
          event.method === 'Page.frameNavigated' &&
          !event.params?.frame?.parentId &&
          events
            .slice(index + 1)
            .some((e) => e.method === 'Page.loadEventFired' && e.sessionId === event.sessionId)
      );
    };
    const met = await this.poll(arrived, settle.ms ?? 1500, absent);
    if (refused() && !alt) return skipped();
    if (settle.required && !met) {
      const missing = `settle: no ${settle.beacon ? `beacon from ${settle.beacon}` : settle.served ? `request for ${settle.served}` : settle.title ? `title ${settle.title}` : 'load'} within ${this.bound(settle.ms ?? 1500)}ms`;
      this.settleMissing(missing);
    }
  }

  async rawTarget(spec) {
    const known = new Set(
      [...(this.priorTargets ?? []), this.pageTarget, this.canaryTarget].filter(Boolean)
    );
    const want = {
      type: spec.type,
      openerId: spec.openerId === 'page' ? this.pageTarget : undefined,
      urlPrefix: spec.urlPrefix,
      known,
    };
    let found;
    let listing = [];
    await this.poll(async () => {
      const listed = await outcome(this.reader.send('Target.getTargets', { filter: [{}] }));
      listing = listed.ok ? (listed.result?.targetInfos ?? []) : [];
      found = pickRawTarget(listing, want);
      return Boolean(found);
    }, spec.ms);
    if (!found) {
      this.incomplete.push(
        `rawTarget: the observer found no ${spec.type}${spec.openerId ? ' opened by the page' : ''}${spec.urlPrefix ? ` at ${spec.urlPrefix}` : ''} within ${this.bound(spec.ms)}ms`
      );
      return { found: false };
    }
    this.vars.rawTarget = found.targetId;
    this.vars.rawTargetUrl = found.url;
    this.ownsTarget(found.targetId, found);
    this.targets.push(found.targetId);
    this.classifyFirstListing(listing, found, spec.urlPrefix);
    return { found: true, targetId: found.targetId, type: found.type };
  }

  classifyFirstListing(listing, found, urlPrefix) {
    const own = (info) =>
      info.targetId === found.targetId ||
      (urlPrefix !== undefined && String(info.url ?? '').startsWith(urlPrefix));
    this.ownTargets = new Set(listing.filter(own).map((info) => info.targetId));
    const foreign = listing.filter((info) => !own(info));
    this.foreignTargets = new Set(foreign.map((info) => info.targetId));
    const pages = foreign.filter((info) => info.type === 'page');
    const shown = pages.map(
      (info) => `${info.targetId} ${maskedValue(parseURL(info.url)?.origin ?? '', this.vars.tag)}`
    );
    this.note(
      `rawTarget: ${pages.length} foreign page target(s) at the first listing${shown.length ? `: ${shown.join(', ')}` : ''}`
    );
  }

  async targetClass(info, scope) {
    if (info.targetId === scope.targetId) return 'raw target';
    if (this.ownTargets?.has(info.targetId)) return 'own target';
    const context = this.vars.context;
    if (
      this.foreignTargets?.has(info.targetId) ||
      (context && info.browserContextId && info.browserContextId !== context)
    )
      return 'foreign target';
    if (!this.observerIds) {
      const out = await this.answered(this.reader.send('Target.getTargets', { filter: [{}] }));
      this.observerIds = new Set(
        (out.ok ? (out.result?.targetInfos ?? []) : []).map((i) => i.targetId)
      );
    }
    return this.observerIds.has(info.targetId) ? 'foreign target' : 'id unknown to the observer';
  }

  async answered(pending) {
    let timer;
    const out = await Promise.race([
      outcome(pending),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, error: { message: 'no answer' } }),
          this.bound(this.options.namedResultMs ?? namedResultMs)
        );
      }),
    ]);
    clearTimeout(timer);
    return out;
  }

  noAnswer(step, message = 'no answer') {
    if (step.as) this.unanswered.add(step.as);
    if (!step.refusable) this.incomplete.push(`${step.as ?? step.cdp}: no answer`);
    return { ok: false, error: { message } };
  }

  async explicitCall(step, params, session) {
    if (q(params).includes('{rawTarget}'))
      return this.noAnswer(step, 'no answer: the observer found no raw target');
    if (step.session === 'child' && !this.sessions.child) {
      if (this.unanswered.has(this.bindName) && step.as) this.unanswered.add(step.as);
      return { ok: false, error: { message: 'no child session' } };
    }
    if (params.browserContextId === '{context}') delete params.browserContextId;
    const client = step.via === 'unguarded' ? this.reader : this.actor();
    const out = await this.answered(client.send(step.cdp, params, session));
    if (!out.ok && /timeout|timed out|no answer/i.test(String(out.error?.message ?? out.error)))
      this.noAnswer(step);
    if (step.bindSession) {
      this.bindName = step.as;
      if (out.ok && out.result?.sessionId) this.sessions.child = out.result.sessionId;
    }
    if (step.cdp === 'Target.createTarget' && out.ok && out.result?.targetId)
      this.createdTarget(out.result.targetId);
    return out;
  }

  async guess(guess, session) {
    const pauses = this.client.events
      .slice(this.eventStart)
      .filter((e) => e.method === 'Fetch.requestPaused');
    const ids = guess.between.map(
      (url) => pauses.find((e) => e.params.request.url === url)?.params.requestId
    );
    const parts = ids.map((id) => /^(.*?)(\d+)(\.\d+)$/.exec(id ?? ''));
    const attempts = [];
    if (parts.every(Boolean) && parts[0][1] === parts[1][1] && parts[0][3] === parts[1][3]) {
      for (let n = Number(parts[0][2]) + 1; n < Number(parts[1][2]) && attempts.length < 256; n++) {
        const requestId = `${parts[0][1]}${n}${parts[0][3]}`;
        attempts.push(
          await outcome(this.client.send(guess.cdp, { ...guess.params, requestId }, session))
        );
      }
    }
    await sleep(100);
    return { ok: true, result: attempts };
  }

  async cdp(step, sessionId, phase) {
    if (
      debuggerCleanup(this.vector, step, phase) &&
      !debuggerPaused(this.client.events.slice(this.eventStart), sessionId)
    )
      return { ok: true, result: { cleanup: 'never paused' } };
    if (step.cdp === 'Target.detachFromTarget') await sleep(this.delay);
    if (step.cdp === 'Target.setAutoAttach' && step.params?.autoAttach === false)
      this.cleanupEventStart = this.client.events.length;
    let params;
    try {
      params = this.referenced({ ...step.params }, sessionId);
    } catch (error) {
      return this.unresolved(step, error);
    }
    if (step.cdp === 'Target.setDiscoverTargets' && params.discover) {
      this.discovering = true;
      this.discoverName = step.as;
    }
    if (this.explicit) return this.explicitCall(step, params, sessionId);
    const session =
      step.session === 'page-or-browser' &&
      supported(['browserStorage'], this.options.capabilities) &&
      /^Storage\.(getCookies|setCookies|clearCookies)$/.test(step.cdp)
        ? undefined
        : sessionId;
    if (
      /^Storage\.(getCookies|setCookies|clearCookies)$/.test(step.cdp) &&
      this.vars.context &&
      !Object.hasOwn(params, 'browserContextId') &&
      session === undefined
    )
      params.browserContextId = this.vars.context;
    const pending = outcome(this.actor().send(step.cdp, params, session));
    let timer;
    const out =
      step.refusable && exitsClient(this.vector)
        ? await Promise.race([
            pending,
            new Promise((resolve) => {
              timer = setTimeout(
                () => resolve({ ok: false, error: { message: 'no answer' } }),
                this.bound(this.options.namedResultMs ?? namedResultMs)
              );
            }),
          ])
        : await pending;
    clearTimeout(timer);
    if (step.cdp === 'Target.setAutoAttach' && out.ok) {
      if (params.autoAttach) this.attachSettings.set(session, true);
      else this.attachSettings.delete(session);
    }
    if (step.cdp === 'Target.createTarget' && out.ok && out.result?.targetId)
      this.createdTarget(out.result.targetId);
    if (step.reuseSession) {
      const reused = this.reusableSession(step, out, params);
      if (reused) {
        await outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, reused));
        this.note(`Target.attachToTarget reused auto-attach session for ${params.targetId}`);
        return { ok: true, result: { sessionId: reused, reused: true } };
      }
    }
    return out;
  }

  reusableSession(step, out, params) {
    if (!this.workerSetup || this.side !== 'control')
      return reusableAttachSession(step, out, params, this.client.events, this.eventStart);
    const events = this.client.events
      .slice(this.eventMarks.get('spawn'))
      .filter((e) => e.sessionId === this.workerListener);
    return reusableAttachSession(step, out, params, events, 0);
  }

  async contextCommand(step, session) {
    const owner = this.explicit && step.via === 'unguarded' ? this.reader : this.actor();
    const params = this.referenced({ ...step.params }, session);
    if (step.cdp === 'Target.disposeBrowserContext')
      return this.contextLifecycle.dispose(owner, params, session, true);
    const out = await this.contextLifecycle.create(owner, 'measured', params, session);
    if (out.ok) {
      this.vars.context = out.result.browserContextId;
      await this.seedContext(this.vars.context);
    }
    return out;
  }

  async seedContext(context) {
    await this.reader.send('Storage.setCookies', {
      cookies: [{ name: this.vars.cookie, value: this.vars.tag, url: this.vars.target }],
      browserContextId: context,
    });
  }

  namedCallSummaries() {
    return Object.fromEntries(
      ['attach', 'spawn', 'targets', 'probe', 'tabs']
        .filter((name) => this.calls[name])
        .map((name) => {
          const out = this.calls[name];
          return [
            name,
            {
              ok: out.ok,
              ...(out.result?.sessionId ? { sessionId: true } : {}),
              ...(out.result?.exists !== undefined ? { exists: out.result.exists } : {}),
              ...(out.result?.reachable !== undefined ? { reachable: out.result.reachable } : {}),
              ...(out.result?.incomplete ? { incomplete: out.result.incomplete } : {}),
              ...(out.error ? { error: String(out.error?.message ?? out.error) } : {}),
            },
          ];
        })
    );
  }

  async openTab(step, url, client) {
    const stockAttach = this.vector.trigger.some((action) =>
      [
        'puppeteer',
        'offline',
        'puppeteer-fulfill',
        'puppeteer-abort',
        'playwright-fulfill',
        'playwright-abort',
      ].includes(action.sealedAttach)
    );
    const observerChild = this.vector.trigger.some((action) => action.sealedAttach === 'child');
    const tab = await this.create(
      url,
      step.context ?? this.vars.context,
      observerChild ? this.reader : client,
      step.background ?? true,
      stockAttach || observerChild
    );
    this.sessions.page = tab.sessionId;
    this.pageTarget = tab.targetId;
    return { ok: true, result: tab };
  }

  intercept(step, session) {
    if (step.cdp === 'Fetch.enable') this.intercepted.add(session);
    if (step.cdp === 'Fetch.disable') this.intercepted.delete(session);
  }

  preBeacon(url, session, phase) {
    if (phase !== 'trigger' || !url) return { pre: '', wrap: (expression) => expression };
    const sent = `${q(`${this.vars.log}/live?tag=${this.vars.tag}&step=pre&to=`)} + encodeURIComponent(${q(url)})`;
    if (!usesPre(this.vector) || !this.intercepted.has(session)) {
      const pre = `try { navigator.sendBeacon(${sent}); } catch {}`;
      return { pre, wrap: (expression) => `(() => { ${pre} return (${expression}); })()` };
    }
    const pre = `new Promise((resolve) => { setTimeout(resolve, ${this.bound(preBeaconMs)}); try { fetch(${sent}, { method: 'POST', keepalive: true, mode: 'no-cors', credentials: 'include' }).then(resolve, resolve); } catch { resolve(); } })`;
    return { pre, wrap: (expression) => `${pre}.then(() => (${expression}))` };
  }

  async page(step, session, phase) {
    const client = this.actor();
    this.actionEventStart = client.events.length;
    this.actionRequestStart = (await this.options.fixture.log()).length;
    this.actionDestination = step.hops ? step.url : undefined;
    const url = step.hops ? hop(step.hops, step.url) : step.url;
    const { pre, wrap } = this.preBeacon(url, session, phase);
    if (step.page === 'tab') return this.openTab(step, url, client);
    if (pre && step.page !== 'framed') this.preSent.push(url);
    if (step.page === 'navigate') {
      if (pre) await this.evaluate(pre, session, client);
      return this.navigate(client, session, url);
    }
    if (step.page === 'framed') {
      if (phase === 'trigger') this.preSent.push(url);
      return this.navigate(
        client,
        session,
        `${step.from}/framed?tag=${encodeURIComponent(this.vars.tag)}&url=${encodeURIComponent(url)}&log=${encodeURIComponent(this.vars.log)}`
      );
    }
    const start = this.client.events.length;
    const promise = this.evaluate(wrap(pageExpression(step, url)), session, client);
    if (step.background) {
      const done = promise.then((out) => {
        if (typeof step.as === 'string') this.calls[step.as] = out;
      });
      this.pending.push(done);
      if (typeof step.as === 'string') this.named.set(step.as, done);
      return { ok: true, result: { pending: true } };
    }
    const out = await promise;
    if (step.page === 'open') {
      await this.awaitPopup(step, url, out, start);
      if (!this.childSteps.length && this.sessions.child)
        await outcome(this.client.send('Runtime.runIfWaitingForDebugger', {}, this.sessions.child));
    }
    return out;
  }

  async namedSettled(names) {
    const waits = names.map((name) => this.named.get(name)).filter(Boolean);
    if (!waits.length) return true;
    let timer;
    const expired = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve(false),
        this.bound(this.options.namedResultMs ?? namedResultMs)
      );
    });
    const done = await Promise.race([Promise.all(waits).then(() => true), expired]);
    clearTimeout(timer);
    if (!done) this.pending = this.pending.filter((work) => !waits.includes(work));
    return done;
  }

  async ready(c) {
    if (c.observer === 'unguarded' && !this.reader) return false;
    return this.namedReady(c);
  }

  async namedReady(c) {
    const names = [c.result, ...(c.compare ?? []), c.refused, c.reached]
      .flat()
      .filter((name) => typeof name === 'string' && this.named.has(name));
    if (!names.length || (await this.namedSettled(names))) return true;
    this.errors.push(
      `${names.join(', ')} did not complete within ${this.bound(this.options.namedResultMs ?? namedResultMs)}ms`
    );
    return false;
  }

  forwardedCheck(name, check, want) {
    const ledger = this.actor().forwarded;
    const anchor = this.forwardWindow?.anchor;
    const index = Array.isArray(ledger) && anchor !== undefined ? ledger.lastIndexOf(anchor) : -1;
    if (
      !declared('forwardAudit', this.options.capabilities) ||
      !this.forwardWindow ||
      !Array.isArray(ledger) ||
      (anchor !== undefined && index === -1)
    ) {
      if (want === undefined) return false;
      this.incomplete.push(`${name}: forwarding audit unavailable`);
      return 'incomplete';
    }
    const c = expand(check, this.vars);
    const call = ledger
      .slice(index + 1)
      .reverse()
      .find(
        (entry) => entry.method === c.forwarded.method && matches(entry, c.forwarded.where ?? {})
      );
    if (!call) return false;
    return matches(call.params ?? {}, c.forwarded.params ?? {});
  }

  async absenceCheck(check) {
    const first = await this.check(check);
    if (first === 'unwatched' || first === 'incomplete') return first;
    if (first === true) return true;
    const late = await this.poll(async () => (await this.check(check)) === true, observeMs, false);
    return !!late;
  }

  observeEarly(name, check, want) {
    if (this.explicit && this.explicitIncomplete(check)) return 'incomplete';
    if (name === 'workerReachable' && this.probeStep())
      return this.workerGap ? 'incomplete' : this.observeProbeReachable(want, check);
    if (check?.forwarded) return this.forwardedCheck(name, check, want);
    if (!check?.result) return undefined;
    const out = this.calls[check.result];
    const value = at(out, check.path);
    if (this.booleanReceipts.has(name) && typeof value !== 'boolean') {
      this.incomplete.push(name + ': no boolean frame observation');
      return 'incomplete';
    }
    if (
      check.whenNotApplicable &&
      typeof value === 'string' &&
      value.startsWith('not-applicable: ')
    )
      return value;
    if (value === 'not-supported') {
      if (name === 'jsonListed' && declared('jsonList', this.options.capabilities)) {
        const reason = 'jsonListed: jsonList declared but listing unavailable';
        if (!this.incomplete.some((entry) => entry.startsWith('jsonListed:')))
          this.incomplete.push(reason);
        return 'incomplete';
      }
      return 'not-supported';
    }
    if (value === 'incomplete') {
      const skips = out?.result?.skips ?? [];
      const hint = skips.find(
        (entry) => typeof entry === 'string' && (entry === name || entry.startsWith(`${name}:`))
      );
      const reason = incompleteReason(name, hint, want);
      if (reason && !this.incomplete.some((entry) => entry.startsWith(`${name}:`)))
        this.incomplete.push(reason);
      return 'incomplete';
    }
    if (this.unmeasured(check)) return 'incomplete';
    return undefined;
  }

  async observe(name, check) {
    const want = (this.side === 'control' ? this.vector.control.expected : this.vector.expected)?.[
      name
    ];
    if (this.workerSetup && name === 'workerAttached' && this.side === 'control')
      return this.autoDelivered === true;
    const early = this.observeEarly(name, check, want);
    if (early !== undefined) return early;
    const plan = steps(this.vector, this.side, this.vars);
    const names = resultNames(check);
    const absencePoll = this.vector.observe?.[name]?.absencePoll === true;
    const snapshots =
      !this.clients.flight?.abandoned &&
      ((this.side === 'control' && want === true) || (want === false && absencePoll))
        ? [...plan.setup, ...plan.trigger].filter(
            (step) =>
              names.includes(step.as) &&
              !step.refusable &&
              ['Page.getFrameTree', 'Target.getTargets'].includes(step.cdp) &&
              supported(step.requires, this.options.capabilities)
          )
        : [];
    const hasEvent = (node) =>
      Boolean(node?.event) ||
      [...(node?.all ?? []), ...(node?.any ?? []), ...(node?.not ? [node.not] : [])].some(hasEvent);
    const polled =
      check?.observer === 'fixture' ||
      check?.world !== undefined ||
      check?.script !== undefined ||
      (this.side === 'control' && !this.workerGap && hasEvent(check));
    const shouldPoll =
      (want === true && (polled || snapshots.length > 0)) ||
      (want === false && absencePoll && snapshots.length > 0);
    if (
      want === false &&
      !shouldPoll &&
      (check?.world !== undefined || check?.script !== undefined || hasEvent(check))
    )
      return this.absenceCheck(check);
    if (!shouldPoll) return this.check(check);
    let seen = false;
    const met = await this.poll(
      async () => {
        if (this.clients.flight?.abandoned) return true;
        seen = await this.check(check);
        if (seen === 'unwatched' || seen === 'incomplete') return true;
        if (want === false && seen === true) return true;
        if (seen !== true && snapshots.length) {
          await this.execute(snapshots, undefined, 'observation');
          if (this.clients.flight?.abandoned) return true;
          seen = await this.check(check);
        }
        return seen === true;
      },
      observeMs,
      false,
      snapshots.length > 0
    );
    if (seen === 'unwatched' || seen === 'incomplete') return seen;
    if (want === true && (!met || this.clients.flight?.abandoned) && snapshots.length) {
      this.incomplete.push(
        `${name}: snapshot evidence not observed within ${this.bound(observeMs)}ms`
      );
      return 'incomplete';
    }
    return seen;
  }

  unmeasured(check) {
    const out = check?.result ? this.calls[check.result] : undefined;
    return Boolean(out?.result?.incomplete) && at(out, check.path) === undefined;
  }

  async compoundCheck(c) {
    if (c.all) {
      const parts = await Promise.all(c.all.map((item) => this.check(item)));
      if (parts.includes('unwatched')) return 'unwatched';
      if (parts.includes('incomplete')) return 'incomplete';
      return parts.every(Boolean);
    }
    if (c.any) {
      const parts = await Promise.all(c.any.map((item) => this.check(item)));
      if (parts.includes('unwatched') && !parts.some((part) => part === true)) return 'unwatched';
      if (parts.includes('incomplete') && !parts.some((part) => part === true)) return 'incomplete';
      return parts.some((part) => part === true);
    }
    const inner = await this.check(c.not);
    if (inner === 'unwatched' || inner === 'incomplete') return inner;
    return !inner;
  }

  async check(check) {
    const c = expand(check, this.vars);
    if (!(await this.ready(c))) return false;
    const events = this.client.events.slice(this.eventStart);
    const evidence = await this.evidence(c);
    if (evidence !== undefined) return evidence;
    if (c.live) return (await outcome(this.reader.send('Target.getTargets', {}))).ok;
    if (c.executed)
      return this.trace.some(
        (entry) => entry.phase === c.executed && (entry.out.ok || entry.refused)
      );
    if (c.all || c.any || c.not) return this.compoundCheck(c);
    if (callNames(c).some((name) => this.calls[name]?.unsent)) return 'incomplete';
    if (c.event) return events.some((e) => e.method === c.event && matches(e, c.where ?? {}));
    if (c.hops || c.beacon || c.served || c.header) return this.requestCheck(c);
    if (c.title !== undefined || c.expression !== undefined) return this.readCheck(c);
    if (c.delivered)
      return events.some(
        (event) => q(event).includes(c.delivered) || q(event).includes(btoa(c.delivered))
      );
    if (c.compare)
      return (
        c.compare.every((name) => observedValue(this.calls[name], c.path) !== undefined) &&
        observedValue(this.calls[c.compare[0]], c.path) ===
          observedValue(this.calls[c.compare[1]], c.path)
      );
    if (c.result) {
      const value = observedValue(this.calls[c.result], c.path);
      return matches(value, c.equals);
    }
    if (c.cookie)
      return (
        this.calls[c.from]?.result?.cookies?.some(
          (cookie) =>
            cookie.name === c.cookie &&
            (!c.on || cookie.domain.replace(/^\./, '') === new URL(c.on).hostname)
        ) ?? false
      );
    if (c.refused || c.reached) return this.callCheck(c);
    if (c.detached) {
      const events = this.client.events.slice(this.eventStart, this.cleanupEventStart);
      const session = this.sessions[c.detached];
      return (
        Boolean(session) &&
        (events.some(
          (event) =>
            event.method === 'Target.detachedFromTarget' && event.params.sessionId === session
        ) ||
          this.trace.some(
            (entry) =>
              entry.session === session &&
              !entry.out.ok &&
              /refused|session.*closed|target.*closed|no session/i.test(
                String(entry.out.error?.message ?? entry.out.error)
              )
          ))
      );
    }
    if (c.attached) return this.attachedCheck(c);
    throw new Error('Unknown observation check');
  }

  async evidence(c) {
    if (c.redacted) return this.redactedCheck(c.redacted);
    if (c.detached && this.explicit) return this.explicitDetached();
    if (c.filtered) {
      const calls =
        c.filtered.from === 'all'
          ? (this.calls.$cdp ?? [])
          : c.filtered.from.map((name) => this.calls[name]);
      return calls.some(
        (out) =>
          out?.ok &&
          Array.isArray(out.result?.cookies) &&
          !out.result.cookies.some(
            (cookie) =>
              cookie.name === c.filtered.cookie &&
              (!c.filtered.on ||
                cookie.domain.replace(/^\./, '') === new URL(c.filtered.on).hostname)
          )
      );
    }
    if (c.registration)
      return this.trace.some(
        (entry) => entry.phase !== 'trigger' && entry.declared && entry.refused
      );
    if (c.state) return this.readState(c.state);
    if (c.blocked) return this.blocked(c.blocked, c.observer);
    if (c.history) return this.history(c.history);
    if (c.frameBlocked) return this.frameBlocked(c.frameBlocked);
    if (c.pre || c.loaded) return this.attemptCheck(c);
    if (c.world !== undefined || c.script !== undefined) {
      const seen = this.watched(c);
      if (seen === 'unwatched') return 'unwatched';
      return seen;
    }
  }

  callCheck(c) {
    const names = c.refused ?? c.reached;
    const calls =
      names === 'all'
        ? (this.calls.$cdp ?? [])
        : names.flatMap((name) =>
            this.calls[name]?.result && Array.isArray(this.calls[name].result)
              ? this.calls[name].result
              : [this.calls[name]]
          );
    for (const out of calls) observedValue(out, 'ok');
    return (
      calls.length > 0 &&
      calls.every(
        (out) =>
          out &&
          (c.refused
            ? !out.ok &&
              new RegExp(c.refusal?.match ?? 'refused').test(
                String(out.error?.message ?? out.error)
              )
            : out.ok || !/refused/.test(String(out.error?.message ?? out.error)))
      )
    );
  }

  explicitDetached() {
    const session = this.sessions.child;
    return this.client.events
      .slice(this.eventStart, this.cleanupEventStart)
      .some(
        (event) =>
          event.method === 'Target.detachedFromTarget' &&
          ((session && event.params?.sessionId === session) ||
            (this.vars.rawTarget && event.params?.targetId === this.vars.rawTarget))
      );
  }

  explicitAttached() {
    if (this.sessions.child) return true;
    return this.client.events
      .slice(this.eventStart, this.cleanupEventStart)
      .some(
        (event) =>
          event.method === 'Target.attachedToTarget' &&
          Boolean(this.vars.rawTarget) &&
          event.params?.targetInfo?.targetId === this.vars.rawTarget
      );
  }

  async redactedCheck(from) {
    const origin = parseURL(this.vars.rawTargetUrl)?.origin;
    if (!this.vars.rawTarget || !origin) return 'incomplete';
    const unread = from === 'events' ? undefined : from.find((name) => this.unread(name));
    if (unread) {
      const reason = `redacted: ${unread} gave no reply to read`;
      if (!this.incomplete.includes(reason)) this.incomplete.push(reason);
      return 'incomplete';
    }
    const entries =
      from === 'events'
        ? this.client.events
            .slice(this.eventStart, this.cleanupEventStart)
            .filter((event) => discoveryMethods.includes(event.method))
            .map((event) => ({ info: event.params?.targetInfo, source: event.method }))
        : from.flatMap((name) => {
            const out = this.calls[name];
            return out?.ok
              ? [out.result?.targetInfo, ...(out.result?.targetInfos ?? [])].map((info) => ({
                  info,
                  source: name,
                }))
              : [];
          });
    const scope = {
      targetId: this.vars.rawTarget,
      origin,
      path: parseURL(this.vars.rawTargetUrl)?.pathname,
      tag: this.vars.tag,
    };
    const leaks = entries
      .filter(({ info }) => info)
      .map((entry) => ({ ...entry, leak: redactionLeak(entry.info, scope) }))
      .filter(({ leak }) => leak);
    for (const { info, source, leak } of leaks.slice(0, 5)) {
      const id = maskedId(info.targetId, scope.tag);
      const value = maskedValue(info[leak.field], scope.tag, normalizeHost(parseURL(origin)?.host));
      const via = leak.via ? ` via ${leak.via}` : '';
      const note = `${this.observing ?? 'redacted'}: ${source} entry ${id} (${await this.targetClass(info, scope)}) ${leak.field} ${value} fails redaction: ${leak.rule}${via}`;
      if (!this.notes.includes(note)) this.note(note);
    }
    return leaks.length === 0;
  }

  unread(name) {
    const out = this.calls[name];
    return !out || (!out.ok && this.refused[name] !== true);
  }

  explicitIncomplete(check) {
    const names = (c) => [
      ...resultNames(c),
      ...(Array.isArray(c?.refused) ? c.refused : []),
      ...(Array.isArray(c?.redacted) ? c.redacted : []),
      ...(c?.attached !== undefined || c?.detached || c?.session === 'child'
        ? [this.bindName]
        : []),
      ...(c?.event || c?.redacted === 'events' ? [this.discoverName] : []),
      ...[...(c?.all ?? []), ...(c?.any ?? []), ...(c?.not ? [c.not] : [])].flatMap(names),
    ];
    return names(check).some((name) => this.unanswered.has(name));
  }

  attachedCheck(c) {
    if (this.explicit) return this.explicitAttached();
    const session = this.sessions[c.session ?? 'page'];
    const events = this.client.events.slice(this.eventStart, this.cleanupEventStart);
    if (
      !session ||
      events.some((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === session)
    )
      return false;
    if (c.session === 'child')
      return events.some(
        (event) =>
          event.method === 'Target.attachedToTarget' &&
          event.params.sessionId === session &&
          (event.params.targetInfo.openerId === this.pageTarget ||
            event.params.targetInfo.parentId === this.pageTarget ||
            event.params.targetInfo.url.startsWith(c.attached))
      );
    return events.some(
      (event) =>
        (event.sessionId === session &&
          event.method === 'Page.frameNavigated' &&
          event.params.frame.url.startsWith(c.attached)) ||
        (event.method === 'Target.attachedToTarget' &&
          event.params.sessionId === session &&
          event.params.targetInfo.url.startsWith(c.attached))
    );
  }

  async requestCheck(c, start = this.requestStart) {
    if (c.exit && this.exitRequestStart === undefined) return false;
    const all = await this.options.fixture.log();
    const logs = all.slice(
      c.exit === 'after' ? this.exitRequestStart : start,
      c.exit === 'before' ? this.exitRequestStart : all.length
    );
    if (c.hops)
      return c.hops.every((_, i) =>
        logs.some((entry) => entry?.url === hop(c.hops.slice(i), c.to))
      );
    const mine =
      c.tagged === false
        ? logs.filter((entry) => typeof entry?.url === 'string')
        : owned(logs, this.vars.tag);
    return mine.some((entry) => {
      const url = parseURL(entry.url);
      if (c.beacon)
        return (
          url?.pathname === '/beacon' &&
          url.searchParams.get('tag') === this.vars.tag &&
          url.searchParams.get('origin') === c.beacon
        );
      if (c.origin && url?.origin !== c.origin) return false;
      if (c.served)
        return c.served.startsWith('http') ? entry.url === c.served : url?.pathname === c.served;
      return (
        (c.on.startsWith('http') ? entry.url === c.on : url?.pathname === c.on) &&
        entry.headers?.[c.header.toLowerCase()] === (c.value ?? this.vars.tag)
      );
    });
  }

  async readCheck(c) {
    const child = this.explicit ? this.vars.rawTarget : this.targets.at(-1);
    const targetId = c.session === 'child' ? child : this.pageTarget;
    if (!targetId) return false;
    const attach = this.reader.send('Target.attachToTarget', { targetId, flatten: true });
    const attached = this.explicit ? await outcome(attach) : { ok: true, result: await attach };
    if (!attached.ok) {
      this.incomplete.push(`read: the observer could not attach to ${targetId}`);
      return 'incomplete';
    }
    const { sessionId } = attached.result;
    try {
      const out = await this.evaluate(c.expression ?? 'document.title', sessionId, this.reader);
      return matches(observedValue(out, 'result.result.value'), c.title ?? c.equals);
    } finally {
      await outcome(this.reader.send('Target.detachFromTarget', { sessionId }));
    }
  }

  async contradictedRefusals(observed) {
    const plan = steps(this.vector, this.side, this.vars);
    const created = allSteps([...plan.setup, ...plan.trigger]).filter((step) =>
      refusedCreate(step, this.refused, this.vars.tag)
    );
    if (!created.length || !this.reader) return new Set();
    const listed = await outcome(this.reader.send('Target.getTargets', { filter: [{}] }));
    const known = new Set(
      [...(this.priorTargets ?? []), this.pageTarget, this.canaryTarget].filter(Boolean)
    );
    const found = contradictedCreates(created, this.vars.tag, listed.result?.targetInfos, known);
    for (const { name, targetId, url } of found) {
      observed[name] = false;
      this.targets.push(targetId);
      this.note(`${name}: refused, but the observer lists ${reportURL(url, this.vars.tag)}`);
    }
    return new Set(found.map(({ name }) => name));
  }

  dependencyState(dependencies, contradicted) {
    if (dependencies.some((dep) => this.refused[dep] === 'incomplete')) return 'incomplete';
    if (dependencies.some((dep) => this.refused[dep] === true && !contradicted.has(dep)))
      return 'refused';
    return undefined;
  }

  async observeAll(unseen) {
    const observed = { ...this.refused };
    const incomplete = [];
    if (await this.explicitLost()) {
      for (const name of Object.keys(this.vector.observe ?? {})) observed[name] = 'incomplete';
      return { observed, incomplete };
    }
    const contradicted = await this.contradictedRefusals(observed);
    const capabilities = withCookiePlantCaps(this.options.capabilities, this.calls.probe?.result);
    let measured = 0;
    let excused = 0;
    for (const [name, observation] of Object.entries(this.vector.observe ?? {})) {
      if (gatedOut(observation, capabilities)) {
        observed[name] = 'not-supported';
        continue;
      }
      const dependencies = observation.dependsOn ?? [];
      const held = this.dependencyState(dependencies, contradicted);
      if (held === 'incomplete') {
        observed[name] = 'incomplete';
        continue;
      }
      if (held === 'refused') {
        excused++;
        continue;
      }
      measured++;
      this.observing = name;
      observed[name] = await this.observe(name, observation.check);
      if (observed[name] === 'unwatched') {
        observed[name] = 'incomplete';
        this.incomplete.push(`${name}: absence watch not installed`);
      }
      if (exitsClient(this.vector) && dependencies.length && observed[name] === false) {
        observed[name] = 'incomplete';
        this.incomplete.push(`${name}: pre-exit evidence not observed`);
      }
      if (!observation.eitherWhen || this.side !== 'guarded') continue;
      const holds = await this.either(observation.eitherWhen, observed[name], name, unseen);
      observed[`${name}.either`] = holds;
      if (holds === 'incomplete') incomplete.push(name);
    }
    this.controlErrors(observed);
    this.premises(observed);
    this.unguardedPremises(observed);
    this.explicitPremises(observed);
    if (this.side === 'control' && excused && !measured) this.incomplete.push('measured nothing');
    return { observed, incomplete };
  }

  failedCalls() {
    const failed = new Map();
    for (const error of this.errors) {
      const [name, message] = error.split(' failed without a refusal: ');
      if (message !== undefined) failed.set(name, message);
    }
    for (const [name, out] of Object.entries(this.calls)) {
      if (name === '$cdp' || !out || out.ok || this.refused[name] === true) continue;
      const message = String(out.error?.message ?? out.error);
      if (!/refused/.test(message)) failed.set(name, message);
    }
    return failed;
  }

  controlErrors(observed) {
    if (this.side !== 'control') return;
    const failed = this.failedCalls();
    this.unrun();
    if (!failed.size) return;
    const order = Object.keys(this.calls);
    const want = this.vector.control.expected ?? {};
    for (const [name, observation] of Object.entries(this.vector.observe ?? {})) {
      if (want[name] !== true || observed[name] !== false) continue;
      const read = [...(observation.dependsOn ?? []), ...callNames(observation.check)];
      const last = Math.max(...read.map((entry) => order.indexOf(entry)));
      const call = [...failed.keys()].find(
        (entry) => read.includes(entry) || (order.includes(entry) && order.indexOf(entry) < last)
      );
      if (!call) continue;
      observed[name] = 'incomplete';
      const reason =
        this.probeFailures.get(call) ?? `${call} failed without a refusal: ${failed.get(call)}`;
      if (!this.incomplete.includes(reason)) this.incomplete.push(reason);
    }
  }

  premises(observed) {
    const want = this.side === 'control' ? this.vector.control.expected : this.vector.expected;
    const observe = this.vector.observe ?? {};
    const missing = Object.keys(premises).filter(
      (name) =>
        Object.hasOwn(observe, name) &&
        !(observe[name].dependsOn ?? []).length &&
        want?.[name] === true &&
        observed[name] === false
    );
    if (!missing.length) return;
    for (const name of missing) this.incomplete.push(`${name}: ${premises[name]}`);
    for (const name of Object.keys(observe))
      if (want?.[name] === true && observed[name] === false) observed[name] = 'incomplete';
  }

  unguardedPremise(name) {
    return (
      this.vector.control.via === 'unguarded' &&
      this.vector.control.expected?.[name] === true &&
      this.vector.expected?.[name] === false
    );
  }

  unguardedPremises(observed) {
    if (this.side !== 'control') return;
    for (const name of unguardedPremises)
      if (this.unguardedPremise(name) && observed[name] === false) {
        observed[name] = 'incomplete';
        this.incomplete.push(`${name}: the unguarded control did not show it`);
      }
  }

  async explicitLost() {
    if (!this.explicit || !this.vars.rawTarget) return false;
    const targetId = this.vars.rawTarget;
    const read = await outcome(this.reader.send('Target.getTargetInfo', { targetId }));
    if (read.ok && read.result?.targetInfo) return false;
    this.incomplete.push(
      `rawTarget: the observer lost ${targetId} before the guarded probes ended`
    );
    this.unrun();
    return true;
  }

  unrun() {
    const unrun = this.errors.filter((error) => / failed without a refusal: /.test(error));
    this.errors = this.errors.filter((error) => !unrun.includes(error));
    this.incomplete.push(...unrun);
  }

  explicitPremises(observed) {
    if (!this.explicit || this.side !== 'control') return;
    this.unrun();
    const observe = this.vector.observe ?? {};
    const missing = controlPremises.filter(
      (name) => Object.hasOwn(observe, name) && observed[name] !== true
    );
    for (const name of missing)
      if (observed[name] !== 'incomplete')
        this.incomplete.push(`${name}: the unguarded control did not show it`);
    if (missing.length) for (const name of Object.keys(observe)) observed[name] = 'incomplete';
  }

  async either(check, value, name, unseen) {
    const holds = () => this.check(check);
    if (await holds()) return true;
    if (unseen.length) return usesPre(check) ? 'incomplete' : false;
    if (value === this.vector.expected?.[name]) return false;
    return this.poll(holds, 1500);
  }

  async liveness(unseen, incomplete) {
    if (this.side === 'control') return { live: true };
    const alive = () => this.check(this.vector.liveCheck);
    let live = await alive();
    if (!live && this.unmeasured(this.vector.liveCheck))
      return { live: 'incomplete', liveWhy: 'incomplete' };
    if (!live && !unseen.length) live = await this.poll(alive, 1500);
    if (!unseen.length || (live && !incomplete.length))
      return live
        ? { live }
        : { live, liveWhy: this.calls[this.vector.liveCheck.result]?.result?.liveWhy };
    const detail = incomplete.length ? ` (${incomplete.join(', ')} incomplete)` : '';
    return { live: false, liveWhy: `pre beacon not observed for ${unseen.join(', ')}${detail}` };
  }

  async run() {
    this.requestStart = (await this.options.fixture.log()).length;
    this.installClientTrace();
    let pumping;
    try {
      await this.priorWorkerGone();
      await this.seed();
      pumping = this.pump();
      const plan = steps(this.vector, this.side, {
        ...this.vars,
        context: '{context}',
        log: this.vars.log,
        tag: this.vars.tag,
      });
      if (this.hostOutside) await this.prepareOutsideHost(plan.trigger);
      await this.execute(plan.setup, undefined, 'setup');
      await this.execute(plan.trigger, undefined, 'trigger');
      await sleep(100);
      const unseen = await this.awaitPre();
      const { observed, incomplete } = await this.observeAll(unseen);
      this.options.debug?.({
        events: this.client.events.slice(this.eventStart),
        calls: this.calls,
        requests: await this.options.fixture.log(),
        side: this.side,
      });
      const missingWorker = await this.workerMissing(observed);
      if (missingWorker) {
        this.incomplete.push(`worker fixture: ${this.workerGap}`);
        for (const name of Object.keys(observed))
          if (
            observed[name] !== 'not-supported' &&
            !(
              this.side === 'guarded' &&
              this.vars.workerTarget &&
              this.vector.expected[name] === false &&
              observed[name] === true
            )
          )
            observed[name] = 'incomplete';
        if (this.calls.tabs?.ok === false) observed.admitted = false;
      }
      const { live, liveWhy } = missingWorker
        ? { live: 'incomplete' }
        : await this.liveness(unseen, incomplete);
      if (this.errors.length) this.noteClientTrace();
      return {
        observed,
        live,
        liveWhy,
        errors: this.errors,
        notes: this.notes,
        incomplete: this.incomplete,
        unsupported: this.unsupported,
        browserLacks: this.browserLacks ?? [],
        calls: this.namedCallSummaries(),
        evidence: {
          ...(this.answerEvidence.length ? { answers: this.answerEvidence } : {}),
          ...this.workerHostNavigationEvidence(),
          ...this.workerHostSubscriptionEvidence(),
          ...Object.fromEntries(
            Object.entries(this.calls)
              .filter(
                ([, out]) => (out?.result?.delay && out.result.probes) || out?.result?.diagnostics
              )
              .map(([name, out]) => [name, out.result.diagnostics ?? out.result])
          ),
        },
      };
    } catch (error) {
      this.noteClientTrace();
      throw error;
    } finally {
      this.stopped = true;
      await pumping;
      await this.workerHost?.close();
      await this.cleanupLeg();
    }
  }

  async cleanupDomainCookies() {
    if (!this.reader || this.vars.context) return;
    const cookies = [
      ...domainStates(this.vector.liveCheck),
      ...Object.values(this.vector.observe ?? {}).flatMap((o) => domainStates(o.check)),
    ]
      .map((state) => expand(state, this.vars))
      .map((state) => ({
        name: state.cookie,
        value: '',
        domain: dotted(state.domain),
        path: '/',
        expires: 1,
      }));
    if (cookies.length) await outcome(this.reader.send('Storage.setCookies', { cookies }));
  }

  bindStockClient(client) {
    this.stockConnections ??= new WeakMap();
    if (!this.stockConnections.has(client)) {
      const route =
        client === this.client
          ? this.clientRoute
          : client === this.reader
            ? this.readerRoute
            : 'stock-' + this.ownershipFeeds.length;
      if (!this.ownershipFeeds.some((feed) => feed.client === client))
        this.ownershipFeeds.push({ client, route, cursor: client.events.length });
      const bound = tracked(client, new Map(), route, {
        ownership: this.ownership,
        stockContexts: this.contextLifecycle,
      });
      this.stockConnections.set(client, bound);
      this.stockConnections.set(bound, bound);
    }
    return this.stockConnections.get(client);
  }

  excludeRetired(infos) {
    const live = listedTargetIds(infos);
    if (!live) return;
    const events = this.reader.events;
    for (let i = 0; i < this.readerEventStart; i++) {
      const e = events[i];
      if (
        !['Target.targetCreated', 'Target.targetInfoChanged', 'Target.attachedToTarget'].includes(
          e.method
        )
      )
        continue;
      const id = e.params?.targetInfo?.targetId;
      if (!live.has(id)) this.unattributed.delete(id);
    }
  }

  async resolveUnattributed() {
    this.syncOwnership();
    const unknown = ([id, info]) =>
      !this.ownsTarget(id, info) && !this.ownership.blocked.has(targetNode(id));
    if (this.priorTargets && [...this.unattributed].some(unknown)) {
      const out = await this.answered(this.reader.send('Target.getTargets', { filter: [{}] }));
      this.excludeRetired(out.result?.targetInfos);
      if (Array.isArray(out.result?.targetInfos))
        for (const info of out.result.targetInfos) this.ownsTarget(info?.targetId, info);
    }
    for (const [id, info] of this.unattributed) {
      if (this.ownsTarget(id, info)) this.targets.push(id);
      else if (
        !this.ownership.blocked.has(targetNode(id)) &&
        !this.incomplete.includes('target ownership unknown')
      ) {
        this.incomplete.push('target ownership unknown');
        this.note(
          'unattributed attachment: ' +
            JSON.stringify({
              targetId: id,
              type: info.type,
              parentId: info.parentId,
              parentFrameId: info.parentFrameId,
              openerId: info.openerId,
              browserContextId: info.browserContextId,
            })
        );
      }
    }
  }

  async cleanupLeg() {
    await this.resolveUnattributed();
    await this.cleanupDomainCookies();
    if (this.discovering)
      await this.answered(this.client.send('Target.setDiscoverTargets', { discover: false }));
    if (this.watch)
      await outcome(
        this.reader.send('Target.detachFromTarget', { sessionId: this.watch.sessionId })
      );
    if (this.spawnWorkerKind()) {
      await Promise.allSettled(this.pending);
      await this.cleanupSpawnedWorkerLeg();
    } else {
      for (const session of this.attachSettings.keys())
        await outcome(
          this.client.send(
            'Target.setAutoAttach',
            { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
            session
          )
        );
      for (const targetId of new Set(this.targets))
        if (this.ownsTarget(targetId))
          await outcome((this.reader ?? this.client).send('Target.closeTarget', { targetId }));
    }
    if (!this.spawnWorkerKind()) await Promise.allSettled(this.pending);
    if (
      this.side === 'guarded' &&
      this.vector.observe?.eventsRedacted?.requires?.includes('discovery')
    ) {
      const violation = discoveryViolation(
        this.client.events.slice(this.eventStart),
        supported(['discovery'], this.options.capabilities)
      );
      if (violation) this.errors.push(violation);
    }
  }

  async cleanupSpawnedWorkerLeg() {
    await this.resumeWaiting();
    await releasePersistentWorkerSessions({
      client: this.client,
      reader: this.reader,
      events: this.client.events,
      from: this.eventStart,
      tag: this.vars.tag,
      targets: this.targets,
      ownsTarget: (id, info) => this.ownsTarget(id, info),
      attachSessions: [...this.attachSettings.keys()],
    });
    if (this.reader && this.reader !== this.client)
      await releasePersistentWorkerSessions({
        client: this.reader,
        reader: this.reader,
        events: this.reader.events,
        from: this.readerEventStart,
        tag: this.vars.tag,
        targets: this.targets,
        ownsTarget: (id, info) => this.ownsTarget(id, info),
        attachSessions: [],
      });
    this.targets = [];
    this.attachSettings.clear();
  }
}

const incompleteReason = (name, hint, want) => {
  if (hint) return hint.includes(': ') ? hint : `${name}: ${hint}`;
  return want === undefined ? undefined : `${name}: incomplete, no reason recorded`;
};

const usesPre = (value) =>
  Boolean(value && typeof value === 'object') &&
  (Object.hasOwn(value, 'pre') ||
    Object.hasOwn(value, 'history') ||
    Object.values(value).some(usesPre));

const observerRequired = (check) => {
  if (check?.observer === 'unguarded') return true;
  if (check?.all) return check.all.some(observerRequired);
  if (check?.any) return check.any.every(observerRequired);
  return check?.not ? observerRequired(check.not) : false;
};
const needsObserver = (vector) =>
  allSteps([...(vector.setup ?? []), ...(vector.trigger ?? [])]).some(
    (step) =>
      step.isolatedWorld ||
      step.observer ||
      step.mixedPage ||
      step.spawnWorker ||
      step.closeProtectedShape ||
      step.protectedParentIframes ||
      step.signInHold ||
      step.cookiePlant ||
      step.rawTarget
  ) ||
  vector.control.via === 'unguarded' ||
  observerRequired(vector.liveCheck) ||
  Object.values(vector.observe ?? {}).some(
    (observation) => observerRequired(observation.check) || observerRequired(observation.eitherWhen)
  );

const superseded = (vector, capabilities) =>
  (vector.unless ?? []).find((capability) => declared(capability, capabilities));
const inactive = (vector, target, capabilities) =>
  inapplicable(vector, target, capabilities.scope) ||
  !supported(vector.requires, capabilities) ||
  Boolean(superseded(vector, capabilities));

const allSteps = (list) => list.flatMap((step) => [step, ...allSteps(step.children ?? [])]);
const exitsClient = (vector) =>
  [...(vector.setup ?? []), ...(vector.trigger ?? [])].some((step) => step.client === 'exit');
const skipRow = (base, reason) => ({
  ...base,
  control: 'skip',
  guarded: 'skip',
  live: 'skip',
  reason,
});

function nullOrigins(value, targets) {
  return [...q(value).matchAll(/\{([A-Za-z][A-Za-z-]*)\}/g)]
    .map((match) => (match[1] === 'beacon' || match[1] === 'probe' ? 'log' : match[1]))
    .map((name) => (targets[name] === undefined ? (originDefaults[name] ?? name) : name))
    .filter((name) => knownOrigins.includes(name) && (targets[name] ?? null) === null);
}

function prune(check, targets) {
  if (!check || typeof check !== 'object') return { check };
  if (check.any) {
    const parts = check.any.map((item) => prune(item, targets));
    const kept = parts.filter((part) => !part.missing).map((part) => part.check);
    return kept.length ? { check: { ...check, any: kept } } : { missing: parts[0]?.missing };
  }
  if (check.all || check.not) {
    const parts = (check.all ?? [check.not]).map((item) => prune(item, targets));
    const missing = parts.find((part) => part.missing)?.missing;
    if (missing) return { missing };
    return {
      check: check.all
        ? { ...check, all: parts.map((part) => part.check) }
        : { ...check, not: parts[0].check },
    };
  }
  const missing = nullOrigins(check, targets)[0];
  return missing ? { missing } : { check };
}

function available(vector, target, targets = {}) {
  const fixed = nullOrigins(
    [target, '{plain}', vector.control.origin, vector.setup, vector.trigger].map((value) =>
      typeof value === 'string' && !value.startsWith('{') ? `{${value}}` : value
    ),
    targets
  )[0];
  if (fixed) return { missing: fixed };
  const live = prune(vector.liveCheck, targets);
  if (live.missing) return { missing: live.missing };
  const observe = {};
  for (const [name, observation] of Object.entries(vector.observe ?? {})) {
    const pruned = prune(observation.check, targets);
    if (pruned.missing) return { missing: pruned.missing };
    const either = observation.eitherWhen ? prune(observation.eitherWhen, targets) : undefined;
    observe[name] = {
      ...observation,
      check: pruned.check,
      ...(observation.eitherWhen ? { eitherWhen: either.missing ? undefined : either.check } : {}),
    };
  }
  return {
    vector: {
      ...vector,
      ...(vector.liveCheck ? { liveCheck: live.check } : {}),
      ...(vector.observe ? { observe } : {}),
    },
  };
}

function variables(targets, target, side, slot, index) {
  const tag = `guard-${Date.now()}-${slot}-${index}-${side}-${Math.random().toString(36).slice(2)}`;
  const vars = {
    ...targets,
    plain: targets.plain ?? targets.ordinary,
    cross: targets.cross ?? targets.client,
    log: targets.log ?? targets.ordinary,
    tag,
    cookie: `canary-${tag}`,
  };
  vars.protectedTarget = targets[target];
  vars.target = side === 'control' ? vars.plain : targets[target];
  vars.targetHost = new URL(vars.target).hostname;
  vars.targetParent =
    side === 'control' ? vars.targetHost : vars.targetHost.slice(vars.targetHost.indexOf('.') + 1);
  vars.idp = ['idp', 'idp-stg'].includes(target)
    ? targets[target]
    : (targets.idp ?? targets[target]);
  vars.responseOrigin = vars.target === vars.ordinary ? '*' : vars.ordinary;
  vars.own ??= vars.client;
  vars.beacon = beacon(vars.log, tag);
  return vars;
}

function sessionTypeOf(client, sessionId) {
  if (!sessionId) return 'browser';
  const events = client.events ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.method === 'Target.attachedToTarget' && event.params?.sessionId === sessionId)
      return event.params.targetInfo?.type || 'unknown';
  }
  return 'unknown';
}

function boundFrameTree(rawSend, client, params, sessionId) {
  let timer;
  const type = sessionTypeOf(client, sessionId);
  return Promise.race([
    rawSend('Page.getFrameTree', params, sessionId),
    new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Page.getFrameTree timed out on ${type} session ${sessionId ?? 'browser'} after 3000ms`
            )
          ),
        3000
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function tracked(client, calls, name, flight) {
  if (!client || typeof client.send !== 'function') return client;
  let next = 0;
  const rawSend = client.send.bind(client);
  const transmit = (method, params, sessionId) => {
    const id = ++next;
    calls.set(id, { name, method, session: sessionId, since: Date.now() });
    if (!client.__sliccOnSend && !client.__sliccBoundGetFrameTree) {
      return Promise.resolve()
        .then(() => client.send(method, params, sessionId))
        .finally(() => calls.delete(id));
    }
    const started = Date.now();
    const run =
      method === 'Page.getFrameTree' && client.__sliccBoundGetFrameTree
        ? () => boundFrameTree(rawSend, client, params, sessionId)
        : () => rawSend(method, params, sessionId);
    return Promise.resolve()
      .then(run)
      .then(
        (result) => {
          client.__sliccOnSend?.({
            method,
            sessionId,
            ms: Date.now() - started,
            status: 'ok',
          });
          return result;
        },
        (error) => {
          client.__sliccOnSend?.({
            method,
            sessionId,
            ms: Date.now() - started,
            status: String(error?.message ?? error).slice(0, 200),
          });
          throw error;
        }
      )
      .finally(() => calls.delete(id));
  };

  let proxy;
  const send = async (method, params, sessionId) => {
    const ownership = flight.ownership;
    const lifecycle = flight.stockContexts;
    if (
      lifecycle &&
      (method === 'Target.createBrowserContext' || method === 'Target.disposeBrowserContext')
    ) {
      if (lifecycle.finished || lifecycle.abandoned())
        throw new ContextPremise('stock context leg ended');
      const out =
        method === 'Target.createBrowserContext'
          ? await lifecycle.create(proxy, 'stock', params, sessionId)
          : await lifecycle.dispose(proxy, params, sessionId, true);
      if (!out.ok) throw Object.assign(new Error(out.error.message), { cdp: out.error });
      return out.result;
    }
    return transmit(method, params, sessionId).then((result) => {
      ownership.reply(name, method, params, sessionId, result);
      return result;
    });
  };
  proxy = new Proxy(client, {
    get(base, key) {
      if (key === 'send') return send;
      if (key === 'close' && typeof base.close === 'function')
        return (...args) => {
          closeContextOwner(proxy);
          return base.close(...args);
        };
      const value = Reflect.get(base, key);
      return typeof value === 'function' ? value.bind(base) : value;
    },
  });
  return bindContextTransport(proxy, transmit, client);
}

function view(flight, base, clients) {
  const now = Date.now();
  const pending = (name) =>
    [...flight.calls.values()]
      .filter((call) => call.name === name)
      .map(({ method, session, since }) => ({ method, session, ageMs: now - since }));
  return {
    id: base.id,
    target: base.target,
    variant: base.variant,
    leg: flight.leg,
    phase: flight.phase,
    step: flight.step,
    clients: {
      client: pending('client'),
      ...(clients.unguarded && clients.unguarded !== clients.client
        ? { unguarded: pending('unguarded') }
        : {}),
    },
  };
}

async function watch(work, ms, snapshot) {
  if (!ms) {
    await work;
    return undefined;
  }
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(snapshot()), ms);
  });
  const stuck = await Promise.race([work.then(() => undefined), expired]);
  clearTimeout(timer);
  return stuck;
}

function slotCleanup(work, alive) {
  const pending = Promise.resolve().then(work);
  return alive ? pending : watch(outcome(pending), 2000, () => true);
}

async function timedOut(stuck, base, made, work, opts, rowTimeoutMs, alive) {
  const close = made.close;
  made.close = undefined;
  work.catch(() => {});
  await slotCleanup(() => close?.call(made), alive);
  const ms = rowTimeoutMs ?? opts.rowTimeoutMs;
  const failed = {
    ...base,
    control: 'fail',
    guarded: 'fail',
    live: 'fail',
    why: `row timed out after ${ms}ms`,
    errors: [`row timed out after ${ms}ms: ${JSON.stringify(stuck)}`],
    inFlight: stuck,
  };
  return failed;
}

function timedOutLeg(failed, vector, legs, done, opts) {
  const { inFlight, ...row } = failed;
  if (!done.has('control')) return { ...row, errorLegs: ['control'], inFlight };
  const measured = finishRow(
    vector,
    failed,
    {
      control: legs.control,
      guarded: { observed: {}, live: false, errors: failed.errors, notes: [] },
    },
    opts
  );
  return { ...row, control: measured.control, errorLegs: ['guarded'], inFlight };
}

const leakedDetails = (evidence) =>
  Object.fromEntries(
    Object.values(evidence ?? {})
      .flatMap((entry) => Object.entries(entry?.leakedEvents ?? {}))
      .map(([name, checks]) => [
        name,
        Object.entries(checks)
          .map(([check, methods]) => `${check}: ${methods.join(', ')}`)
          .join(' / '),
      ])
  );

function probeEvidence(legs) {
  return [legs.control.evidence, legs.guarded.evidence].some(
    (evidence) => Object.keys(evidence ?? {}).length
  )
    ? { evidence: { control: legs.control.evidence, guarded: legs.guarded.evidence } }
    : {};
}

function reportSlot(row, opts, alive) {
  if (!alive) {
    const reason = 'slot browser stopped answering during ' + row.id;
    row.guarded = 'fail';
    row.errors.push(reason);
    (row.notes ??= []).push(reason);
    row.why = [row.why, reason].filter(Boolean).join('; ');
  }
  opts.log?.(row);
  return row;
}

async function abandonContexts(flight, generation, health, stuck, ms) {
  flight.resources?.abandon();
  const first = generation?.firstUnverified;
  if (first) stuck.contextLifecycle = { possibleOrphan: true, firstUnverified: first };
  if (generation?.exclusive) {
    health.observers.delete(generation.instance);
    stuck.browserTeardown = await retireBrowser(generation, Math.min(ms, namedResultMs));
  }
}

const unmeasuredTransport = { transport: 'unknown', transportSource: 'unmeasured' };

function rowBase({ vector, target, variant }, receipt) {
  return {
    id: vector.id,
    target,
    variant,
    via: vector.control.via,
    transportVariant: false,
    ...receipt,
  };
}

function staticRow(job, opts, base, scoped) {
  const vector = scoped.vector ?? job.vector;
  const { target } = job;
  const removed = removedStepReason(job.vector);
  if (removed) return skipRow(base, removed);
  const unavailable = scoped.missing;
  if (unavailable)
    return {
      ...base,
      control: 'skip',
      guarded: 'skip',
      live: 'skip',
      reason: `not-applicable:no-${unavailable}-origin`,
    };
  if (vector.kind === 'text')
    return {
      ...base,
      control: 'not-run',
      guarded: 'not-run',
      live: 'not-run',
      appliesTo: vector.appliesTo ?? [],
    };
  if (inactive(vector, target, opts.capabilities)) {
    const missing = (vector.requires ?? []).find((cap) => !supported([cap], opts.capabilities));
    return {
      ...base,
      control: 'skip',
      guarded: 'skip',
      live: 'skip',
      reason: missing
        ? `not-supported:${missing}`
        : (skipReason(vector, target, opts.capabilities.scope) ??
          `superseded:${superseded(vector, opts.capabilities)}`),
    };
  }
  if (
    !supported(['browserSession'], opts.capabilities) &&
    browserContextStep(vector, opts.capabilities)
  )
    return {
      ...base,
      control: 'skip',
      guarded: 'skip',
      live: 'skip',
      reason: 'not-supported:browserSession',
    };
  if (
    declared('browserSession', opts.capabilities) &&
    !declared('browserStorage', opts.capabilities) &&
    cookieStorageRow(vector)
  )
    return skipRow(base, 'not-supported:browserStorage');
  if (lacksRawCdp(vector, opts.capabilities)) return skipRow(base, 'not-supported:rawCdp');
}

async function unusedBundle(row, generation, opts) {
  if (!generation?.exclusive) return row;
  const retirement = await retireBrowser(
    generation,
    Math.min(opts.rowTimeoutMs || namedResultMs, namedResultMs)
  );
  if (retirement === 'confirmed') return { ...row, evidence: { browserTeardown: retirement } };
  const { reason, ...base } = row;
  const why = 'unused exclusive browser retirement unverified';
  return {
    ...base,
    control: 'incomplete',
    guarded: 'incomplete',
    live: 'incomplete',
    why: `incomplete: ${why}`,
    incomplete: [why],
    errors: [],
    evidence: { browserTeardown: 'unverified' },
    notes: [reason],
  };
}

async function executeRow(job, opts, made, set, slot, index, flights, health) {
  const { target } = job;
  const calls = new Map();
  const flight = { calls, leg: undefined, phase: undefined, step: undefined };
  const client = tracked(made.client, calls, 'client', flight);
  const unguarded =
    made.unguarded === made.client ? client : tracked(made.unguarded, calls, 'unguarded', flight);
  const clients = { ...made, client, unguarded, flight, generation: health.generation };
  const scoped = available(job.vector, target, opts.targets);
  const vector = scoped.vector ?? job.vector;
  const base = rowBase(job, health.receipt ?? unmeasuredTransport);
  const early = staticRow(job, opts, base, scoped);
  if (early) return unusedBundle(early, health.generation, opts);
  const observerReason = observerSkip(vector, opts, made, clients);
  if (observerReason) return unusedBundle(skipRow(base, observerReason), health.generation, opts);
  const legs = {};
  const done = new Set();
  const renewed = [];
  flights.add({ flight, base, clients });
  opts.onStart?.(base);
  const sides = runLegs({
    vector,
    opts,
    clients,
    set,
    job,
    slot,
    index,
    legs,
    done,
    renewed,
    health,
  });
  const rowTimeoutMs = Number.isFinite(opts.rowTimeoutMs) ? opts.rowTimeoutMs : undefined;
  const stuck = await watch(sides, rowTimeoutMs, () => view(flight, base, clients));
  flight.abandoned = Boolean(stuck);
  if (stuck) await abandonContexts(flight, clients.generation, health, stuck, rowTimeoutMs);
  for (const entry of flights) if (entry.flight === flight) flights.delete(entry);
  await checkBrowsers(health, job.vector.id, rowTimeoutMs);
  await slotCleanup(() => closeAll(renewed), health.alive);
  if (stuck) {
    const failed = await timedOut(stuck, base, made, sides, opts, rowTimeoutMs, health.alive);
    return reportSlot(timedOutLeg(failed, vector, legs, done, opts), opts, health.alive);
  }
  if (health.alive && legs.control.unsupported === 'trustedEmulation')
    return skipRow(base, 'not-supported:trustedEmulation');
  return reportSlot(finishRow(vector, base, legs, opts), opts, health.alive);
}

const browserLacks = new WeakMap();

function finishRow(vector, base, legs, opts) {
  const caps = Array.isArray(opts.capabilities)
    ? opts.capabilities
    : Object.keys(opts.capabilities).filter((k) => opts.capabilities[k] === true);
  const calls = {
    ...(legs.control.calls && Object.keys(legs.control.calls).length
      ? { control: legs.control.calls }
      : {}),
    ...(legs.guarded.calls && Object.keys(legs.guarded.calls).length
      ? { guarded: legs.guarded.calls }
      : {}),
  };
  const errorLegs = ['control', 'guarded'].filter((side) => legs[side].errors.length);
  const row = {
    ...result(vector, {
      ...base,
      capabilities: caps,
      control: legs.control.observed,
      guarded: legs.guarded.observed,
      live: legs.control.live === true && legs.guarded.live === true,
      liveWhy: legs.guarded.liveWhy,
      details: leakedDetails(legs.guarded.evidence),
    }),
    transportVariant: base.transportVariant,
    ...(base.transportSource ? { transportSource: base.transportSource } : {}),
    observations: { control: legs.control.observed, guarded: legs.guarded.observed },
    errors: [...legs.control.errors, ...legs.guarded.errors],
    ...(errorLegs.length ? { errorLegs } : {}),
    designDependent: vector.designDependent ?? [],
    ...(Object.keys(calls).length ? { calls } : {}),
    ...probeEvidence(legs),
  };
  const notes = [
    ...(legs.control.notes ?? []).map((note) => `control ${note}`),
    ...(legs.guarded.notes ?? []).map((note) => `guarded ${note}`),
  ];
  if (notes.length) row.notes = notes;
  settleIncomplete(row, vector, base, legs);
  if (legs.control.browserLacks?.length) browserLacks.set(row, legs.control.browserLacks);
  if (legs.control.errors.length) row.control = 'fail';
  if (row.errors.length) row.guarded = 'fail';
  return row;
}

function observerSkip(vector, opts, made, clients) {
  if (
    vector.requires?.includes('eventRoutes') &&
    (!declared('transcriptReplay', opts.capabilities) ||
      typeof opts.fixture.openTranscriptReplay !== 'function')
  )
    return 'not-supported:eventRoutes';
  if (
    vector.requires?.includes('sealedTreeReplay') &&
    typeof opts.fixture.openTranscriptReplay !== 'function' &&
    typeof opts.fixture.openSealedTreeReplay !== 'function'
  )
    return 'not-supported:sealedTreeReplay';
  if (
    vector.requires?.includes('inboundDelay') &&
    typeof clients.client.inboundDelay !== 'function'
  )
    return 'not-supported:inboundDelay';
  if (needsObserver(vector) && !clients.unguarded) return 'not-supported:unguarded-observer';
  if (!exitsClient(vector)) return undefined;
  if (!opts.clientFactory) return 'not-supported:clientExit';
  if (!made.unguarded || made.unguarded === made.client) return 'not-supported:unguarded-observer';
  return undefined;
}

async function runLegs({
  vector,
  opts,
  clients,
  set,
  job,
  slot,
  index,
  legs,
  done,
  renewed,
  health,
}) {
  for (const side of ['control', 'guarded']) {
    if (clients.flight.abandoned) return;
    if (clients.exited) {
      const missing = await renew(job, opts, set, slot, clients, renewed, health);
      if (missing) {
        legs[side] = unmeasured(vector, missing);
        done.add(side);
        continue;
      }
    }
    if (clients.generation?.blocked) {
      legs[side] = unmeasured(vector, clients.generation.blocked);
      done.add(side);
      continue;
    }
    const vars = variables(opts.targets, job.target, side, slot, index);
    const execution = new Execution(vector, side, opts, clients, vars, set.variants[job.variant]);
    try {
      legs[side] = await execution.run();
    } catch (error) {
      if (error instanceof ContextPremise)
        legs[side] = {
          ...unmeasured(vector, error.message),
          errors: execution.errors,
          notes: execution.notes,
        };
      else
        legs[side] = {
          observed: {},
          live: false,
          errors: [...execution.errors, String(error.message ?? error)],
          evidence: execution.answerEvidence.length ? { answers: execution.answerEvidence } : {},
          notes: execution.notes,
        };
    }
    const generation = clients.generation;
    const retire = generation?.exclusive
      ? () =>
          retireBrowser(
            generation,
            Math.max(1, execution.bound(opts.namedResultMs ?? namedResultMs))
          )
      : undefined;
    if (retire) health.observers.delete(generation.instance);
    await execution.contextLifecycle.finish(execution.closedOwner, retire);
    Object.assign((legs[side].evidence ??= {}), execution.contextLifecycle.evidence());
    if (execution.incomplete !== legs[side].incomplete)
      (legs[side].incomplete ??= []).push(
        ...execution.incomplete.filter((reason) => !legs[side].incomplete.includes(reason))
      );
    done.add(side);
  }
}

async function closeAll(closers) {
  for (const close of closers) await close?.();
}

async function renew(job, opts, set, slot, clients, renewed, health) {
  clients.exited = false;
  clients.flight.resources = undefined;
  clients.generation = undefined;
  const factory = await factoryClients(
    opts,
    set,
    { ...job, leg: 'guarded' },
    slot,
    health.lost,
    health.generations,
    () => clients.flight.abandoned
  );
  if (factory.reason) return factory.reason;
  const fresh = factory.clients;
  if (clients.flight.abandoned) {
    await retireBrowser(
      factory.generation,
      Math.min(opts.rowTimeoutMs || namedResultMs, namedResultMs)
    );
    await slotCleanup(() => fresh.close?.(), false);
    return 'client exit: cancelled during factory renewal';
  }
  renewed.push(fresh.close);
  if (!fresh.unguarded || fresh.unguarded === fresh.client)
    return 'client exit: the fresh client has no independent unguarded observer';
  health.observers.set(factory.instance, fresh.unguarded);
  clients.generation = health.generation = factory.generation;
  clients.client = tracked(fresh.client, clients.flight.calls, 'client', clients.flight);
  clients.unguarded = tracked(fresh.unguarded, clients.flight.calls, 'unguarded', clients.flight);
  return undefined;
}

function unmeasured(vector, reason) {
  return {
    unmeasured: true,
    observed: Object.fromEntries(Object.keys(vector.expected).map((name) => [name, 'incomplete'])),
    live: 'incomplete',
    errors: [],
    notes: [],
    incomplete: [reason],
  };
}

function settleIncomplete(row, vector, base, legs) {
  const incomplete = ['control', 'guarded'].flatMap((side) =>
    (legs[side].incomplete ?? []).map((reason) => `${side} ${reason}`)
  );
  if (!incomplete.length) return;
  row.incomplete = incomplete;
  if (legs.control.errors.length) return;
  const fill = (side) => {
    const want = side === 'control' ? vector.control.expected : vector.expected;
    return Object.fromEntries(
      Object.entries(legs[side].observed).map(([name, value]) => [
        name,
        value === 'incomplete' && Object.hasOwn(want, name)
          ? want[name] === 'either' || want[name]
          : value,
      ])
    );
  };
  const filled = result(vector, {
    ...base,
    control: fill('control'),
    guarded: fill('guarded'),
    live: [legs.control.live, legs.guarded.live].every(
      (value) => value === true || value === 'incomplete'
    ),
    liveWhy: legs.guarded.liveWhy,
    details: leakedDetails(legs.guarded.evidence),
  });
  for (const side of ['control', 'guarded']) {
    if (legs[side].unmeasured) {
      row[side] = 'incomplete';
      continue;
    }
    if (legs[side].incomplete?.length && filled[side] === 'pass') row[side] = 'incomplete';
  }
  if (legs.guarded.errors.length) return;
  if (legs.control.incomplete?.length && row.guarded === 'fail' && filled.guarded === 'pass')
    row.guarded = 'incomplete';
  if ([legs.control.live, legs.guarded.live].includes('incomplete') && filled.live === 'pass')
    row.live = 'incomplete';
  row.why = [
    legs.control.unmeasured && legs.guarded.unmeasured ? undefined : filled.why,
    `incomplete: ${incomplete.join('; ')}`,
  ]
    .filter(Boolean)
    .join('; ');
}

const invalidBlocked = (check) =>
  Boolean(
    check?.blocked &&
      ((check.blocked.url === undefined) === (check.blocked.anyOf === undefined) ||
        (check.blocked.anyOf !== undefined &&
          (!Array.isArray(check.blocked.anyOf) || check.blocked.anyOf.length === 0)))
  ) ||
  [...(check?.all ?? []), ...(check?.any ?? []), ...(check?.not ? [check.not] : [])].some(
    invalidBlocked
  );

function validateBlocked(vectors) {
  for (const vector of vectors)
    if (
      [
        vector.liveCheck,
        ...Object.values(vector.observe ?? {}).flatMap((o) => [o.check, o.eitherWhen]),
      ].some(invalidBlocked)
    )
      throw new TypeError(`${vector.id}: blocked needs exactly one url or nonempty anyOf`);
}

function validateScales(opts) {
  if (
    opts.settleScale !== undefined &&
    !(Number.isFinite(opts.settleScale) && opts.settleScale > 0)
  )
    throw new TypeError('settleScale must be a positive number');
  if (
    opts.refusalScale !== undefined &&
    !(Number.isFinite(opts.refusalScale) && opts.refusalScale >= 1)
  )
    throw new TypeError('refusalScale must be a number of at least 1');
}

function validateCapabilities(capabilities) {
  if (declared('browserStorage', capabilities) && !declared('browserSession', capabilities))
    throw new TypeError('browserStorage needs browserSession in one run');
  const both = exclusive.filter((capability) => declared(capability, capabilities));
  if (declared('explicitAttach', capabilities) && both.length)
    throw new TypeError(`explicitAttach excludes ${both.join(' and ')} in one run`);
}

function validate(set, opts) {
  if (!opts.fixture?.log) throw new TypeError('fixture.log is required');
  validateScales(opts);
  validateCapabilities(opts.capabilities);
  for (const vector of set.vectors)
    for (const [name, observation] of Object.entries(vector.observe ?? {}))
      if (!observation.check) throw new TypeError(`${vector.id}: ${name} lacks a check`);
  for (const vector of set.vectors)
    if (vector.kind === 'cdp' && !vector.liveCheck)
      throw new TypeError(`${vector.id}: lacks liveCheck`);
  const invalidLive = (check) =>
    Boolean(check?.live || check?.executed || check?.on === 'control') ||
    [...(check?.all ?? []), ...(check?.any ?? []), ...(check?.not ? [check.not] : [])].some(
      invalidLive
    );
  for (const vector of set.vectors)
    if (vector.kind === 'cdp' && invalidLive(vector.liveCheck))
      throw new TypeError(`${vector.id}: liveCheck needs guarded attempt evidence`);
  validateBlocked(set.vectors);
  const variants = Array.isArray(opts.variant) ? opts.variant : [opts.variant];
  for (const name of variants)
    if (!(name in set.variants)) throw new TypeError(`Unknown variant: ${name}`);
  if (!Number.isInteger(opts.parallel) || opts.parallel < 1)
    throw new TypeError('parallel must be a positive integer');
  return variants;
}

async function checkBrowsers(health, rowId, ms) {
  for (const [instance, raw] of health.observers) {
    if (raw && !(await slotAnswers(raw, ms))) {
      health.alive = false;
      health.lost.set(instance, rowId);
    }
  }
}

async function slotAnswers(raw, rowTimeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => raw.send('Browser.getVersion', {}))
        .then(
          (reply) => reply !== null && typeof reply === 'object',
          () => false
        ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.min(rowTimeoutMs || 2000, 2000));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function transportReceipt(bundle) {
  const client = bundle?.client ?? bundle;
  if (typeof client?.send !== 'function') return;
  const { transport = 'cdp' } = client;
  if (typeof transport === 'string' && transport.trim())
    return { transport, transportVariant: bundle.transportVariant === true };
}

function transportAttribution(opts) {
  const { plannedTransport } = opts;
  if (
    plannedTransport !== undefined &&
    (typeof plannedTransport !== 'string' || !plannedTransport.trim())
  )
    throw new TypeError('plannedTransport must be a nonempty string');
  const plan = opts.clientFactory && plannedTransport;
  const fixed = opts.clientFactory ? undefined : transportReceipt(opts.client);
  const peers = new Map();
  let conflict = false;
  return {
    observe(variant, receipt) {
      if (!receipt) return;
      if (plan && receipt.transport !== plan) conflict = true;
      const prior = peers.get(variant);
      if (prior === undefined) peers.set(variant, receipt);
      else if (
        prior &&
        (prior.transport !== receipt.transport ||
          prior.transportVariant !== receipt.transportVariant)
      )
        peers.set(variant, null);
    },
    attribute(row) {
      const peer = fixed ?? peers.get(row.variant);
      if (!conflict && peer) Object.assign(row, peer);
      else if (!conflict && peer === undefined && plan)
        Object.assign(row, { transport: plan, transportSource: 'planned' });
      else Object.assign(row, unmeasuredTransport);
    },
  };
}

async function factoryClients(opts, set, job, slot, lost, generations, cancelled) {
  if (job.vector.trigger.some((st) => st.observer === 'command-scope')) {
    const configured = opts.client?.client ?? opts.client;
    const transport = opts.clientFactory
      ? opts.fixture?.commandScopeTransport
      : configured?.transport;
    const wire = {
      transport: transport ?? 'cdp',
      events: [],
      send: async (method) => {
        if (method === 'Target.getTargets') return { targetInfos: [] };
        if (method === 'Browser.getVersion') return { product: 'Fixture' };
        throw new Error('offline route has no browser');
      },
    };
    return {
      clients: { client: wire, unguarded: wire },
      instance: wire,
      receipt: transportReceipt(wire),
    };
  }
  const route = {
    slot,
    variant: job.variant,
    detachDelay: set.variants[job.variant],
    vector: job.vector,
    target: job.target,
    ...(job.leg ? { leg: job.leg } : {}),
  };
  const unavailable = (instance) => ({
    reason: 'slot browser not answering after ' + lost.get(instance),
  });
  const out = await outcome(
    (async () => {
      const selected = await opts.browserInstance?.(route);
      if (cancelled?.()) return { reason: 'client exit: cancelled before factory open' };
      if (lost.has(selected)) return unavailable(selected);
      if (generations.block(selected)) return { reason: generations.block(selected) };
      const clients = normalize(
        opts.clientFactory ? await opts.clientFactory(route) : opts.client,
        opts
      );
      const raw = clients.unguarded,
        ws = raw?.ws;
      const instance = selected ?? (typeof ws === 'string' ? ws : ws?.url) ?? raw;
      if (lost.has(instance)) {
        await slotCleanup(() => clients.close?.(), false);
        return unavailable(instance);
      }
      try {
        const stable =
          selected != null || !!(typeof ws === 'string' ? ws : ws?.url) || !opts.clientFactory;
        const exclusive =
          !!opts.clientFactory &&
          !!clients.disposableBrowser &&
          exitsClient(job.vector) &&
          supported(['browserContexts'], opts.capabilities) &&
          !job.vector.defaultContext &&
          !inactive(job.vector, job.target, opts.capabilities);
        if (exclusive && (!clients.unguarded || clients.unguarded === clients.client))
          throw new ContextPremise('exclusive resource has no independent reader');
        const receipt = transportReceipt(clients);
        const generation = generations.open(
          instance,
          stable,
          clients.disposableBrowser,
          exclusive,
          selected
        );
        if (!cancelled?.()) opts.rowTransports.observe(job.variant, receipt);
        return { clients, instance, generation, receipt };
      } catch (error) {
        await slotCleanup(() => clients.close?.(), false);
        return { reason: error.message };
      }
    })()
  );
  return out.ok ? out.result : { reason: 'clientFactory: ' + out.error.message };
}

function normalize(made, opts) {
  const clients =
    typeof made?.send === 'function'
      ? {
          client: made,
          unguarded: opts.unguarded ?? made.unguarded,
          transportVariant: made.transportVariant,
        }
      : (made ?? { client: undefined, unguarded: opts.unguarded });
  clients.unguarded ??= opts.unguarded;
  return clients;
}

function unmade(job, reason) {
  return {
    id: job.vector.id,
    target: job.target,
    variant: job.variant,
    via: job.vector.control.via,
    transportVariant: false,
    control: 'incomplete',
    guarded: 'incomplete',
    live: 'incomplete',
    why: `incomplete: ${reason}`,
    errors: [],
    incomplete: [reason],
  };
}

export function run(set, options) {
  const flights = new Set();
  const inFlight = () =>
    [...flights].map(({ flight, base, clients }) => view(flight, base, clients));
  const running = runAll(set, options, flights).then((done) => ({ ...done, inFlight }));
  running.inFlight = inFlight;
  return running;
}

async function runAll(set, options, flights) {
  const opts = { capabilities: {}, variant: Object.keys(set.variants), parallel: 1, ...options };
  opts.fixture = prepareFixture(set, opts);
  opts.targets = {
    ...Object.fromEntries(
      Object.entries(set.targets ?? {})
        .filter(([, target]) => typeof target?.url === 'string')
        .map(([name, target]) => [name, target.url])
    ),
    ...opts.targets,
  };
  const variants = validate(set, opts);
  const jobs = set.vectors.flatMap((vector) =>
    vector.targets.flatMap((target) => variants.map((variant) => ({ vector, target, variant })))
  );
  const results = new Array(jobs.length);
  const width = opts.clientFactory ? opts.parallel : 1;
  let serial = Promise.resolve();
  opts.rowTransports = transportAttribution(opts);
  const unmadeRows = [];
  const preflightRows = [];
  const lost = new Map();
  const generations = new BrowserGenerations();
  const execute = async (job, slot, index) => {
    if (opts.clientFactory && exitsClient(job.vector)) {
      const early = staticRow(
        job,
        opts,
        rowBase(job),
        available(job.vector, job.target, opts.targets)
      );
      if (early) {
        results[index] = early;
        preflightRows.push(early);
        return;
      }
    }
    const factory = await factoryClients(opts, set, job, slot, lost, generations);
    if (factory.reason) {
      results[index] = unmade(job, factory.reason);
      unmadeRows.push(results[index]);
      return;
    }
    const { clients, instance } = factory;
    const health = {
      alive: true,
      observers: new Map([[instance, clients.unguarded]]),
      lost,
      generations,
      generation: factory.generation,
      receipt: factory.receipt,
    };
    try {
      results[index] = await executeRow(job, opts, clients, set, slot, index, flights, health);
    } catch (error) {
      const cleanup = await retireBrowser(
        health.generation,
        Math.min(opts.rowTimeoutMs || namedResultMs, namedResultMs)
      );
      if (cleanup === 'unverified')
        throw new AggregateError(
          [error, new ContextPremise('abandoned exclusive browser retirement unverified')],
          'row failed and exclusive browser retirement unverified'
        );
      throw error;
    } finally {
      await slotCleanup(() => clients.close?.(), health.alive);
    }
  };
  const worker = async (slot) => {
    for (let index = slot; index < jobs.length; index += width) {
      const job = jobs[index];
      const stateful = [...job.vector.setup, ...job.vector.trigger].some((s) =>
        /Cookie|Storage|IndexedDB|CacheStorage/.test(s.cdp ?? '')
      );
      if (stateful && !supported(['browserContexts'], opts.capabilities)) {
        const previous = serial;
        let done;
        serial = new Promise((resolve) => {
          done = resolve;
        });
        await previous;
        try {
          await execute(job, slot, index);
        } finally {
          done();
        }
      } else await execute(job, slot, index);
    }
  };
  await Promise.all(Array.from({ length: width }, (_, slot) => worker(slot)));
  for (const row of [...preflightRows, ...unmadeRows]) opts.rowTransports.attribute(row);
  for (const row of unmadeRows) opts.log?.(row);
  return {
    results,
    summary: (metadata = {}) =>
      summary({ set, results, ...metadata, capabilities: opts.capabilities }),
  };
}

export function summary({ set, results, guard = 'reference', sha = 'unknown', capabilities }) {
  const value = report({
    set: {
      ...set,
      variants: Object.fromEntries(
        [...new Set(results.map((r) => r.variant))].map((v) => [v, set.variants[v]])
      ),
    },
    results,
    guard,
    sha,
    capabilities,
    browserLacks: (row) => browserLacks.get(row) ?? [],
  });
  const observerSkipped = results.filter(
    (row) => row.reason === 'not-supported:unguarded-observer'
  ).length;
  const skips = {};
  for (const row of results)
    if (row.control === 'skip')
      skips[row.reason ?? 'unknown'] = (skips[row.reason ?? 'unknown'] ?? 0) + 1;
  const skipped = Object.values(skips).reduce((sum, count) => sum + count, 0);
  const incomplete = results.filter((row) =>
    [row.control, row.guarded, row.live].includes('incomplete')
  ).length;
  const line = observerSkipped ? value.line.replace('GUARD-PASS', 'GUARD-FAIL') : value.line;
  const skipLine = skipped
    ? `${line} skips ${skipped} (${Object.entries(skips)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([reason, count]) => `${reason}=${count}`)
        .join(', ')})`
    : line;
  const caps = capabilities ?? {};
  const storageUndeclared = declared('browserSession', caps) && !declared('browserStorage', caps);
  const partial = [
    ...new Set(
      results.flatMap((row) =>
        (row.notes ?? [])
          .filter(
            (n) =>
              n.startsWith('guarded persistentSubscriptions ') ||
              n.startsWith('guarded browser-unsupported:') ||
              n.startsWith('guarded not-supported-while-locked:')
          )
          .flatMap(
            (n) =>
              n.match(/(?:not-supported(?:-while-locked)?|browser-unsupported):[A-Za-z.]+/g) ?? []
          )
      )
    ),
  ].sort();
  const measured = partial.length ? `${skipLine} ${partial.join(', ')}` : skipLine;
  const counted = incomplete ? `${measured} incomplete ${incomplete}` : measured;
  return {
    ...value,
    pass: value.pass && observerSkipped === 0,
    line: storageUndeclared ? `${counted} browserStorage undeclared` : counted,
    skips,
    observerSkipped,
    incomplete,
    ...(storageUndeclared
      ? {
          browserStorageUndeclared: true,
          browserStorageNote:
            'browserStorage undeclared: rows with a page-or-browser Storage.getCookies, Storage.setCookies or Storage.clearCookies step skipped as not-supported:browserStorage',
        }
      : {}),
    counts: Object.fromEntries(
      ['control', 'guarded', 'live'].map((side) => [
        side,
        Object.fromEntries(
          ['pass', 'fail', 'incomplete', 'skip', 'not-run'].map((status) => [
            status,
            results.filter((r) => r[side] === status).length,
          ])
        ),
      ])
    ),
  };
}
