import { randomUUID } from 'node:crypto';

export function disposableBrowsers(launch) {
  const pending = new Map();
  const key = ({ slot, vector, target, variant, leg }) =>
    JSON.stringify([slot, vector.id, target, variant, leg || 'control']);
  return {
    instance(route) {
      const instance = randomUUID();
      pending.set(key(route), instance);
      return instance;
    },
    async open(route, connect) {
      const k = key(route),
        instance = pending.get(k);
      if (!instance) throw Error('missing fixture browser reservation');
      pending.delete(k);
      const browser = await launch();
      try {
        return {
          ...(await connect(browser)),
          disposableBrowser: { instance, retire: browser.close },
        };
      } catch (error) {
        try {
          await browser.close();
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            'fixture connection failed and browser retirement unverified'
          );
        }
        throw error;
      }
    },
  };
}
