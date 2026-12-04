import { engine } from '../../../engine.mjs';

export function scopeReplay(mode = 'engine') {
  return ({ routes, destinations, forward }) => {
    const policy = engine();
    const levels = new Map(Object.entries(routes).map(([level, id]) => [id, level]));
    const stamp = { connectionId: 'fixture', revision: 'current', generation: 1 };
    const page = {
      frames: [{ id: 'fixture-frame', loaderId: 'fixture-loader', url: 'https://ordinary.test/' }],
      revision: stamp.revision,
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
          };
        if (destination)
          addressed.attachTarget = {
            ...caller,
            targetId: destination,
            type: destination === destinations.page ? 'page' : 'browser',
            ordinary: destination === destinations.page,
          };
        const decision = policy.command({
          method,
          params: destination ? { targetId: destination, flatten: true } : {},
          page,
          addressed,
        });
        if (
          mode === 'refuse-browser' &&
          method === 'Target.attachToBrowserTarget' &&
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
        if (out.session)
          levels.set(
            out.session,
            method === 'Target.attachToBrowserTarget' && mode !== 'unbound' ? 'browser' : 'page'
          );
        return out;
      },
      binding: (session) => ({
        level: levels.get(session),
        backendSession: mode === 'other-session' ? 'another' : session,
      }),
      close() {
        late?.();
      },
    };
  };
}
