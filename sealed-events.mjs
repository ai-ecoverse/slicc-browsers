import rules, { lockEnables } from './sealed-event-rules.mjs';

export const requiredLockEnable = (method) => lockEnables.includes(method);

const names = new Set(rules);
export const sealedEventDomains = Object.freeze([
  ...new Set(rules.map((rule) => rule.split('.')[0])),
]);
export const sealedContentEvent = (method) =>
  names.has(method) || names.has(method.split('.')[0] + '.*');
export const leakedMethods = (events) => [
  ...new Set(events.map((e) => e.method).filter(sealedContentEvent)),
];
