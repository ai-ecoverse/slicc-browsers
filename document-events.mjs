const created = 'Runtime.executionContextCreated';
const destroyed = 'Runtime.executionContextDestroyed';

function remember(state, index, frameId, explicit, id, unique) {
  const owner =
    explicit ??
    (frameId === state.frame.id && (state.committed || index < state.boundary)
      ? state.current
      : undefined);
  if (id !== undefined) {
    if (state.seen.has(id)) state.reused.add(id);
    state.seen.add(id);
    state.contexts.set(id, { owner, unique });
  }
  return owner;
}

function attribution(event, state, index) {
  const { method, params = {} } = event;
  const context = method === created ? params.context : undefined;
  const aux = context?.auxData;
  const frameId = aux?.frameId ?? params.frameId ?? params.header?.frameId;
  const loader = aux?.loaderId ?? params.loaderId;
  const id =
    context?.id ?? params.executionContextId ?? params.exceptionDetails?.executionContextId;
  const unique = context?.uniqueId ?? params.executionContextUniqueId;
  const receipt = state.contexts.get(id);
  const explicit = frameId === state.frame.id && loader ? loader : undefined;
  if (context) return remember(state, index, frameId, explicit, id, unique);
  const matched = receipt && (unique ? receipt.unique === unique : !state.reused.has(id));
  if (method === destroyed && matched) state.contexts.delete(id);
  if (method === 'Runtime.executionContextsCleared') state.contexts.clear();
  const bound = matched ? receipt.owner : undefined;
  if (explicit === state.frame.loaderId || bound === state.frame.loaderId)
    return state.frame.loaderId;
  return explicit && bound && explicit !== bound ? undefined : (explicit ?? bound);
}

export function documentEvents(events, session, frame, start, sample) {
  const commit = events.findIndex(
    (e, i) =>
      i >= start &&
      e.sessionId === session &&
      e.method === 'Page.frameNavigated' &&
      e.params.frame.id === frame.id &&
      e.params.frame.loaderId === frame.loaderId
  );
  const boundary = commit < 0 ? sample : commit;
  const state = {
    frame,
    boundary: Math.min(sample, boundary),
    current: undefined,
    committed: false,
    contexts: new Map(),
    seen: new Set(),
    reused: new Set(),
  };
  const previous = new Set();
  const selected = [];
  for (const [i, e] of events.entries()) {
    if (e.sessionId !== session) continue;
    if (e.method === 'Page.frameNavigated' && e.params.frame.id === frame.id) {
      state.current = e.params.frame.loaderId;
      state.committed = state.current === frame.loaderId && i >= start;
      if (
        state.current &&
        state.current !== frame.loaderId &&
        i < boundary &&
        !e.params.frame.unreachableUrl
      )
        previous.add(state.current);
      continue;
    }
    const owner = attribution(e, state, i);
    if (i < start) continue;
    if (owner === frame.loaderId || (!previous.has(owner) && i >= boundary)) selected.push(e);
  }
  return selected;
}
