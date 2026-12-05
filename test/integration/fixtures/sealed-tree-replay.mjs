import catalog from '../../../catalog.json' with { type: 'json' };
import { chrome } from '../error-page-fake.mjs';
import { emulatedGuard } from '../guard-emulator.mjs';
import { replayEventGuard } from './replay-event-guard.mjs';

async function openEvents({ seed, record }, guarded, mutant) {
  const fake = chrome(),
    wire = fake.connect(),
    reader = fake.connect();
  const target = await reader.send('Target.createTarget', { url: seed.frameTree.frame.url });
  const send = wire.send.bind(wire);
  let id = 0;
  wire.send = async (method, params, sid) => {
    const call = ++id;
    record({ id: call, method, params, sessionId: sid });
    const result = await send(method, params, sid);
    record({ id: call, result, sessionId: sid });
    return result;
  };
  const guard = guarded ? replayEventGuard(wire, mutant === 'withhold-at-start') : undefined;
  const client = guard ?? wire;
  const { sessionId } = await client.send('Target.attachToTarget', { ...target, flatten: true });
  const { sessionId: privateSessionId } = await reader.send('Target.attachToTarget', {
    ...target,
    flatten: true,
  });
  wire.recordDelivery = record;
  reader.recordDelivery = record;
  const delivered = wire.events.push.bind(wire.events);
  if (guard)
    wire.events.push = (...events) => {
      const count = delivered(...events);
      for (const ev of events) {
        const from = client.events.length;
        guard.receive(ev);
        if (mutant === ev.method && client.events.length === from) client.events.push(ev);
      }
      return count;
    };
  const popupSessionId = 'popup-' + sessionId,
    unknownSessionId = 'unrecorded-' + sessionId;
  return {
    client,
    sessionId,
    privateSessionId,
    popupSessionId,
    unknownSessionId,
    emit(message) {
      const privateOnly = message.sessionId === privateSessionId;
      fake.deliver(privateOnly ? reader : wire, message);
      if (guard && privateOnly && mutant === 'forward-private')
        client.events.push(reader.events.at(-1));
    },
    drain: async () => {},
    close: async () => {
      await reader.send('Target.closeTarget', target);
    },
  };
}

export function transcriptReplay(guarded = true, mutant) {
  return (opts) =>
    opts.name === 'sealed-tree.before-commit'
      ? treeReplay(guarded, mutant)(opts)
      : openEvents(opts, opts.side === 'guarded' && guarded, mutant);
}

export function treeReplay(guarded = true, mutant) {
  return async ({ side, seed, record }) => {
    const fake = chrome(),
      wire = fake.connect(),
      reader = fake.connect();
    const target = await reader.send('Target.createTarget', { url: seed.frameTree.frame.url });
    fake.commitTree(target.targetId, seed.frameTree.frame);
    const guard =
      side === 'guarded' && guarded
        ? emulatedGuard(
            { client: wire, unguarded: reader },
            { protectedOrigins: catalog.protectedOrigins }
          )
        : undefined;
    const client = guard?.client ?? wire;
    const { sessionId } = await client.send('Target.attachToTarget', { ...target, flatten: true });
    let tree = seed,
      id = 0;
    const send = wire.send.bind(wire);
    wire.send = async (method, params, sid) => {
      if (sid !== sessionId || method !== 'Page.getResourceTree') return send(method, params, sid);
      record({ sessionId, id: ++id, method, params });
      record({ sessionId, id, result: tree });
      return tree;
    };
    wire.recordDelivery = record;
    const commit = () => fake.commitTree(target.targetId, tree.frameTree.frame);
    commit();
    const mutation = side === 'guarded' && mutant;
    return {
      sessionId,
      client: {
        async send(method, params, sid) {
          const pending = client.send(method, params, sid);
          if (!mutation || tree === seed || mutation === 'early') return pending;
          await pending.catch(() => {});
          if (mutation === 'forward') return tree;
          if (mutation === 'malformed')
            throw Object.assign(new Error(), { cdp: { code: -32000, message: 'not a refusal' } });
          const { frame, resources, childFrames } = tree.frameTree;
          return {
            frameTree: {
              frame: {
                ...frame,
                id: mutation === 'wrong-root' ? 'other' : frame.id,
                unreachableUrl: new URL(frame.unreachableUrl).origin,
              },
              resources: mutation === 'resources' ? resources : [],
              ...(mutation === 'children' ? { childFrames } : {}),
            },
          };
        },
      },
      stage(result) {
        tree = result;
        if (mutation === 'early') commit();
      },
      commit,
      close: async () => {
        await guard?.stop();
      },
    };
  };
}
