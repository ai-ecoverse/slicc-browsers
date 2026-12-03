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
  const publicRequests = new Map(),
    overrideHops = new Map();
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
      if (!catalog) return undefined;
      if (
        (method.startsWith('Network.') || method === 'Audits.getEncodedResponse') &&
        overrideHops.get(sid)?.has(params?.requestId)
      )
        reject();
      if (!method.startsWith('Fetch.')) return undefined;
      const reg = registrations.get(sid),
        id = params?.requestId;
      if (id && privateIds.get(sid)?.has(id)) reject();
      if (setup(method) && !sid) reject();
      learn();
      const frame = frames.get(sessions.get(sid));
      if (method === 'Fetch.disable') {
        publicRequests.delete(sid);
        if (
          !sessions.has(sid) ||
          shields.has(sid) ||
          (frame?.url && !catalog.sealed(frame) && catalog.url(frame.url)) ||
          !params ||
          typeof params !== 'object' ||
          Array.isArray(params) ||
          Object.keys(params).length
        )
          reject();
        if (!reg && !catalog.sealed(frame ?? {})) return undefined;
        if (reg)
          for (const requestId of [...reg.requests.keys(), ...reg.pending.keys()])
            bySession(privateIds, sid).set(requestId, true);
        registrations.delete(sid);
        return (result) => {
          if (
            !result ||
            typeof result !== 'object' ||
            Array.isArray(result) ||
            Object.keys(result).length
          )
            reject();
          return {};
        };
      }
      if (!reg || !catalog.sealed(frame ?? {})) {
        if (id && !reg?.requests.has(id)) {
          const receipt = publicRequests.get(sid)?.get(id);
          if (
            !receipt ||
            !responses.has(method) ||
            receipt.targetId !== sessions.get(sid) ||
            receipt.loaderId !== frame?.loaderId ||
            destinationPrivate(receipt.url) ||
            catalog.sealed(frame ?? {})
          )
            reject();
          if (
            (method === 'Fetch.continueWithAuth') !== receipt.auth ||
            (method === 'Fetch.continueWithAuth' && destinationPrivate(receipt.origin)) ||
            (params.url && destinationPrivate(params.url))
          )
            reject();
          if (!['Fetch.getResponseBody', 'Fetch.takeResponseBodyAsStream'].includes(method))
            publicRequests.get(sid).delete(id);
          return undefined;
        }
        if (!reg && !catalog.sealed(frame ?? {})) return undefined;
      }
      if (!setup(method) && !reg && responses.has(method)) reject();
      if (reg && !catalog.sealed(frame ?? {}) && method === 'Fetch.enable')
        return (result) => result;
      const facts = await receipt(sid, reg);
      if (
        !facts ||
        (reg && registrations.get(sid) !== reg) ||
        (id && !catalog.sealed(facts.page.frames[0]))
      )
        reject();
      if (id && !responses.has(method)) reject();
      const saved = reg?.requests.get(id);
      if (
        id &&
        (!saved ||
          saved.loaderId !== frame.loaderId ||
          ![
            'Fetch.fulfillRequest',
            'Fetch.continueRequest',
            'Fetch.failRequest',
            'Fetch.continueWithAuth',
          ].includes(method))
      )
        reject();
      const addressed = saved
        ? { ...facts.proof, request: saved, requestGeneration: saved.generation }
        : facts.proof;
      const input = { method, params, page: facts.page, addressed };
      if (catalog.command(input).action !== 'allow') reject();
      if (id) {
        reg.requests.delete(id);
        if (method === 'Fetch.continueRequest' && params.url && saved.networkId)
          bySession(overrideHops, sid).set(saved.networkId, { private: false });
      }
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
            pending: new Map(),
            network: new Map(),
            pauses: new Map(),
          });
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
    published(e) {
      if (!catalog || !['Fetch.requestPaused', 'Fetch.authRequired'].includes(e.method)) return;
      const p = e.params,
        sid = e.sessionId,
        reg = registrations.get(sid);
      if (privateIds.get(sid)?.has(p.requestId)) return;
      const pending = reg?.pending.get(p.requestId);
      if (pending) {
        reg.pending.delete(p.requestId);
        if (
          p.request?.url === pending.url &&
          p.frameId === pending.frameId &&
          (e.method === 'Fetch.authRequired') === (pending.stage === 'auth')
        )
          reg.requests.set(p.requestId, { ...pending, published: true });
        return;
      }
      if (
        !reg?.requests.has(p.requestId) &&
        !destinationPrivate(p.request?.url) &&
        (!p.authChallenge || !destinationPrivate(p.authChallenge.origin))
      )
        bySession(publicRequests, sid).set(p.requestId, {
          targetId: sessions.get(sid),
          loaderId: frames.get(sessions.get(sid))?.loaderId,
          url: p.request.url,
          auth: e.method === 'Fetch.authRequired',
          origin: p.authChallenge?.origin,
        });
    },
    async event(e) {
      if (e.method === 'Target.detachedFromTarget') {
        registrations.delete(e.params.sessionId);
        privateIds.delete(e.params.sessionId);
        publicRequests.delete(e.params.sessionId);
        overrideHops.delete(e.params.sessionId);
        return undefined;
      }
      if (!catalog) return undefined;
      const hop = overrideHops.get(e.sessionId)?.get(e.params.requestId);
      if (hop && e.method.startsWith('Network.')) {
        if (
          (e.method === 'Network.responseReceived' && destinationPrivate(e.params.response?.url)) ||
          (e.method === 'Network.requestWillBeSent' &&
            (destinationPrivate(e.params.request?.url) ||
              (e.params.redirectResponse && destinationPrivate(e.params.redirectResponse.url))))
        )
          hop.private = true;
        if (
          hop.private ||
          e.method.endsWith('ExtraInfo') ||
          e.method === 'Network.responseReceivedEarlyHints'
        )
          return null;
      }
      if (e.method === 'Network.requestWillBeSent') {
        const reg = registrations.get(e.sessionId);
        const p = e.params;
        if (
          !reg ||
          p.type !== 'Document' ||
          !p.requestId ||
          p.frameId !== reg.frame.id ||
          destinationPrivate(p.request?.url)
        )
          return undefined;
        learn();
        if (!sameRoot(reg.frame, frames.get(reg.targetId))) return undefined;
        const minimal = {
          ...e,
          params: Object.fromEntries(
            ['requestId', 'frameId', 'loaderId', 'timestamp', 'wallTime', 'type']
              .filter((k) => p[k] !== undefined)
              .map((k) => [k, p[k]])
          ),
        };
        const saved = reg.pauses.get(p.requestId);
        if (saved && saved.url === p.request.url && saved.method === p.request.method) {
          reg.pauses.delete(p.requestId);
          return {
            ...minimal,
            params: {
              ...minimal.params,
              documentURL: saved.url,
              request: saved,
              initiator: { type: 'other' },
            },
          };
        }
        reg.network.set(p.requestId, { minimal, url: p.request.url, method: p.request.method });
        return null;
      }
      if (!['Fetch.requestPaused', 'Fetch.authRequired'].includes(e.method)) return undefined;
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
      if (!reg && !blocked && (!catalog.sealed(root ?? {}) || admitUnregistered)) return undefined;
      const facts =
        !blocked &&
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
        stage: e.method === 'Fetch.authRequired' ? 'auth' : 'request',
        authOrigin: p.authChallenge?.origin,
        networkId: p.networkId,
        published: false,
      };
      if (
        !blocked &&
        facts &&
        registrations.get(sid) === reg &&
        catalog.sealed(facts.page.frames[0]) &&
        p.resourceType === 'Document' &&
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
          reg.requests.delete(id);
          reg.pending.set(id, record);
          const notice = out.action === 'rewrite' ? { ...e, params: out.params } : e;
          if (e.method === 'Fetch.requestPaused' && p.networkId) {
            const n = reg.network.get(p.networkId),
              request = notice.params.request;
            if (n && n.url === request.url && n.method === request.method) {
              reg.network.delete(p.networkId);
              return [
                {
                  ...n.minimal,
                  params: {
                    ...n.minimal.params,
                    documentURL: request.url,
                    request: { ...request },
                    initiator: { type: 'other' },
                  },
                },
                notice,
              ];
            }
            reg.pauses.set(p.networkId, { ...request });
          }
          return notice;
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
