import catalog from '../../catalog.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

const policy = protectedOrigins(catalog.protectedOrigins);
const fetchPatterns = [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }];
const transient = (error) =>
  /context|navigat|target closed|session|detached|not found|No frame/i.test(
    String(error?.message ?? error)
  );

const keeping = ['withhold', 'leak'];
const protectedPage = (url) => /^https?:/.test(url ?? '') && policy.url(url);
const named = (e) =>
  [...JSON.stringify(e).matchAll(/https?:\/\/[^"\\]+/g)].some(([url]) => protectedPage(url));
const bare = (info) =>
  info && protectedPage(info.url) ? { ...info, url: new URL(info.url).origin, title: '' } : info;
const listings = ['Target.getTargets', 'Target.getTargetInfo'];

export function touchedTabGuard(transport, mutant) {
  const withhold = mutant === 'withhold';
  const sealed = new Set();
  const visible = [];
  const guardOf = new Map();
  const targetOf = new Map();
  const forwarded = [];
  const touched = new Map();
  const hidden = new Set();
  const names = new Map();
  const scripts = new Map();
  const restorable = new Map();
  let serial = Promise.resolve();
  let failure;
  const send = (method, params = {}, sessionId) => {
    forwarded.push({ method, params, sessionId });
    return transport.send(method, params, sessionId);
  };
  const quietly = (work) =>
    work.catch((error) => {
      if (!transient(error)) failure ??= error;
    });
  const ordinary = async (sessionId, ctx) => {
    if (!ctx.auxData?.isDefault || !ctx.uniqueId) return false;
    if (mutant === 'expose') return true;
    const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
    const root = frameTree.frame;
    return (
      root.id === ctx.auxData.frameId &&
      !root.unreachableUrl &&
      Boolean(ctx.origin) &&
      ctx.origin !== 'null' &&
      root.securityOrigin === ctx.origin &&
      !policy.url(ctx.origin)
    );
  };
  const install = async (sessionId, ctx, run) => {
    if (!(await ordinary(sessionId, ctx))) return;
    for (const name of names.get(sessionId) ?? [])
      await send('Runtime.addBinding', { name, executionContextId: ctx.id }, sessionId);
    if (run)
      for (const expression of scripts.get(sessionId) ?? [])
        await send('Runtime.evaluate', { expression, contextId: ctx.id }, sessionId);
  };
  const touch = async (targetId) => {
    if (touched.has(targetId)) return touched.get(targetId);
    const ready = (async () => {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      hidden.add(sessionId);
      guardOf.set(targetId, sessionId);
      await send('Fetch.enable', { patterns: fetchPatterns }, sessionId);
      if (withhold) await send('Page.enable', {}, sessionId);
      const { entries } = await send('Page.getNavigationHistory', {}, sessionId);
      restorable.set(targetId, new Set(entries.map((entry) => entry.url).filter(protectedPage)));
      if (!keeping.includes(mutant) && entries.some((entry) => policy.url(entry.url)))
        await send('Page.resetNavigationHistory', {}, sessionId);
    })();
    touched.set(targetId, ready);
    return ready;
  };
  const seal = (targetId) => {
    for (const [session, target] of targetOf) if (target === targetId) sealed.add(session);
  };
  const owner = (sessionId) =>
    targetOf.get(sessionId) ?? [...guardOf].find(([, guard]) => guard === sessionId)?.[0];
  const committed = (e) =>
    withhold &&
    ((e.method === 'Page.frameNavigated' &&
      !e.params.frame.parentId &&
      protectedPage(e.params.frame.url)) ||
      (e.method === 'Page.frameStartedNavigating' &&
        e.params.frameId === owner(e.sessionId) &&
        restorable.get(e.params.frameId)?.has(e.params.url)));
  const undo = transport.listen((e) => {
    if (committed(e) && hidden.has(e.sessionId))
      for (const [target, guard] of guardOf) if (guard === e.sessionId) seal(target);
    if (committed(e) && targetOf.has(e.sessionId)) sealed.add(e.sessionId);
    if (
      !hidden.has(e.sessionId) &&
      !String(e.method).startsWith('Fetch.') &&
      !sealed.has(e.sessionId) &&
      !(withhold && named(e))
    )
      visible.push(e);
    if (e.method === 'Fetch.requestPaused' && hidden.has(e.sessionId)) {
      const { requestId, request } = e.params;
      quietly(
        policy.url(request.url)
          ? send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, e.sessionId)
          : send('Fetch.continueRequest', { requestId }, e.sessionId)
      );
    }
    if (e.method === 'Runtime.executionContextCreated' && names.has(e.sessionId))
      serial = serial.then(() => quietly(install(e.sessionId, e.params.context, true)));
  });
  const current = (sessionId) =>
    transport.events.findLast(
      (e) =>
        e.sessionId === sessionId &&
        e.method === 'Runtime.executionContextCreated' &&
        e.params.context.auxData?.isDefault
    )?.params.context;
  const refuse = (message) => {
    throw Object.assign(new Error(message), { cdp: { code: -32000, message } });
  };
  return {
    forwarded,
    get events() {
      return visible;
    },
    async send(method, params = {}, sessionId) {
      if (failure) throw failure;
      if (withhold && targetOf.has(sessionId) && !sealed.has(sessionId)) {
        const guard = guardOf.get(targetOf.get(sessionId));
        const { frameTree } = await send('Page.getFrameTree', {}, guard);
        if (protectedPage(frameTree.frame.url)) sealed.add(sessionId);
      }
      if (sealed.has(sessionId)) refuse(catalog.protectedOrigins.refusal);
      if (method === 'Target.createTarget') {
        const out = await send(method, params, sessionId);
        await touch(out.targetId);
        return out;
      }
      if (method === 'Target.attachToTarget') {
        await touch(params.targetId);
        const out = await send(method, params, sessionId);
        targetOf.set(out.sessionId, params.targetId);
        names.set(out.sessionId, new Set());
        scripts.set(out.sessionId, []);
        return out;
      }
      const emulated =
        method === 'Runtime.addBinding' &&
        !params.executionContextId &&
        !params.executionContextName &&
        mutant !== 'forward' &&
        names.has(sessionId);
      if (emulated) {
        names.get(sessionId).add(params.name);
        const ctx = current(sessionId);
        if (ctx) await serial.then(() => quietly(install(sessionId, ctx, false)));
        return {};
      }
      if (method === 'Runtime.removeBinding') names.get(sessionId)?.delete(params.name);
      if (
        method === 'Page.addScriptToEvaluateOnNewDocument' &&
        mutant !== 'forward' &&
        scripts.has(sessionId)
      ) {
        scripts.get(sessionId).push(params.source);
        return { identifier: `touched-${scripts.get(sessionId).length}` };
      }
      if (method === 'Page.navigate' && policy.url(params.url))
        refuse(catalog.protectedOrigins.refusal);
      if (!sessionId && listings.includes(method) && mutant !== 'leak') {
        const out = await send(method, params, sessionId);
        return out.targetInfos
          ? { ...out, targetInfos: out.targetInfos.map(bare) }
          : { ...out, targetInfo: bare(out.targetInfo) };
      }
      return send(method, params, sessionId);
    },
    async close() {
      undo();
      await serial;
    },
  };
}
