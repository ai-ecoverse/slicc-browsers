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
    pendingEnables = new Map(),
    commits = new Map(),
    sealing = new Map(),
    registrations = new Map(),
    privateIds = new Map();
  const bySession = (map, sid) => {
    if (!map.has(sid)) map.set(sid, new Map());
    return map.get(sid);
  };
  const emptyAck = (result) =>
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    Object.keys(result).length === 0;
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
    const raw = reg
      ? reg.observer
      : [...shields].find(([, owner]) => owner.targetId === targetId)?.[0];
    if (
      !raw ||
      shields.get(raw)?.targetId !== targetId ||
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
  const narrow = (params) => ({
    ...params,
    patterns: (params.patterns ?? [{}]).map((p) => ({
      ...p,
      resourceType: 'Document',
      requestStage: 'Request',
    })),
  });
  const register = (sid, owner) =>
    registrations.set(sid, {
      ...owner,
      requests: new Map(),
      pending: new Map(),
      network: new Map(),
      pauses: new Map(),
    });
  let commitCursor = reader.events?.length ?? 0;
  const scanCommits = () => {
    const events = reader.events ?? [];
    while (commitCursor < events.length) {
      const event = events[commitCursor++],
        observer = event.sessionId,
        targetId = shields.get(observer)?.targetId;
      if (event.method === 'Target.targetDestroyed') {
        commits.delete(event.params.targetId);
        sealing.delete(event.params.targetId);
      }
      if (!targetId) continue;
      const p = event.params;
      if (
        event.method === 'Fetch.requestPaused' &&
        p.resourceType === 'Document' &&
        p.frameId === frames.get(targetId)?.id &&
        !('responseStatusCode' in p || 'responseErrorReason' in p)
      ) {
        if (typeof p.request?.url === 'string' && catalog.url(p.request.url))
          sealing.set(targetId, { observer, frameId: p.frameId, url: p.request.url });
        else sealing.delete(targetId);
      }
      if (event.method !== 'Page.frameNavigated') continue;
      const frame = p.frame;
      if (frame?.id && frame.loaderId && !frame.parentId) {
        sealing.delete(targetId);
        commits.set(targetId, { observer, targetId, frame: { ...frame } });
      }
    }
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
  const ordinaryDelivery = (sid, root) => {
    const sub = subscriptions.get(sid);
    if (!sub) return !catalog.sealed(root ?? {});
    if (!sub.ordinary || sessions.get(sid) !== sub.targetId || holds(sub.targetId)) return false;
    if (sub.frame) return ordinaryOwner(sid, sub, root);
    const verdict = catalog.frameClass(root ?? {});
    return !verdict.sealed && !verdict.protected;
  };
  const acquire = async (sid, sub, commit) => {
    const configuration = pendingEnables.get(sid);
    const current = () => {
      learn();
      scanCommits();
      return (
        subscriptions.get(sid) === sub &&
        pendingEnables.get(sid) === configuration &&
        commits.get(sub.targetId) === commit &&
        currentRoot(sid, commit, commit.frame) &&
        sameRoot(frames.get(sub.targetId), commit.frame) &&
        !holds(sub.targetId)
      );
    };
    if (!current()) return false;
    const facts = await receipt(sid, commit);
    if (!facts || !current()) return false;
    audit?.({
      phase: 'acquire',
      sessionId: sid,
      observer: commit.observer,
      targetId: commit.targetId,
      loaderId: commit.frame.loaderId,
      failedURLMatches:
        failedBase(facts.proof.targetInfo.url) === failedBase(commit.frame.unreachableUrl),
    });
    const input = {
      method: 'Fetch.enable',
      params: sub.params,
      page: facts.page,
      addressed: facts.proof,
    };
    if (catalog.command(input).action !== 'allow') return false;
    const result = await client.send('Fetch.enable', narrow(sub.params), sid);
    if (!current() || catalog.reply({ ...input, result }).action === 'refuse') return false;
    register(sid, commit);
    return true;
  };
  const updateSubscription = async (sid, method) => {
    const sub = subscriptions.get(sid);
    if (!sub) return;
    learn();
    scanCommits();
    const root = frames.get(sub.targetId),
      reg = registrations.get(sid),
      commit = commits.get(sub.targetId);
    if (reg && (!sameRoot(root, reg.frame) || shields.get(reg.observer)?.targetId !== sub.targetId))
      retire(sid);
    if (catalog.sealed(root ?? {})) {
      if (
        registrations.has(sid) ||
        setup(method) ||
        !commit ||
        !sameRoot(root, commit.frame) ||
        !currentRoot(sid, commit, root)
      )
        return;
      if (sub.attempt !== commit) {
        sub.ordinary = false;
        sub.frame = commit.frame;
        sub.observer = commit.observer;
        sub.attempt = commit;
        sub.restoring = undefined;
        publicRequests.delete(sid);
        sub.acquiring = acquire(sid, sub, commit).catch(() => false);
      } else if (method === 'Page.navigate') {
        const previous = sub.acquiring;
        if (
          !(await previous) &&
          subscriptions.get(sid) === sub &&
          sub.attempt === commit &&
          sub.acquiring === previous
        )
          sub.acquiring = acquire(sid, sub, commit).catch(() => false);
      }
      return await sub.acquiring;
    }
    if (sub.ordinary || setup(method) || !ordinaryOwner(sid, sub, root)) return;
    sub.restoring ??= client.send('Fetch.enable', sub.params, sid);
    await sub.restoring;
    learn();
    if (
      subscriptions.get(sid) !== sub ||
      !sameRoot(root, frames.get(sub.targetId)) ||
      !ordinaryOwner(sid, sub, root)
    )
      return false;
    sub.ordinary = true;
    sub.attempt = undefined;
    sub.acquiring = undefined;
  };
  const failedBase = (url) => typeof url === 'string' && url.split('#')[0];
  const beforeNavigation = async (sid, sub) => {
    learn();
    scanCommits();
    const { targetId } = sub,
      root = frames.get(targetId);
    if (sub.ordinary && ordinaryOwner(sid, sub, root)) {
      const pending = sealing.get(targetId);
      if (pending && pending.observer === sub.observer && pending.frameId === root.id) {
        const fromShield = (e) =>
          e.method === 'Page.frameNavigated' &&
          e.sessionId === sub.observer &&
          e.params.frame?.id === root.id &&
          !e.params.frame.parentId &&
          e.params.frame.loaderId &&
          e.params.frame.loaderId !== root.loaderId &&
          failedBase(e.params.frame.unreachableUrl) === failedBase(pending.url);
        audit?.({
          phase: 'await-commit',
          sessionId: sid,
          observer: sub.observer,
          targetId,
          loaderId: root.loaderId,
        });
        await reader.waitEvent?.(fromShield, 1500).catch(() => undefined);
      }
    }
    if (subscriptions.get(sid) === sub) await updateSubscription(sid, 'Page.navigate');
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
      if (!method.startsWith('Fetch.')) {
        const sub = subscriptions.get(sid);
        if (method === 'Page.navigate' && sub) await beforeNavigation(sid, sub);
        return undefined;
      }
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
        pendingEnables.delete(sid);
        subscriptions.delete(sid);
        publicRequests.delete(sid);
        if (!reg && !catalog.sealed(frame ?? {})) return undefined;
        retire(sid);
        return (result) => {
          if (!emptyAck(result)) reject();
          return {};
        };
      }
      const targetId = sessions.get(sid);
      const ticket = method === 'Fetch.enable' ? {} : undefined;
      if (ticket) pendingEnables.set(sid, ticket);
      if (ticket && targetId && !shields.has(sid) && !catalog.sealed(frame ?? {})) {
        if (frame && catalog.frameClass(frame).protected) reject();
        const observer = [...shields].find(([, owner]) => owner.targetId === targetId)?.[0];
        return (result) => {
          if (
            !emptyAck(result) ||
            pendingEnables.get(sid) !== ticket ||
            sessions.get(sid) !== targetId
          )
            reject();
          pendingEnables.delete(sid);
          retire(sid);
          publicRequests.delete(sid);
          subscriptions.set(sid, {
            targetId,
            observer,
            params: structuredClone(params),
            ordinary: true,
          });
          return result;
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
      const facts = await receipt(sid, reg);
      if (
        !facts ||
        (ticket && pendingEnables.get(sid) !== ticket) ||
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
            (pendingEnables.get(sid) !== ticket ||
              holds(facts.proof.targetId) ||
              shields.get(facts.observer)?.targetId !== facts.proof.targetId ||
              !sameRoot(frames.get(facts.proof.targetId), frame)))
        )
          reject();
        const out = catalog.reply({ ...input, result });
        if (out.action === 'refuse') reject();
        if (method === 'Fetch.enable') {
          pendingEnables.delete(sid);
          retire(sid);
          publicRequests.delete(sid);
          const owner = {
            targetId: facts.proof.targetId,
            observer: facts.observer,
            frame: { ...frame },
          };
          subscriptions.set(sid, { ...owner, params: structuredClone(params) });
          register(sid, owner);
        }
        return out.result;
      };
      if (method === 'Fetch.enable') accept.forward = narrow(params);
      return accept;
    },
    async committed(event) {
      const targetId = shields.get(event.sessionId)?.targetId;
      if (!targetId || event.params.frame?.parentId) return;
      for (const [sid, sub] of subscriptions)
        if (sub.targetId === targetId) await updateSubscription(sid, 'Page.frameNavigated');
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
        pendingEnables.delete(e.params.sessionId);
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
        phase: 'pause',
        sessionId: sid,
        requestId: id,
        networkId: p.networkId,
        loaderId: root?.loaderId,
        registered: Boolean(reg),
        rootKnown: Boolean(root),
        rootMatches: !!reg && sameRoot(reg.frame, root),
        sessionMatches: !!reg && reg.targetId === sessions.get(sid),
        observerMatches: !!reg && shields.get(reg.observer)?.targetId === reg.targetId,
        privateDestination: Boolean(blocked),
        document: p.resourceType === 'Document',
        requestStage: !('responseStatusCode' in p || 'responseErrorReason' in p),
      });
      if (!reg && !blocked && !cancelled && (ordinaryDelivery(sid, root) || admitUnregistered))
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
