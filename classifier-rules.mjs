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
