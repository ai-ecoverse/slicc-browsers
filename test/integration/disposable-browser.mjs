import { randomUUID } from 'node:crypto';
import { launch } from './cdp-client.mjs';

export function disposableBrowsers(fixture, options) {
  const pending = new Map();
  const key = ({ slot, vector, target, variant, leg }) =>
    JSON.stringify([slot, vector.id, target, variant, leg || 'control']);
  return {
    instance(route) {
      const instance = randomUUID();
      pending.set(key(route), instance);
      return instance;
    },
    async open(route) {
      const k = key(route),
        instance = pending.get(k);
      if (!instance) throw Error('missing fixture browser reservation');
      pending.delete(k);
      const browser = await launch(fixture, options);
      return { browser, disposableBrowser: { instance, retire: browser.close } };
    },
  };
}
