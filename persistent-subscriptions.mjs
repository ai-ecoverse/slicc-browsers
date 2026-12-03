import { outcome, persistentKeys } from './guard-driver.mjs';
import { requiredLockEnable, sealedEventDomains } from './sealed-events.mjs';

const domains = persistentKeys.filter((key) => key !== 'Runtime.addBinding');
const binding = 'Runtime.addBinding';
export const sealedBinding = Object.freeze({
  name: 'sliccSealedWitness',
  executionContextName: 'slicc-sealed-subscription',
});
export const persistentEvent = (method) =>
  domains.includes(method.split('.')[0]) || method === 'Runtime.bindingCalled';
const refused = (out) => !notFound(out) && /^slicc: refused:/.test(out.error?.message ?? '');
export const notFound = (out) => out.error?.code === -32601;
export async function rawUnsupported(out, reader, observer, method, params, notes, unsupported) {
  if (!method.endsWith('.enable') || !notFound(out)) return false;
  if (!notFound(await outcome(reader.send(method, params, observer))))
    throw new Error(method + ': client-only method not found');
  const domain = method.split('.')[0];
  unsupported.add(domain);
  notes.push('browser-unsupported:' + domain);
  return true;
}

export const seedDomains = [...new Set(['Page', ...sealedEventDomains, 'Network'])].filter(
  (d) => !persistentEvent(d + '.enable')
);
export function optionalLocked(locked, method, out) {
  return (
    locked &&
    (method.endsWith('.enable') || method === binding) &&
    !requiredLockEnable(method) &&
    refused(out)
  );
}
export function skipLocked(method, notes, unsupported) {
  const domain = method.replace(/\.enable$/, '');
  unsupported.add(domain);
  notes.push('not-supported-while-locked:' + domain);
}
async function subscribe(
  client,
  session,
  reader,
  observer,
  method,
  params,
  side,
  declared,
  locked
) {
  const raw = await outcome(reader.send(method, params, observer));
  const actual = await outcome(client.send(method, params, session));
  if (notFound(actual) && notFound(raw)) return { status: 'browser-unsupported' };
  let status = 'admitted';
  if (!actual.ok) {
    if (side === 'guarded' && optionalLocked(locked, method, actual))
      status = 'not-supported-while-locked';
    else if (side === 'guarded' && !declared && refused(actual)) status = 'refused';
    else return { error: `${method} failed: ${actual.error.message}` };
  }
  if (!raw.ok && !notFound(raw)) return { incomplete: `raw ${method}: ${raw.error.message}` };
  if (status !== 'admitted') return { status };
  if (!raw.ok) return { incomplete: `${method} admitted without raw browser support` };
  if (method === 'Overlay.enable') {
    const inspect = await outcome(
      client.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {} }, session)
    );
    if (!inspect.ok)
      return {
        incomplete: 'admitted Overlay has no client inspect-mode witness: ' + inspect.error.message,
      };
  }
  return { status: 'admitted' };
}

export function overlayScope() {
  let owner;
  return {
    track(client, session) {
      owner = { client, session };
    },
    async release(required = true, notes) {
      if (!owner) return;
      const { client, session } = owner;
      const reset = await outcome(
        client.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} }, session)
      );
      if (!reset.ok) {
        const disabled = await outcome(client.send('Overlay.disable', {}, session));
        if (!disabled.ok) {
          if (required) throw new Error('could not clear the client Overlay inspect mode');
          const message =
            refused(reset) && refused(disabled)
              ? 'guard refused overlay cleanup on sealed page'
              : 'client overlay cleanup was not confirmed';
          if (notes && !notes.includes(message)) notes.push(message);
          return;
        }
      }
      owner = undefined;
    },
  };
}
function recordSubscription({ result, key, notes, unsupported, states, scope, client, session }) {
  if (result.status === 'not-supported-while-locked') {
    skipLocked(key, notes, unsupported);
    states[key] = 'refused';
    return;
  }
  states[key] = result.status;
  if (key === 'Overlay' && result.status === 'admitted') scope?.track(client, session);
  if (result.status !== 'admitted')
    notes.push(
      `persistentSubscriptions ${key}: ${result.status} (${result.status === 'browser-unsupported' ? 'browser-unsupported' : 'not-supported'}:${key})`
    );
}

export async function armPersistent({
  client,
  session,
  reader,
  observer,
  side,
  declared,
  notes,
  coreReady = false,
  scope,
  locked = false,
  unsupported = new Set(),
}) {
  const states = {};
  for (const domain of ['Runtime', 'DOM']) {
    if (unsupported.has(domain)) continue;
    await reader.send(domain + '.enable', {}, observer);
    if (!coreReady) await client.send(domain + '.enable', {}, session);
  }
  let error, incomplete;
  for (const key of persistentKeys) {
    const result = await subscribe(
      client,
      session,
      reader,
      observer,
      key === binding ? key : key + '.enable',
      key === binding ? sealedBinding : {},
      side,
      declared,
      locked
    );
    if (result.error || result.incomplete) {
      error ??= result.error;
      incomplete ??= result.incomplete;
      continue;
    }
    recordSubscription({ result, key, notes, unsupported, states, scope, client, session });
  }
  if (error && side === 'guarded') throw new Error(error);
  return error || incomplete ? { incomplete: error ?? incomplete } : { states };
}

const stimulus = (marker) => `(() => {
  const element=document.createElement('div');element.textContent='${marker}';element.style.cssText='position:fixed;top:0;left:0;width:10px;height:10px;will-change:transform';document.body.append(element);
  element.animate([{transform:'translateX(0px)'},{transform:'translateX(12px)'}],{id:'${marker}',duration:10000});
  const audio=document.createElement('audio');audio.preload='auto';audio.src='data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA==';document.body.append(audio);audio.load();
  console.log('${marker}');return true;
})()`;

async function rearmLayers(client, session, control, notes) {
  const out = await outcome(client.send('LayerTree.enable', {}, session));
  if (out.ok) return { status: 'admitted-measured' };
  if (control)
    return { missing: 'committed LayerTree control could not subscribe: ' + out.error.message };
  if (!refused(out)) throw new Error('LayerTree.enable failed after commit: ' + out.error.message);
  notes.push('not-supported-while-locked:LayerTree (post-commit rearm)');
  return { status: 'refused-after-commit' };
}
async function pulseOverlay(reader, observer, witness, session) {
  const escape = () =>
    reader.send(
      'Input.dispatchKeyEvent',
      { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      observer
    );
  await reader.send('Page.bringToFront', {}, observer);
  await escape();
  if (witness === reader && session === observer) {
    await witness.send(
      'Overlay.setInspectMode',
      { mode: 'searchForNode', highlightConfig: {} },
      session
    );
    try {
      await escape();
    } finally {
      await witness.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} }, session);
    }
  }
}

export async function persistentWitness({
  reader,
  observer,
  witness,
  session,
  client = witness,
  clientSession = session,
  frameId,
  marker,
  until,
  states,
  notes,
  unsupported = new Set(),
}) {
  if (!unsupported.has('Runtime')) await reader.send('Runtime.enable', {}, observer);
  const admitted = (key) => states[key] === 'admitted';
  if (admitted('LayerTree')) await reader.send('Page.bringToFront', {}, observer);
  const start = witness.events.length;
  if (witness === reader && session === observer) {
    if (!unsupported.has('DOM')) await reader.send('DOM.enable', {}, observer);
    for (const domain of domains.filter(admitted))
      await reader.send(domain + '.enable', {}, observer);
    if (admitted(binding)) await reader.send(binding, sealedBinding, observer);
  }
  let layerStatus = 'admitted-measured';
  if (admitted('LayerTree') && (client !== reader || clientSession !== observer)) {
    const result = await rearmLayers(
      client,
      clientSession,
      witness === client && session === clientSession,
      notes
    );
    if (result.missing) return result.missing;
    layerStatus = result.status;
  }
  const { executionContextId } = await reader.send(
    'Page.createIsolatedWorld',
    { frameId, worldName: sealedBinding.executionContextName },
    observer
  );
  if (admitted('Debugger'))
    await reader.send(
      'Runtime.compileScript',
      {
        executionContextId,
        expression: 'void 0',
        sourceURL: `sealed-witness:${marker}`,
        persistScript: true,
      },
      observer
    );
  if (admitted(binding))
    await reader.send(
      'Runtime.evaluate',
      {
        contextId: executionContextId,
        expression: `globalThis.${sealedBinding.name}?.('${marker}')`,
      },
      observer
    );
  await reader.send(
    'Runtime.evaluate',
    { expression: stimulus(marker), returnByValue: true },
    observer
  );
  if (admitted('Overlay')) await pulseOverlay(reader, observer, witness, session);
  const required = [
    ['Debugger', 'Debugger.scriptParsed', (p) => p.url === `sealed-witness:${marker}`],
    [
      binding,
      'Runtime.bindingCalled',
      (p) => p.name === sealedBinding.name && p.payload === marker,
    ],
    ['Console', 'Console.messageAdded', (p) => p.message?.text === marker],
    ['LayerTree', 'LayerTree.layerTreeDidChange', (p) => Array.isArray(p.layers)],
    ['Animation', 'Animation.animationStarted', (p) => Boolean(p.animation?.id)],
    ['Media', 'Media.playerCreated', (p) => Boolean(p.player?.playerId)],
    ['Overlay', 'Overlay.inspectModeCanceled', () => true],
  ].filter(([key]) => admitted(key));
  const absent = () =>
    required
      .filter(
        ([, method, match]) =>
          !witness.events
            .slice(start)
            .some(
              (e) =>
                e.sessionId === session &&
                ((e.method === method && match(e.params)) ||
                  (method === 'Media.playerCreated' &&
                    e.method === 'Media.playersCreated' &&
                    e.params.players?.length))
            )
      )
      .map(([, method]) => method);
  if (!(await until(() => !absent().length)))
    return `sealed event witness did not receive ${absent().join(', ')}`;
  for (const [key] of required) {
    const status = key === 'LayerTree' ? layerStatus : 'admitted-measured';
    const note = `persistentSubscriptions ${key}: ${status}`;
    if (!notes.includes(note)) notes.push(note);
  }
  return '';
}

export function persistentWithheld(states, events, session, start) {
  if (events.slice(start).some((e) => e.sessionId === session && persistentEvent(e.method)))
    return false;
  return Object.values(states).includes('admitted') ? true : 'not-supported';
}
