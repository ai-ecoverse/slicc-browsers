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
