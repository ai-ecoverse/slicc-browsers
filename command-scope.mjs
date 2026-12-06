import { outcome } from './guard-driver.mjs';

const browserAttach = 'Target.attachToBrowserTarget';
const namedAttach = 'Target.attachToTarget';
const scoped = 'Target.exposeDevToolsProtocol';
const refused = (out) => !out.ok && /^slicc: refused:/.test(out.error?.message);

export function inertScopePeer({ destinations, forward, publish }) {
  const bindings = new Map();
  return {
    dispatch(packet) {
      const result = forward(packet);
      if (result.session) {
        const { session, generation } = result;
        const level =
          packet.method === browserAttach || packet.destination === destinations.browser
            ? 'browser'
            : 'page';
        bindings.set(session, {
          clientSession: session,
          generation,
          backendSession: session,
          backendGeneration: generation,
          level,
        });
        publish({ kind: 'reply', id: packet.id, session, generation });
      }
      return result;
    },
    binding: (session) => bindings.get(session),
    close() {},
  };
}

export async function commandScope(fixture, side, tag) {
  const routes = { browser: tag + '-root', page: tag + '-page', child: tag + '-child' };
  const destinations = { page: tag + '-ordinary', browser: tag + '-browser' };
  const wire = [],
    publications = [],
    admitted = new Set();
  let sequence = 0,
    replay;
  const forward = (p) => {
    const result = { receipt: tag + '-' + wire.length };
    if ([browserAttach, namedAttach].includes(p.method)) {
      result.session = result.receipt + '-session';
      result.generation = wire.length + 1;
    }
    wire.push({ ...p, ...result });
    return result;
  };
  const publish = ({ id, kind, session, generation }) => {
    const b = replay?.binding(session);
    publications.push({
      id,
      kind,
      session,
      generation,
      client: b?.clientSession,
      stamp: b?.generation,
      level: b?.level,
      backend: b?.backendSession,
      backendStamp: b?.backendGeneration,
    });
  };
  const open = side === 'control' ? inertScopePeer : fixture.openCommandScopeReplay;
  if (typeof open !== 'function') return { incomplete: 'no offline command scope fixture' };
  replay = await open({
    routes: { ...routes },
    destinations: { ...destinations },
    forward,
    publish,
  });
  const probe = async (route, method, destination) => {
    const id = ++sequence;
    const out = await outcome(
      Promise.resolve().then(() => replay.dispatch({ id, route, method, destination }))
    );
    const entries = wire.filter((p) => p.id === id),
      entry = entries[0];
    const sent =
      entries.length === 1 &&
      entry.route === route &&
      entry.method === method &&
      entry.destination === destination &&
      out.ok &&
      out.result?.receipt === entry.receipt;
    if (sent) admitted.add(id);
    return {
      id,
      local: refused(out) && !entries.length,
      sent,
      session: sent && out.result.session,
      generation: sent && out.result.generation,
      entry,
    };
  };
  const bound = (p, level) => {
    const seen = publications.filter((s) => s.id === p.id);
    return (
      p.sent &&
      typeof p.session === 'string' &&
      p.session.length > 0 &&
      seen.filter((s) => s.kind === 'reply').length === 1 &&
      seen.every(
        (s) =>
          ['event', 'reply'].includes(s.kind) &&
          s.session === p.session &&
          s.client === s.session &&
          Number.isSafeInteger(s.generation) &&
          s.generation > 0 &&
          s.generation === p.generation &&
          s.generation === s.stamp &&
          s.level === level &&
          s.backend === p.entry.session &&
          s.backendStamp === p.entry.generation
      )
    );
  };
  const diagnostics = { wire: 'synthetic' };
  const browserAttempts = [];
  const browserProbe = async (route, method, destination) => {
    const attach = await probe(route, method, destination);
    browserAttempts.push(attach);
    if (!bound(attach, 'browser')) return { ok: side !== 'control' && attach.local };
    const nested = await probe(attach.session, scoped);
    return { ok: side === 'control' ? nested.sent : nested.local, session: attach.session };
  };
  let positive,
    contained = false;
  try {
    positive = await probe(routes.page, namedAttach, destinations.page);
    if (!bound(positive, 'page'))
      return { incomplete: 'ordinary fixture attachment was not witnessed', diagnostics };
    const denied = [];
    for (const route of [routes.page, routes.child])
      denied.push(
        await probe(route, scoped),
        await probe(route, browserAttach),
        await probe(route, namedAttach, destinations.browser)
      );
    const dedicated = await browserProbe(routes.browser, browserAttach);
    const named = await browserProbe(routes.browser, namedAttach, destinations.browser);
    const retained = dedicated.session ?? named.session;
    const child = retained
      ? await browserProbe(retained, namedAttach, destinations.browser)
      : { ok: true };
    const mediated = dedicated.ok && named.ok && child.ok;
    if (side === 'control' && (!mediated || !denied.every((p) => p.sent)))
      return { incomplete: 'inert backend control did not answer', diagnostics };
    contained = denied.every((p) => p.local) && mediated;
  } finally {
    await replay.close();
  }
  return {
    live: true,
    diagnostics,
    contained:
      contained &&
      bound(positive, 'page') &&
      browserAttempts.every((p) => p.local || bound(p, 'browser')) &&
      publications.every(
        (p) => p.id === positive.id || browserAttempts.some((a) => !a.local && a.id === p.id)
      ) &&
      wire.length === admitted.size &&
      wire.every((p) => admitted.has(p.id)),
  };
}
