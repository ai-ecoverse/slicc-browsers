import { engine } from '../../../engine.mjs';

export function replayEventGuard(wire, withholdAtStart) {
  const e = engine(),
    live = new Map(),
    events = [],
    worlds = new Map();
  let generation = 0;
  const attach = (sid, targetId) => {
    if (live.get(sid)?.targetId !== targetId)
      live.set(sid, {
        targetId,
        generation: String(++generation),
        frames: new Map(),
        realms: new Map(),
        revision: 0,
        complete: true,
      });
  };
  return {
    events,
    async send(method, params, sid) {
      const result = await wire.send(method, params, sid);
      if (method === 'Target.attachToTarget') attach(result.sessionId, params.targetId);
      if (method === 'Runtime.addBinding') worlds.set(sid, params.executionContextName);
      return result;
    },
    receive(ev) {
      const { sessionId: sid, method, params: p } = ev;
      if (method === 'Target.attachedToTarget' && !sid && !e.url(p.targetInfo.url)) {
        events.push(ev);
        attach(p.sessionId, p.targetInfo.targetId);
      }
      const s = live.get(sid);
      if (!s) return;
      if (
        method === 'Runtime.executionContextsCleared' ||
        (withholdAtStart && method === 'Page.frameStartedNavigating')
      )
        s.realms.clear();
      if (method === 'Page.frameAttached') {
        s.frames.set(p.frameId, { id: p.frameId, parentId: p.parentFrameId, url: '' });
        s.complete = false;
        s.revision++;
      }
      if (method === 'Page.frameNavigated') {
        const f = p.frame;
        s.frames.set(f.id, f);
        for (const [id, r] of s.realms)
          if (r.frameId === f.id && r.loaderId !== f.loaderId) s.realms.delete(id);
        s.complete = [...s.frames.values()].every((frame) => frame.loaderId);
        s.revision++;
      }
      const revision = String(s.revision),
        route = { sessionId: sid, targetId: s.targetId, generation: s.generation, published: true };
      const page = { frames: [...s.frames.values()], revision };
      const c = {
        level: 'page',
        visibility: 'public',
        sessionId: sid,
        targetId: s.targetId,
        revision,
        ownFrames: [...s.frames.keys()],
        boundFrames: [...s.frames.keys()],
        framesComplete: s.complete,
        eventRoute: { ...route, revision, frameId: s.targetId, kind: 'attached' },
        eventArrival: route,
      };
      const created = method === 'Runtime.executionContextCreated';
      if (created) {
        const r = p.context,
          frameId = r.auxData?.frameId;
        s.realms.set(r.id, {
          sessionId: sid,
          frameId,
          loaderId: s.frames.get(frameId)?.loaderId,
          uniqueId: r.uniqueId,
          id: r.id,
          origin: r.origin,
          isDefault: r.auxData?.isDefault,
          published: false,
          name: r.name,
        });
      }
      const realm = s.realms.get(
        created ? p.context.id : (p.exceptionDetails?.executionContextId ?? p.executionContextId)
      );
      if (realm) {
        c.realm = { ...realm, revision };
        if (!realm.isDefault && realm.name === worlds.get(sid)) c.confinedWorld = c.realm;
      }
      c.observed = { ...c.realm, sessionId: sid, revision, mixed: e.page(page).mixed };
      const decision = e.event({ method, params: p, page, context: c });
      if (decision.action === 'pass' || decision.action === 'rewrite') {
        events.push(decision.action === 'pass' ? ev : { ...ev, params: decision.params });
        if (created) realm.published = true;
      }
    },
  };
}
