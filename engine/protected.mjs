import catalog from '../catalog.json' with { type: 'json' };
import { engine, loadEngine } from '../engine.mjs';

import {
  deref,
  forEachEntry,
  isArray,
  list,
  mapDelete,
  mapGet,
  mapSet,
  weakGet,
  weakSet,
} from './builtins.mjs';

export { engine, loadEngine };

const cache = new WeakMap();
const string = (value) => (typeof value === 'string' ? value : undefined);
const invalidURL = 'not a URL';

function facts(input) {
  const { url, type, documentURL, unreachableURL, unreachableUrl, securityOrigin, contextOrigin } =
    input ?? {};
  return {
    url: string(url) ?? (url == null ? '' : invalidURL),
    type: string(type),
    documentURL: string(documentURL),
    unreachableURL: string(unreachableURL ?? unreachableUrl),
    securityOrigin: string(securityOrigin),
    originRead: string(input?.originRead),
    contextOrigin: string(contextOrigin),
  };
}

export function protectedOrigins(rules, extraOrigins = []) {
  if (!isArray(extraOrigins)) throw new TypeError('extraOrigins must be an array');
  const origins = list(extraOrigins, (origin) => {
    if (typeof origin !== 'string') throw new TypeError('extraOrigins entries must be strings');
    return origin;
  });
  const key = JSON.stringify(origins);
  let entries = weakGet(cache, rules);
  if (!entries) weakSet(cache, rules, (entries = { byOrigins: new Map(), current: null }));
  const ref = mapGet(entries.byOrigins, key);
  let matcher = ref && deref(ref);
  if (!matcher) {
    forEachEntry(entries.byOrigins, (ref, k) => {
      if (!deref(ref)) mapDelete(entries.byOrigins, k);
    });
    matcher = engine({
      catalog: {
        schema: catalog.schema,
        seven: catalog.seven,
        protectedOrigins: rules,
        refusals: catalog.refusals,
        commandScope: catalog.commandScope,
      },
      extraOrigins: origins,
    });
    mapSet(entries.byOrigins, key, new WeakRef(matcher));
  }
  entries.current = matcher;
  const { url, target, kept, keptTarget, cookieDomain, storageKey, unparseable, extensionFrame } =
    matcher;
  return {
    url: (value, options) =>
      url(string(value) ?? invalidURL, { readOnly: Boolean(options?.readOnly) }),
    target: (input) => target(facts(input)),
    command: matcher.command,
    event: matcher.event,
    sourceEvidence: matcher.sourceEvidence,
    projectSealedPayload: matcher.projectSealedPayload,
    har: matcher.har,
    page: matcher.page,
    capture: matcher.capture,
    reply: matcher.reply,
    verifyErrorRoot: matcher.verifyErrorRoot,
    frame: (input) => matcher.frame(facts(input)),
    targetClass: (input) => matcher.targetClass(facts(input)),
    frameClass: (input) => matcher.frameClass(facts(input)),
    sealed: (input) => matcher.sealed(facts(input)),
    refusal: matcher.refusal,
    zoneHost: matcher.zoneHost,
    credentialHost: (value) => matcher.credentialHost(string(value) ?? invalidURL),
    inheriting: matcher.inheriting,
    kept: (value) => kept(string(value) ?? invalidURL),
    keptTarget: (input) => keptTarget(facts(input)),
    cookieDomain: (domain) => cookieDomain(string(domain) ?? ''),
    storageKey: (key) => storageKey(string(key) ?? '').protected,
    storageKeyClass: (key) => matcher.storageKeyClass(string(key) ?? ''),
    unparseable: (value) => unparseable(string(value) ?? invalidURL),
    foreignWorld: (value) => matcher.foreignWorld(string(value) ?? invalidURL),
    extensionFrame: (value) => extensionFrame(string(value) ?? invalidURL),
  };
}

export function credentialOrigins(rules) {
  const never = () => false;
  return {
    url: never,
    cookieDomain: never,
    topLevelSite: never,
    storageKey: never,
    hosts: () => [],
    refusal: () => rules?.refusal ?? catalog.credentialOrigins.refusal,
  };
}
