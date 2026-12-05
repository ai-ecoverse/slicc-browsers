import { AsyncLocalStorage } from 'node:async_hooks';

export const pairedFiles = (m, p) =>
  m === 'DOM.setFileInputFiles' && p?.objectId !== undefined && p?.backendNodeId !== undefined;
export const objectProducer = (m) =>
  ['Runtime.evaluate', 'Runtime.callFunctionOn', 'DOM.resolveNode'].includes(m);
const guarded = (m, p) => m === 'Target.attachToTarget' || objectProducer(m) || pairedFiles(m, p);
export function publicReplies() {
  const storage = new AsyncLocalStorage();
  const owns = (method, session) => {
    const t = storage.getStore();
    return !!t && !t.closed && t.method === method && t.session === session;
  };
  const stage = (method, session, prepare) => {
    const t = storage.getStore();
    if (!owns(method, session) || t.prepare)
      throw Error('slicc: refused: ambiguous reply publication');
    t.prepare = prepare;
  };
  const run = (method, params, session, work, emit) => {
    if (!guarded(method, params)) return work();
    const ticket = { method, session, closed: false };
    return storage.run(ticket, async () => {
      try {
        const result = await work();
        const finish = ticket.prepare ? await ticket.prepare(result) : null;
        ticket.closed = true;
        finish?.(result);
        emit?.(result);
        return result;
      } finally {
        ticket.closed = true;
      }
    });
  };
  return { owns, stage, run };
}
