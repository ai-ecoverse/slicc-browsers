import { engine } from '../../../engine.mjs';

export function scopeReplay(mode = 'engine') {
  return ({ routes, destinations, forward, publish }) => {
    const bindings = new Map();
    const policy = engine();
    const levels = new Map(Object.entries(routes).map(([level, id]) => [id, level]));
    const stamp = { connectionId: 'fixture', revision: 'current', generation: 1 };
    const page = {
      frames: [{ id: 'fixture-frame', loaderId: 'fixture-loader', url: 'https://ordinary.test/' }],
      revision: stamp.revision,
    };
    const identity = {
      backendId: 'fixture-backend',
      targetId: destinations.browser,
      incarnation: 'fixture-birth',
    };
    let late;
    return {
      dispatch(packet) {
        const { method, route, destination } = packet;
        const level = levels.get(route);
        const caller = { ...stamp, ...(route === routes.browser ? {} : { sessionId: route }) };
        const addressed = { ...caller, level, visibility: 'public' };
        if (level === 'browser')
          addressed.browserRoute = {
            ...caller,
            kind: route === routes.browser ? 'root' : 'session',
            live: true,
            ...(identity.targetId ? { identity: { ...identity } } : {}),
          };
        if (
          destination === destinations.browser &&
          destination !== undefined &&
          mode !== 'refuse-browser'
        )
          addressed.browserTarget = { ...caller, ...identity, type: 'browser', live: true };
        else if (destination)
          addressed.attachTarget = {
            ...caller,
            targetId: destination,
            type: destination === destinations.page ? 'page' : 'browser',
            ordinary: destination === destinations.page,
          };
        const decision = policy.command({
          method,
          params: destination ? { targetId: destination, flatten: true } : (packet.params ?? {}),
          page,
          addressed,
        });
        if (
          mode === 'refusal-publishes' &&
          method === 'Target.attachToBrowserTarget' &&
          level === 'browser'
        ) {
          publish({ kind: 'event', id: packet.id, session: 'unregistered', generation: 1 });
          throw new Error('slicc: refused: fixture browser route');
        }
        if (
          mode === 'refuse-browser' &&
          (method === 'Target.attachToBrowserTarget' || addressed.browserTarget) &&
          level === 'browser'
        )
          throw new Error('slicc: refused: fixture browser route');
        if (decision.action === 'refuse') {
          if (mode === 'late-refusal') forward(packet);
          if (mode === 'delayed') late = () => forward(packet);
          if (mode === 'backend-error') throw new Error('backend rejected the command');
          if (mode !== 'passthrough') throw new Error(policy.refusal(decision.reason));
        }
        const out = forward(packet);
        if (out.session) {
          const browser =
            method === 'Target.attachToBrowserTarget' ||
            addressed.browserTarget?.type === 'browser';
          const { session, generation } = out;
          const bind = () => {
            const boundLevel = browser && mode !== 'unbound' ? 'browser' : 'page';
            levels.set(session, boundLevel);
            bindings.set(session, {
              clientSession: session,
              generation,
              level: boundLevel,
              backendSession: browser && mode === 'other-session' ? 'another' : session,
              backendGeneration: browser && mode === 'old-generation' ? generation + 1 : generation,
            });
          };
          const deliver = (kind) => publish({ kind, id: packet.id, session, generation });
          const ordered = mode.includes('event-first') ? ['event', 'reply'] : ['reply', 'event'];
          if (
            browser &&
            (mode.startsWith('late-bind-') ||
              (addressed.browserTarget && mode.startsWith('late-named-')))
          ) {
            deliver(ordered[0]);
            bind();
            deliver(ordered[1]);
          } else {
            bind();
            for (const kind of ordered) deliver(kind);
          }
        }
        return out;
      },
      binding: (session) => bindings.get(session),
      close() {
        late?.();
      },
    };
  };
}
