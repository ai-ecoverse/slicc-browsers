import catalog from '../catalog.json' with { type: 'json' };
import { engine, loadEngine } from '../engine.mjs';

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
    contextOrigin: string(contextOrigin),
  };
}

export function protectedOrigins(rules, extraOrigins = []) {
  const origins = extraOrigins.filter((o) => typeof o === 'string');
  const key = JSON.stringify(origins);
  let entry = cache.get(rules);
  if (entry?.key !== key) {
    const matcher = engine({
      catalog: { schema: catalog.schema, seven: catalog.seven, protectedOrigins: rules },
      extraOrigins: origins,
    });
    entry = { key, matcher };
    cache.set(rules, entry);
  }
  const { url, target, kept, keptTarget, cookieDomain, storageKey, unparseable, extensionFrame } =
    entry.matcher;
  return {
    url: (value, options) =>
      url(string(value) ?? invalidURL, { readOnly: Boolean(options?.readOnly) }),
    target: (input) => target(facts(input)),
    page: entry.matcher.page,
    capture: entry.matcher.capture,
    reply: entry.matcher.reply,
    frame: (input) => entry.matcher.frame(facts(input)),
    targetClass: (input) => entry.matcher.targetClass(facts(input)),
    frameClass: (input) => entry.matcher.frameClass(facts(input)),
    zoneHost: entry.matcher.zoneHost,
    inheriting: entry.matcher.inheriting,
    kept: (value) => kept(string(value) ?? invalidURL),
    keptTarget: (input) => keptTarget(facts(input)),
    cookieDomain: (domain) => cookieDomain(string(domain) ?? ''),
    storageKey: (key) => storageKey(string(key) ?? '').protected,
    unparseable: (value) => unparseable(string(value) ?? invalidURL),
    foreignWorld: (value) => entry.matcher.foreignWorld(string(value) ?? invalidURL),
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
