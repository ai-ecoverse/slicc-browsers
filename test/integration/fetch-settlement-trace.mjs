const settlements = new Set(['Fetch.continueRequest', 'Fetch.fulfillRequest', 'Fetch.failRequest']);

export function plantSettlementWitness({ client, chromium }) {
  const fulfilled = (call) =>
    call?.method === 'Fetch.fulfillRequest' &&
    call.reply === 'ack' &&
    call.status === 200 &&
    call.body === true &&
    call.headers === 'array';
  return (
    fulfilled(client[0]) &&
    chromium.length === 1 &&
    fulfilled(chromium[0]) &&
    client
      .slice(1)
      .every((c) => c.method === 'Fetch.failRequest' && c.aborted && c.reply === 'refused')
  );
}

export function traceRecoveryHandoff() {
  const entries = [];
  const add = (source, method, params, sessionId, phase) => {
    if (entries.length >= 128) return;
    const frame = params.frame,
      pattern = params.patterns?.find((p) => p.urlPattern?.includes('/doc?n=route-'));
    entries.push(
      Object.fromEntries(
        Object.entries({
          source,
          method,
          sessionId,
          phase,
          requestId: params.requestId,
          networkId: params.networkId,
          frameId: frame?.id ?? params.frameId,
          loaderId: frame?.loaderId ?? params.loaderId,
          status: params.response?.status ?? params.responseCode,
          route: (params.request?.url ?? params.url)?.includes('/doc?n=route-') || undefined,
          unreachable: frame ? Boolean(frame.unreachableUrl) : undefined,
          pattern: pattern
            ? pattern.resourceType === 'Document'
              ? 'narrow'
              : 'client'
            : undefined,
        }).filter(([, v]) => v !== undefined)
      )
    );
  };
  const wrap = (source, client) => {
    const send = client.send.bind(client);
    client.send = async (method, p = {}, sid) => {
      if (
        ![
          'Fetch.enable',
          'Fetch.disable',
          'Fetch.continueRequest',
          'Fetch.fulfillRequest',
          'Fetch.failRequest',
          'Page.navigate',
        ].includes(method)
      )
        return send(method, p, sid);
      add(source, method, p, sid, 'send');
      try {
        const result = await send(method, p, sid);
        add(source, method, p, sid, 'reply');
        return result;
      } catch (e) {
        add(source, method, p, sid, 'error');
        throw e;
      }
    };
  };
  const observe = (source, conn) =>
    conn.listen((e) => {
      if (
        (e.method === 'Page.frameNavigated' && !e.params.frame?.parentId) ||
        (e.method === 'Network.responseReceived' && e.params.type === 'Document') ||
        e.method === 'Fetch.requestPaused'
      )
        add(source, e.method, e.params, e.sessionId, 'event');
    });
  return {
    entries,
    wrap,
    observe,
    audit: (entry) => {
      if (entries.length < 128) entries.push({ source: 'guard', ...entry });
    },
  };
}

export function traceSettlements(client) {
  const send = client.send.bind(client),
    sessions = new Map();
  client.send = async (method, params, sessionId) => {
    const id = params?.requestId;
    if (!id || !settlements.has(method)) return send(method, params, sessionId);
    if (!sessions.has(sessionId)) sessions.set(sessionId, new Map());
    const requests = sessions.get(sessionId);
    if (!requests.has(id)) requests.set(id, []);
    const entry = {
      method,
      reply: 'pending',
      status: params.responseCode ?? null,
      failed: method === 'Fetch.failRequest' && params.errorReason === 'Failed',
      aborted: method === 'Fetch.failRequest' && params.errorReason === 'Aborted',
      body: typeof params.body === 'string',
      headers: Array.isArray(params.responseHeaders)
        ? 'array'
        : typeof params.binaryResponseHeaders === 'string'
          ? 'binary'
          : 'none',
    };
    requests.get(id).push(entry);
    try {
      const result = await send(method, params, sessionId);
      entry.reply =
        result &&
        typeof result === 'object' &&
        !Array.isArray(result) &&
        !Object.keys(result).length
          ? 'ack'
          : 'nonempty';
      return result;
    } catch (error) {
      entry.reply =
        error?.cdp?.code ??
        (String(error?.message).includes('slicc: refused') ? 'refused' : 'error');
      throw error;
    }
  };
  return (e) => sessions.get(e.sessionId)?.get(e.params.requestId) ?? [];
}
