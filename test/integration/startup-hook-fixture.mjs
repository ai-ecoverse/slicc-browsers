import { createHash } from 'node:crypto';
import catalog from '../../catalog.json' with { type: 'json' };
import { protectedStartupSite } from '../../classifier-rules.mjs';
import { outcome, waitFor } from '../../guard-driver.mjs';
import { wrapStartupScript } from '../../startup.mjs';

export async function installPrivateHook({
  transport,
  send,
  session,
  source,
  options,
  held,
  allowed,
}) {
  const bootstrap = wrapStartupScript(source, options);
  const hashes = new Set(
    ['utf8', 'utf16le'].map((enc) => createHash('sha256').update(bootstrap, enc).digest('hex'))
  );
  const name = JSON.stringify('__sliccStartup' + options.hook);
  const work = new Set();
  let failure;
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Debugger.enable');
  async function bind(script) {
    const ownerScript = await send('Debugger.getScriptSource', { scriptId: script.scriptId });
    if (ownerScript.scriptSource !== bootstrap) return;
    const ctx = transport.events.findLast(
      (e) =>
        e.sessionId === session &&
        e.method === 'Runtime.executionContextCreated' &&
        e.params.context.id === script.executionContextId
    )?.params.context;
    if (!ctx?.auxData?.isDefault || !ctx.uniqueId || !allowed(ctx.origin)) return;
    const tree = async () => (await send('Page.getFrameTree')).frameTree.frame;
    const committed = await tree();
    if (
      !committed.loaderId ||
      committed.id !== ctx.auxData.frameId ||
      committed.securityOrigin !== ctx.origin ||
      committed.unreachableUrl
    )
      return;
    const scriptId = script.scriptId;
    const response = transport.events.findLast(
      (e) =>
        e.sessionId === session &&
        e.method === 'Network.responseReceived' &&
        e.params.type === 'Document' &&
        e.params.frameId === committed.id &&
        e.params.loaderId === committed.loaderId
    )?.params.response;
    const needsCluster = protectedStartupSite(
      catalog.protectedOrigins,
      new URL(ctx.origin).hostname
    );
    if (needsCluster && !response?.headers) return;
    if (
      needsCluster &&
      Object.entries(response?.headers ?? {}).some(
        ([key, val]) => key.toLowerCase() === 'origin-agent-cluster' && val.trim() !== '?1'
      )
    )
      return;
    let objectId;
    await waitFor(async () => {
      const out = await send('Runtime.evaluate', {
        uniqueContextId: ctx.uniqueId,
        expression: `Object.getOwnPropertyDescriptor(globalThis,${name})?.value`,
      });
      objectId = out.result?.objectId;
      return Boolean(objectId);
    }, 800);
    if (!objectId) return;
    const props = await send('Runtime.getProperties', { objectId, ownProperties: true });
    const location = props.internalProperties?.find((p) => p.name === '[[FunctionLocation]]')?.value
      ?.value;
    if (location?.scriptId !== scriptId) return;
    const release = async () => {
      const frame = await tree();
      if (
        frame.loaderId !== committed.loaderId ||
        frame.id !== committed.id ||
        frame.securityOrigin !== ctx.origin ||
        frame.unreachableUrl
      )
        return;
      if (needsCluster) {
        const keyed = await send('Runtime.evaluate', {
          uniqueContextId: ctx.uniqueId,
          expression: 'window.originAgentCluster',
          returnByValue: true,
        });
        if (keyed.result?.value !== true) return;
      }
      const r = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(key){this(key)}',
        arguments: [{ value: options.secret }],
      });
      if (r.exceptionDetails) throw Error('private release failed');
    };
    const state = held.get(committed.url);
    if (state) state.release = release;
    else await release();
  }
  const undo = transport.listen((e) => {
    if (
      e.sessionId !== session ||
      e.method !== 'Debugger.scriptParsed' ||
      !hashes.has(e.params.hash)
    )
      return;
    const task = outcome(bind(e.params)).then((r) => {
      if (!r.ok && !/context|object|detached|closed/i.test(r.error.message)) failure = r.error;
    });
    work.add(task);
    void task.finally(() => work.delete(task));
  });
  try {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: bootstrap });
  } catch (err) {
    undo();
    throw err;
  }
  return async () => {
    undo();
    await Promise.all(work);
    if (failure) throw Error(failure.message);
  };
}
