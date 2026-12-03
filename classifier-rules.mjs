const keys = [
  'anySchemes',
  'protectedSchemes',
  'schemeExceptions',
  'schemes',
  'hosts',
  'domains',
  'zones',
  'inheriting',
  'innerSchemes',
  'aboutScheme',
];

export function protectedStartupSite(r, hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const under = (domain) => host === domain || host.endsWith('.' + domain);
  const parent = (h) => {
    const p = h.slice(h.indexOf('.') + 1);
    return p.includes('.') && !/^[0-9.]+$/.test(h) ? p : h;
  };
  return (
    r.zones.some((z) => under(z.domain)) ||
    r.domains.some(under) ||
    r.hosts.some((h) => under(parent(h)))
  );
}

function compactOrigins(r) {
  const rules = Object.fromEntries(keys.map((key) => [key, r[key]]));
  rules.extensionFrames = { schemes: r.extensionFrames.schemes };
  return rules;
}

export function classifierDefaults({ protectedOrigins, seven }) {
  const { originScheme, originHostPattern, excludedLabels, excludedLabelPrefixes } = seven;
  return {
    protectedOrigins: compactOrigins(protectedOrigins),
    seven: { originScheme, originHostPattern, excludedLabels, excludedLabelPrefixes },
  };
}

export function classifierConfig(rules, extraOrigins) {
  if (!Array.isArray(extraOrigins) || extraOrigins.some((v) => typeof v !== 'string'))
    throw new TypeError('invalid extra origins');
  if (rules === undefined) return { extraOrigins };
  if (typeof rules === 'string') rules = JSON.parse(rules);
  if (!rules?.protectedOrigins)
    return { catalog: JSON.stringify({ protectedOrigins: compactOrigins(rules) }), extraOrigins };
  return { catalog: JSON.stringify(classifierDefaults(rules)), extraOrigins };
}
