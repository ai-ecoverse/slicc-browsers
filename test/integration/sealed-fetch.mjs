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
  const subscriptions = new Map(),
    registrations = new Map(),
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
  const retire = (sid) => {
    const reg = registrations.get(sid);
    if (!reg) return;
    for (const id of [...reg.requests.keys(), ...reg.pending.keys()])
      bySession(privateIds, sid).set(id, true);
    registrations.delete(sid);
  };
  const currentRoot = (sid, sub, root) =>
    Boolean(
      root?.id &&
        root.loaderId &&
        !root.parentId &&
        sessions.get(sid) === sub.targetId &&
        shields.get(sub.observer)?.targetId === sub.targetId
    );
  const ordinaryOwner = (sid, sub, root) => {
    if (!currentRoot(sid, sub, root) || root.unreachableUrl || holds(sub.targetId)) return false;
    const verdict = catalog.frameClass(root);
    return verdict.role === 'ordinary' && !verdict.sealed && !verdict.protected;
  };
  const updateSubscription = async (sid, method) => {
    const sub = subscriptions.get(sid);
    if (!sub || sub.ordinary) return;
    learn();
    const root = frames.get(sub.targetId);
    if (!currentRoot(sid, sub, root) || sameRoot(root, sub.frame)) return;
    retire(sid);
    if (!ordinaryOwner(sid, sub, root)) return;
    if (!setup(method)) {
      sub.restoring ??= client.send('Fetch.enable', sub.params, sid);
      await sub.restoring;
    }
    if (subscriptions.get(sid) !== sub) return false;
    sub.ordinary = true;
  };
  const destinationPrivate = (url) => typeof url !== 'string' || !url || catalog.url(url);
  const privateResponse = (url) => {
    const u = typeof url === 'string' && URL.parse(url);
    return (
      !u ||
      !['http:', 'https:'].includes(u.protocol) ||
      !!u.username ||
      !!u.password ||
      destinationPrivate(url)
    );
  };
  return {
    async command(method, params, sid) {
      if (!catalog) return undefined;
      const hop = overrideHops.get(sessions.get(sid))?.get(params?.requestId);
      if (
        (method.startsWith('Network.') || method === 'Audits.getEncodedResponse') &&
        hop &&
        (hop.sealed || hop.private || !hop.classified)
      )
        reject();
      if (!method.startsWith('Fetch.')) return undefined;
      if (method !== 'Fetch.disable' && (await updateSubscription(sid, method)) === false) reject();
      const reg = registrations.get(sid),
        id = params?.requestId;
      if (id && privateIds.get(sid)?.has(id)) reject();
      if (setup(method) && !sid) reject();
      learn();
      const frame = frames.get(sessions.get(sid));
      if (method === 'Fetch.disable') {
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
        subscriptions.delete(sid);
        publicRequests.delete(sid);
        if (!reg && !catalog.sealed(frame ?? {})) return undefined;
        retire(sid);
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
          if (
            method === 'Fetch.continueRequest' &&
            Object.keys(params).some((k) => k !== 'requestId')
          ) {
            if (
              !frame?.loaderId ||
              frame.id !== receipt.frameId ||
              receipt.stage !== 'request' ||
              (params.url && !receipt.networkId)
            )
              reject();
            const revision = frame.loaderId,
              identity = { frameId: frame.id, loaderId: revision, sessionId: sid, revision };
            const decision = catalog.command({
              method,
              params,
              page: { frames: [frame], revision },
              addressed: {
                ...identity,
                visibility: 'public',
                level: 'page',
                boundFrames: [frame.id],
                frame: identity,
                requestGeneration: id,
                request: {
                  ...identity,
                  requestId: id,
                  generation: id,
                  kind: 'fetch',
                  stage: receipt.stage,
                  url: receipt.url,
                  published: true,
                },
              },
            });
            if (decision.action !== 'allow') reject();
            if (params.url)
              bySession(overrideHops, receipt.targetId).set(receipt.networkId, {
                sealed: false,
                private: false,
                classified: false,
              });
          }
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
          bySession(overrideHops, facts.proof.targetId).set(saved.networkId, {
            sealed: true,
            private: false,
            classified: false,
          });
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
        if (method === 'Fetch.enable') {
          retire(sid);
          subscriptions.set(sid, {
            targetId: facts.proof.targetId,
            observer: facts.observer,
            frame: { ...frame },
            params: structuredClone(params),
          });
          registrations.set(sid, {
            targetId: facts.proof.targetId,
            observer: facts.observer,
            frame: { ...frame },
            requests: new Map(),
            pending: new Map(),
            network: new Map(),
            pauses: new Map(),
          });
        }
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
          frameId: p.frameId,
          networkId: p.networkId,
          auth: e.method === 'Fetch.authRequired',
          stage:
            e.method === 'Fetch.authRequired'
              ? 'auth'
              : 'responseStatusCode' in p || 'responseErrorReason' in p
                ? 'response'
                : 'request',
          origin: p.authChallenge?.origin,
        });
    },
    async event(e) {
      if (e.method === 'Target.detachedFromTarget') {
        registrations.delete(e.params.sessionId);
        subscriptions.delete(e.params.sessionId);
        privateIds.delete(e.params.sessionId);
        publicRequests.delete(e.params.sessionId);
        return undefined;
      }
      if (e.method === 'Target.targetDestroyed') overrideHops.delete(e.params.targetId);
      if (!catalog) return undefined;
      const hop = overrideHops.get(sessions.get(e.sessionId))?.get(e.params.requestId);
      if (hop && e.method.startsWith('Network.')) {
        if (e.method === 'Network.requestWillBeSent') hop.classified = false;
        if (e.method === 'Network.responseReceived') hop.classified = true;
        if (
          (e.method === 'Network.responseReceived' && privateResponse(e.params.response?.url)) ||
          (e.method === 'Network.requestWillBeSent' &&
            (privateResponse(e.params.request?.url) ||
              (e.params.redirectResponse && privateResponse(e.params.redirectResponse.url))))
        )
          hop.private = true;
        if (
          hop.private ||
          e.method.endsWith('ExtraInfo') ||
          e.method === 'Network.responseReceivedEarlyHints'
        )
          return null;
      }
      const cancelled =
        [
          'Page.frameNavigated',
          'Network.requestWillBeSent',
          'Fetch.requestPaused',
          'Fetch.authRequired',
        ].includes(e.method) && (await updateSubscription(e.sessionId, e.method)) === false;
      if (cancelled && e.method === 'Network.requestWillBeSent') return null;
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
        overrideHops.get(sessions.get(sid))?.get(p.networkId)?.private ||
        destinationPrivate(url) ||
        (p.authChallenge && destinationPrivate(p.authChallenge.origin));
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
      const sub = subscriptions.get(sid);
      if (
        !reg &&
        !blocked &&
        !cancelled &&
        ((sub ? sub.ordinary && ordinaryOwner(sid, sub, root) : !catalog.sealed(root ?? {})) ||
          admitUnregistered)
      )
        return undefined;
      const facts =
        !cancelled &&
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
