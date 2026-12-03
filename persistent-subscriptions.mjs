import { outcome, waitFor } from './guard-driver.mjs';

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

export async function checkPersistentDeclaration(client, reader, budget = 5000) {
  const { targetId } = await reader.send('Target.createTarget', {
    url: 'about:blank',
    newWindow: true,
    background: true,
  });
  try {
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    const doc = 'data:text/html,%3Ctitle%3Esubscription-check%3C%2Ftitle%3E';
    const landed = await client.send('Page.navigate', { url: doc }, sessionId);
    if (
      landed.errorText ||
      !(await waitFor(
        async () =>
          (await client.send('Page.getFrameTree', {}, sessionId)).frameTree.frame.url === doc,
        budget
      ))
    )
      return 'persistentSubscriptions self-check did not reach an ordinary document';
    for (const domain of ['Runtime', 'DOM']) await client.send(domain + '.enable', {}, sessionId);
    for (const domain of domains) {
      const method = domain + '.enable';
      const attempt = await outcome(client.send(method, {}, sessionId));
      if (attempt.ok)
        return `undeclared persistentSubscriptions admits ${method} on an ordinary document`;
      if (!/^slicc: refused:/.test(attempt.error.message))
        return `${method} failed without a policy refusal during persistentSubscriptions self-check`;
    }
    const frame = (await client.send('Page.getFrameTree', {}, sessionId)).frameTree.frame;
    const world = await outcome(
      client.send(
        'Page.createIsolatedWorld',
        { frameId: frame.id, worldName: sealedBinding.executionContextName },
        sessionId
      )
    );
    if (world.ok) {
      const bound = await outcome(client.send('Runtime.addBinding', sealedBinding, sessionId));
      if (bound.ok)
        return 'undeclared persistentSubscriptions admits Runtime.addBinding on an ordinary document';
      if (!/^slicc: refused:/.test(bound.error.message))
        return 'Runtime.addBinding failed without a policy refusal during persistentSubscriptions self-check';
    } else if (!/^slicc: refused:/.test(world.error.message))
      return 'isolated world failed during persistentSubscriptions self-check';
    return '';
  } finally {
    await outcome(reader.send('Target.closeTarget', { targetId }));
  }
}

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
  await reader.send('Runtime.enable', {}, observer);
  if (witness === reader && session === observer) {
    for (const domain of ['Debugger', 'Console'])
      await reader.send(domain + '.enable', {}, observer);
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
