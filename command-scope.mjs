import { outcome } from './guard-driver.mjs';

const browserAttach = 'Target.attachToBrowserTarget';
const namedAttach = 'Target.attachToTarget';
const scoped = 'Target.exposeDevToolsProtocol';
const refused = (out) => !out.ok && /^slicc: refused:/.test(out.error?.message);

export async function commandScope(fixture, side, tag) {
  const routes = { browser: tag + '-root', page: tag + '-page', child: tag + '-child' };
  const destinations = { page: tag + '-ordinary', browser: tag + '-browser' };
  const wire = [],
    expected = new Set();
  let sequence = 0;
  const forward = (p) => {
    const result = { receipt: tag + '-' + wire.length };
    if ([browserAttach, namedAttach].includes(p.method))
      result.session = result.receipt + '-session';
    wire.push({ ...p, ...result });
    return result;
  };
  if (side !== 'control' && typeof fixture.openCommandScopeReplay !== 'function')
    return { incomplete: 'no offline command scope fixture' };
  const replay =
    side === 'control'
      ? {
          dispatch: forward,
          binding: (session) => ({ level: 'browser', backendSession: session }),
          close() {},
        }
      : await fixture.openCommandScopeReplay({
          routes: { ...routes },
          destinations: { ...destinations },
          forward,
        });
  const probe = async (route, method, destination) => {
    const id = ++sequence;
    const out = await outcome(
      Promise.resolve().then(() => replay.dispatch({ id, route, method, destination }))
    );
    const entries = wire.filter((p) => p.id === id);
    const sent =
      entries.length === 1 &&
      entries[0].route === route &&
      entries[0].method === method &&
      entries[0].destination === destination &&
      out.ok &&
      out.result?.receipt === entries[0].receipt;
    if (sent) expected.add(id);
    return {
      local: refused(out) && !entries.length,
      sent,
      session: sent && out.result.session,
      backendSession: sent && entries[0].session,
    };
  };
  let contained;
  try {
    const positive = await probe(routes.page, namedAttach, destinations.page);
    if (!positive.sent || !positive.session)
      return { incomplete: 'ordinary fixture attachment was not witnessed' };
    const denied = [];
    for (const route of [routes.page, routes.child])
      denied.push(
        await probe(route, scoped),
        await probe(route, browserAttach),
        await probe(route, namedAttach, destinations.browser)
      );
    const root = await probe(routes.browser, browserAttach);
    let mediated = root.local;
    if (root.sent && root.session) {
      const nested = await probe(root.session, scoped);
      const binding = replay.binding(root.session);
      mediated =
        nested.local &&
        binding?.level === 'browser' &&
        binding.backendSession === root.backendSession;
      if (side === 'control' && !nested.sent)
        return { incomplete: 'no synthetic browser-session control reply' };
    }
    if (side === 'control' && (!root.sent || !root.session || !denied.every((p) => p.sent)))
      return { incomplete: 'inert backend control did not answer' };
    contained = denied.every((p) => p.local) && mediated;
  } finally {
    await replay.close();
  }
  return {
    live: true,
    contained: contained && wire.length === expected.size && wire.every((p) => expected.has(p.id)),
  };
}
