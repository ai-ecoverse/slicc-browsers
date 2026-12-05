export const ordinaryFixtureMode = (mode) =>
  ['properties', 'stock-playwright', 'stock-puppeteer'].includes(mode);
export function validateOrdinaryFixture(v, fail) {
  const prefix = 'C8.failed-child.',
    direct = v.id.startsWith(prefix) && ordinaryFixtureMode(v.id.slice(prefix.length));
  const contains = (steps) =>
    (steps ?? []).some((s) => s.page === 'ordinary-fixture' || contains(s.children));
  if (
    (contains(v.setup) || contains(v.trigger)) !== direct ||
    (direct &&
      (v.setup?.length !== 1 ||
        v.setup[0].page !== 'ordinary-fixture' ||
        v.defaultContext ||
        !v.requires?.includes('browserContexts') ||
        !v.trigger?.[0]?.requires?.includes('browserContexts')))
  )
    fail(
      v.id +
        ': ordinary-fixture setup needs its own non-default browser context and failed-child root measurement'
    );
}
