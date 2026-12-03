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
  if (!raw.ok && !notFound(raw)) return { incomplete: `raw ${method}: ${raw.error.message}` };
  if (notFound(actual) && notFound(raw)) return { status: 'browser-unsupported' };
  if (!actual.ok) {
    if (side === 'guarded' && optionalLocked(locked, method, actual))
      return { status: 'not-supported-while-locked' };
    if (side === 'guarded' && !declared && refused(actual)) return { status: 'refused' };
    return { error: `${method} failed: ${actual.error.message}` };
  }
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

export async function armPersistent({
  client,
  session,
  reader,
  observer,
  side,
  declared,
  notes,
  coreReady = false,
  locked = false,
  unsupported = new Set(),
}) {
  const states = {};
  for (const domain of ['Runtime', 'DOM']) {
    if (unsupported.has(domain)) continue;
    await reader.send(domain + '.enable', {}, observer);
    if (!coreReady) await client.send(domain + '.enable', {}, session);
  }
  let first;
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
      first ??= result;
      continue;
    }
    if (result.status === 'not-supported-while-locked') {
      skipLocked(key, notes, unsupported);
      states[key] = 'refused';
      continue;
    }
    states[key] = result.status;
    if (result.status !== 'admitted')
      notes.push(
        `persistentSubscriptions ${key}: ${result.status} (${result.status === 'browser-unsupported' ? 'browser-unsupported' : 'not-supported'}:${key})`
      );
  }
  if (first?.error && side === 'guarded') throw new Error(first.error);
  return first ? { incomplete: first.error ?? first.incomplete } : { states };
}

const stimulus = (marker) => `(() => {
  const element=document.createElement('div');element.textContent='${marker}';element.style.cssText='position:fixed;top:0;left:0;width:10px;height:10px;will-change:transform';document.body.append(element);
  element.animate([{transform:'translateX(0px)'},{transform:'translateX(12px)'}],{id:'${marker}',duration:10000});
  const audio=document.createElement('audio');audio.preload='auto';audio.src='data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA==';document.body.append(audio);audio.load();
  console.log('${marker}');return true;
})()`;

export async function persistentWitness({
  reader,
  observer,
  witness,
  session,
  frameId,
  marker,
  until,
  states,
  notes,
  unsupported = new Set(),
}) {
  if (!unsupported.has('Runtime')) await reader.send('Runtime.enable', {}, observer);
  const admitted = (key) => states[key] === 'admitted';
  if (witness === reader && session === observer) {
    if (!unsupported.has('DOM')) await reader.send('DOM.enable', {}, observer);
    for (const domain of domains.filter(admitted))
      await reader.send(domain + '.enable', {}, observer);
    if (admitted(binding)) await reader.send(binding, sealedBinding, observer);
  }
  const start = witness.events.length;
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
  if (admitted('Overlay')) {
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
        await witness.send(
          'Overlay.setInspectMode',
          { mode: 'none', highlightConfig: {} },
          session
        );
      }
    }
  }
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
    const note = `persistentSubscriptions ${key}: admitted-measured`;
    if (!notes.includes(note)) notes.push(note);
  }
  return '';
}

export function persistentWithheld(states, events, session, start) {
  if (events.slice(start).some((e) => e.sessionId === session && persistentEvent(e.method)))
    return false;
  return Object.values(states).includes('admitted') ? true : 'not-supported';
}
