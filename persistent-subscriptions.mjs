import { outcome } from './guard-driver.mjs';

const domains = new Set(['Debugger', 'Console', 'Overlay', 'LayerTree', 'Animation', 'Media']);
export const sealedBinding = Object.freeze({
  name: 'sliccSealedWitness',
  executionContextName: 'slicc-sealed-subscription',
});
export const persistentEvent = (method) =>
  domains.has(method.split('.')[0]) || method === 'Runtime.bindingCalled';
export const persistentCommands = (session, frameId) => [
  ...[...domains].map((d) => [d + '.enable', {}, session]),
  ['Page.createIsolatedWorld', { frameId, worldName: sealedBinding.executionContextName }, session],
  ['Runtime.addBinding', sealedBinding, session],
];

export async function armPersistent(client, session, frameId) {
  const commands = [
    ['Runtime.enable', {}, session],
    ['DOM.enable', {}, session],
    ...persistentCommands(session, frameId),
  ];
  for (const [method, ...args] of commands) {
    const reply = await outcome(client.send(method, ...args));
    if (!reply.ok) throw new Error(`${method} failed: ${reply.error.message}`);
  }
}

export async function persistentWitness({
  reader,
  observer,
  witness,
  session,
  frameId,
  marker,
  until,
}) {
  if (witness === reader && session === observer) {
    for (const domain of ['Debugger', 'Console'])
      await reader.send(domain + '.enable', {}, observer);
    await reader.send('Runtime.enable', {}, observer);
    await reader.send('Runtime.addBinding', sealedBinding, observer);
  }
  const start = witness.events.length;
  const { executionContextId } = await reader.send(
    'Page.createIsolatedWorld',
    { frameId, worldName: sealedBinding.executionContextName },
    observer
  );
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
  await reader.send(
    'Runtime.evaluate',
    {
      contextId: executionContextId,
      expression: `globalThis.${sealedBinding.name}?.('${marker}')`,
    },
    observer
  );
  await reader.send('Runtime.evaluate', { expression: `console.log('${marker}')` }, observer);
  const expected = [
    ['Debugger.scriptParsed', (p) => p.url === `sealed-witness:${marker}`],
    ['Runtime.bindingCalled', (p) => p.name === sealedBinding.name && p.payload === marker],
    ['Console.messageAdded', (p) => p.message?.text === marker],
  ];
  const absent = () =>
    expected
      .filter(
        ([method, match]) =>
          !witness.events
            .slice(start)
            .some((e) => e.sessionId === session && e.method === method && match(e.params))
      )
      .map(([method]) => method);
  return (await until(() => !absent().length))
    ? ''
    : `sealed event witness did not receive ${absent().join(', ')}`;
}
