const responses = new Set([
  'Fetch.fulfillRequest',
  'Fetch.continueRequest',
  'Fetch.continueResponse',
  'Fetch.failRequest',
  'Fetch.continueWithAuth',
  'Fetch.getResponseBody',
  'Fetch.takeResponseBodyAsStream',
]);
const setup = (method) => method === 'Fetch.enable' || method === 'Fetch.disable';

export function recoveryFetch(
  catalog,
  client,
  reader,
  frames,
  sessions,
  learn,
  holds = () => false,
  admitUnregistered = false,
  shields = new Map(),
  audit
) {
  const registrations = new Map(),
    privateIds = new Map();
  const bySession = (map, sid) => {
    if (!map.has(sid)) map.set(sid, new Map());
    return map.get(sid);
  };
  const reject = () => {
    throw new Error(catalog.refusal('surface.protected'));
  };
  const sameRoot = (a, b) =>
    a &&
    b &&
    !a.parentId &&
    !b.parentId &&
    a.id === b.id &&
    a.loaderId === b.loaderId &&
    a.url === b.url &&
    a.unreachableUrl === b.unreachableUrl;
  const receipt = async (sid, reg) => {
    learn();
    const targetId = sessions.get(sid),
      frame = frames.get(targetId);
    if (!targetId || !frame?.loaderId || !frame.id || frame.parentId) return undefined;
    const raw = [...shields].find(([, owner]) => owner.targetId === targetId)?.[0];
    if (
      !raw ||
      (reg && (reg.targetId !== targetId || reg.observer !== raw || !sameRoot(reg.frame, frame)))
    )
      return undefined;
    if (!reg && !sameRoot((await reader.send('Page.getFrameTree', {}, raw)).frameTree.frame, frame))
      return undefined;
    const { targetInfo } = await reader.send('Target.getTargetInfo', { targetId });
    learn();
    if (
      shields.get(raw)?.targetId !== targetId ||
      sessions.get(sid) !== targetId ||
      !sameRoot(frames.get(targetId), frame)
    )
      return undefined;
    const revision = frame.loaderId;
    const identity = { sessionId: sid, revision, frameId: frame.id, loaderId: revision };
    return {
      observer: raw,
      page: { revision, frames: [frame] },
      proof: {
        revision,
        sessionId: sid,
        level: 'page',
        visibility: 'public',
        boundFrames: [frame.id],
        frame: identity,
        targetId,
        targetInfo,
        signInHold: holds(targetId),
      },
    };
  };
  const destinationPrivate = (url) => typeof url !== 'string' || !url || catalog.url(url);
  return {
    async command(method, params, sid) {
      if (!catalog || !method.startsWith('Fetch.')) return undefined;
      const reg = registrations.get(sid),
        id = params?.requestId;
      if (id && privateIds.get(sid)?.has(id)) reject();
      if (setup(method) && !sid) reject();
      learn();
      const frame = frames.get(sessions.get(sid));
      if (!setup(method) && !(reg && (responses.has(method) || catalog.sealed(frame ?? {}))))
        return undefined;
      if (!reg && !catalog.sealed(frame ?? {})) return undefined;
      if (reg && !catalog.sealed(frame ?? {}) && setup(method))
        return (result) => {
          if (method === 'Fetch.disable') registrations.delete(sid);
          return result;
        };
      const facts = await receipt(sid, reg);
      if (!facts || (id && !catalog.sealed(facts.page.frames[0]))) reject();
      if (id && !responses.has(method)) reject();
      const saved = reg?.requests.get(id);
      if (
        id &&
        (!saved ||
          saved.loaderId !== frame.loaderId ||
          !['Fetch.fulfillRequest', 'Fetch.continueRequest'].includes(method))
      )
        reject();
      const addressed = saved
        ? { ...facts.proof, request: saved, requestGeneration: saved.generation }
        : facts.proof;
      const input = { method, params, page: facts.page, addressed };
      if (catalog.command(input).action !== 'allow') reject();
      if (id) reg.requests.delete(id);
      const accept = (result) => {
        learn();
        if (
          sessions.get(sid) !== facts.proof.targetId ||
          (setup(method) &&
            (holds(facts.proof.targetId) ||
              shields.get(facts.observer)?.targetId !== facts.proof.targetId ||
              !sameRoot(frames.get(facts.proof.targetId), frame)))
        )
          reject();
        const out = catalog.reply({ ...input, result });
        if (out.action === 'refuse') reject();
        if (method === 'Fetch.enable')
          registrations.set(sid, {
            targetId: facts.proof.targetId,
            observer: facts.observer,
            frame: { ...frame },
            requests: new Map(),
          });
        if (method === 'Fetch.disable') registrations.delete(sid);
        return out.result;
      };
      if (method === 'Fetch.enable')
        accept.forward = {
          ...params,
          patterns: (params.patterns ?? [{}]).map((p) => ({
            ...p,
            resourceType: 'Document',
            requestStage: 'Request',
          })),
        };
      return accept;
    },
    async event(e) {
      if (e.method === 'Target.detachedFromTarget') {
        registrations.delete(e.params.sessionId);
        privateIds.delete(e.params.sessionId);
        return undefined;
      }
      if (!catalog || !['Fetch.requestPaused', 'Fetch.authRequired'].includes(e.method))
        return undefined;
      const sid = e.sessionId,
        reg = registrations.get(sid);
      const p = e.params,
        id = p.requestId;
      if (!id) return null;
      const url = p.request?.url;
      const blocked =
        destinationPrivate(url) || (p.authChallenge && destinationPrivate(p.authChallenge.origin));
      learn();
      const root = frames.get(sessions.get(sid));
      audit?.({
        registered: Boolean(reg),
        rootKnown: Boolean(root),
        rootMatches: !!reg && sameRoot(reg.frame, root),
        sessionMatches: !!reg && reg.targetId === sessions.get(sid),
        observerMatches: !!reg && shields.get(reg.observer)?.targetId === reg.targetId,
        privateDestination: Boolean(blocked),
        document: p.resourceType === 'Document',
        requestStage: !('responseStatusCode' in p || 'responseErrorReason' in p),
      });
      if (!reg && ((!blocked && !catalog.sealed(root ?? {})) || admitUnregistered))
        return undefined;
      const facts =
        !blocked &&
        e.method === 'Fetch.requestPaused' &&
        p.resourceType === 'Document' &&
        reg &&
        (await receipt(sid, reg).catch(() => undefined));
      const record = facts && {
        ...facts.proof.frame,
        requestId: id,
        generation: id,
        kind: 'fetch',
        resourceType: p.resourceType,
        url,
        stage: 'request',
        published: true,
      };
      if (
        !blocked &&
        facts &&
        catalog.sealed(facts.page.frames[0]) &&
        p.resourceType === 'Document' &&
        e.method === 'Fetch.requestPaused' &&
        !('responseStatusCode' in p) &&
        !('responseErrorReason' in p)
      ) {
        const out = catalog.event({
          method: e.method,
          params: p,
          page: facts.page,
          context: { ...facts.proof, request: record, requestGeneration: id },
        });
        const info = facts.proof.targetInfo;
        audit?.({
          action: out.action,
          sameFrame: p.frameId === record.frameId,
          sameTarget: info.targetId === facts.proof.targetId,
          attachedPage: info.type === 'page' && info.attached === true,
          failedURLMatches: info.url?.split('#')[0] === root?.unreachableUrl?.split('#')[0],
          pendingURLMatches: info.url === record.url,
          held: facts.proof.signInHold,
        });
        if (out.action === 'rewrite' || out.action === 'pass') {
          reg.requests.set(id, record);
          return out.action === 'rewrite' ? { ...e, params: out.params } : e;
        }
      }
      bySession(privateIds, sid).set(id, true);
      const [method, params] =
        e.method === 'Fetch.authRequired'
          ? [
              'Fetch.continueWithAuth',
              { requestId: id, authChallengeResponse: { response: 'Default' } },
            ]
          : blocked && p.resourceType === 'Document' && !('responseStatusCode' in p)
            ? ['Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' }]
            : ['Fetch.continueRequest', { requestId: id }];
      await client.send(method, params, sid).catch(() => {});
      return null;
    },
  };
}
