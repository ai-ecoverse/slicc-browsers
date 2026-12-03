import catalog from '../../catalog.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

const policy = protectedOrigins(catalog.protectedOrigins);
export function bindingGuardFixture(transport, mutant) {
  const names = new Set(),
    installs = new Map();
  const scripts = [];
  let serial = Promise.resolve(),
    failure;
  const send = (m, p, s) => transport.send(m, p, s);
  const onContext = async (sessionId, ctx, source) => {
    if (
      !ctx.auxData?.isDefault ||
      !ctx.uniqueId ||
      !ctx.origin ||
      ctx.origin === 'null' ||
      policy.url(ctx.origin)
    )
      return;
    const f = await send('Page.getFrameTree', {}, sessionId);
    if (
      f.frameTree.frame.id !== ctx.auxData.frameId ||
      f.frameTree.frame.securityOrigin !== ctx.origin ||
      f.frameTree.frame.unreachableUrl
    )
      return;
    for (const name of names) {
      const key = ctx.uniqueId + ' ' + name;
      if (installs.has(key)) continue;
      const saved = await send(
        'Runtime.evaluate',
        {
          uniqueContextId: ctx.uniqueId,
          expression: `(${JSON.stringify(name)} in globalThis) ? null : (()=>delete globalThis[${JSON.stringify(name)}])`,
        },
        sessionId
      );
      if (!saved.result.objectId) throw Error('slicc: refused: occupied binding name');
      const ack = send('Runtime.addBinding', { name, executionContextId: ctx.id }, sessionId);
      if (mutant !== 'early-release') await ack;
      const live = await send(
        'Runtime.evaluate',
        { uniqueContextId: ctx.uniqueId, expression: 'self.origin', returnByValue: true },
        sessionId
      );
      const {
        frameTree: { frame },
      } = await send('Page.getFrameTree', {}, sessionId);
      if (
        live.result?.value !== ctx.origin ||
        frame.id !== ctx.auxData.frameId ||
        frame.loaderId !== f.frameTree.frame.loaderId ||
        frame.unreachableUrl ||
        !names.has(name)
      )
        return;
      installs.set(key, { name, sessionId, objectId: saved.result.objectId });
    }
    if (source)
      for (const script of scripts)
        await send(
          'Runtime.evaluate',
          { expression: script, uniqueContextId: ctx.uniqueId },
          sessionId
        );
  };
  const undo = transport.listen((e) => {
    if (e.method === 'Runtime.executionContextCreated') {
      const before = scripts.length > 0;
      serial = serial
        .then(() => onContext(e.sessionId, e.params.context, before))
        .catch((err) => {
          if (!/context|navigat|target closed|session closed|detached/i.test(err.message))
            failure = err;
        });
    }
  });
  return {
    client: {
      ...transport,
      async send(m, p = {}, s) {
        if (failure) throw failure;
        if (m === 'Runtime.addBinding' && !p.executionContextId) {
          if (catalog.protectedOrigins.clientStartupScripts.reservedBindingNames.includes(p.name)) {
            if (mutant === true) return {};
            throw Error('slicc: refused: reserved binding name');
          }
          if (mutant === true) throw Error('fixture wire rejected a target-wide forward');
          names.add(p.name);
          const ctx = transport.events.findLast(
            (e) =>
              e.sessionId === s &&
              e.method === 'Runtime.executionContextCreated' &&
              e.params.context.auxData?.isDefault
          )?.params.context;
          if (ctx) await onContext(s, ctx, false);
          return {};
        }
        if (m === 'Page.addScriptToEvaluateOnNewDocument') {
          scripts.push(p.source);
          return { identifier: `local-${scripts.length}` };
        }
        if (m === 'Runtime.removeBinding') {
          names.delete(p.name);
          await serial;
          await send(m, p, s);
          for (const [key, i] of installs)
            if (i.name === p.name) {
              await send(
                'Runtime.callFunctionOn',
                { objectId: i.objectId, functionDeclaration: 'function(){this()}' },
                i.sessionId
              ).catch((err) => {
                if (!/context|object|target closed|session closed/i.test(err.message)) throw err;
              });
              installs.delete(key);
            }
          return {};
        }
        return send(m, p, s);
      },
    },
    async close() {
      undo();
      await serial;
    },
  };
}
