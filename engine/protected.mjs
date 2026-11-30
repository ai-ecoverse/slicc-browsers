import catalog from '../catalog.json' with { type: 'json' };
import { engine } from '../engine.mjs';

const cache = new WeakMap();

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
    url,
    target,
    zoneHost: entry.matcher.zoneHost,
    inheriting: entry.matcher.inheriting,
    kept,
    keptTarget,
    cookieDomain,
    storageKey: (key) => storageKey(key).protected,
    unparseable,
    extensionFrame,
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
