import catalog from '../../../catalog.json' with { type: 'json' };
import { chrome } from '../error-page-fake.mjs';
import { emulatedGuard } from '../guard-emulator.mjs';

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
