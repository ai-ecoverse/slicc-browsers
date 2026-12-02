import rules from './sealed-event-rules.mjs';

const names = new Set(rules);
export const sealedEventDomains = Object.freeze([
  ...new Set(rules.map((rule) => rule.split('.')[0])),
]);
export const sealedContentEvent = (method) =>
  names.has(method) || names.has(method.split('.')[0] + '.*');
