import catalog from '../catalog.json' with { type: 'json' };
import { engine } from '../engine.mjs';

const cache = new WeakMap();
const string = (value) => (typeof value === 'string' ? value : undefined);
const invalidURL = 'not a URL';

function facts(input) {
  const { url, previous, opener, type, documentURL, unreachableURL, navigating, contextOrigin } =
    input ?? {};
  return {
    url: string(url) ?? invalidURL,
    previous: Boolean(previous),
    opener: string(opener),
    type: string(type),
    documentURL: string(documentURL),
    unreachableURL:
      typeof url === 'string'
        ? string(unreachableURL)
        : unreachableURL === url
          ? invalidURL
          : undefined,
    navigating: Boolean(navigating),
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
    zoneHost: entry.matcher.zoneHost,
    inheriting: entry.matcher.inheriting,
    kept: (value) => kept(string(value) ?? invalidURL),
    keptTarget: (input) => keptTarget(facts(input)),
    cookieDomain: (domain) => cookieDomain(string(domain) ?? ''),
    storageKey: (key) => storageKey(string(key) ?? '').protected,
    unparseable: (value) => unparseable(string(value) ?? invalidURL),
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
