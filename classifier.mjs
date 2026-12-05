import { classifierConfig } from './classifier-rules.mjs';
import bundle from './startup-bundle.json' with { type: 'json' };

export function classifierSource(rules, extraOrigins = []) {
  const config = JSON.stringify(classifierConfig(rules, extraOrigins))
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `(${bundle.classifier})(${config}).classify`;
}
