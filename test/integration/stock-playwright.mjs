import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';

import { noteRootDelivery } from './failed-child-root-trace.mjs';

export async function connectPlaywright({ client, targetId, rootContextDelivered }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  let peer,
    timer,
    closed = false,
    cursor = client.events.length,
    browser;
  const errors = [],
    refused = new Set();
  const flush = () => {
    while (peer?.readyState === WebSocket.OPEN && cursor < client.events.length) {
      const ev = client.events[cursor++];
      peer.send(JSON.stringify(ev));
      noteRootDelivery(rootContextDelivered, ev);
    }
  };
  server.on('connection', (ws) => {
    if (peer) {
      ws.close();
      return;
    }
    peer = ws;
    timer = setInterval(flush, 5);
    ws.on('message', async (bytes) => {
      const { id, method, params, sessionId } = JSON.parse(bytes.toString());
      let packet;
      try {
        packet = { result: await client.send(method, params ?? {}, sessionId) };
      } catch (e) {
        refused.add(method);
        packet = { error: { code: e.cdp?.code ?? -32000, message: e.message } };
      }
      flush();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, sessionId, ...packet }));
    });
    ws.on('error', (e) => errors.push(e));
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await browser?.close();
    } finally {
      clearInterval(timer);
      peer?.terminate();
      await new Promise((resolve) => server.close(resolve));
      await client.close?.();
    }
  };
  try {
    browser = await chromium.connectOverCDP(`ws://127.0.0.1:${server.address().port}`, {
      noDefaults: true,
      timeout: 15000,
    });
    const match = async (page) => {
      const session = await page.context().newCDPSession(page);
      try {
        return (await session.send('Target.getTargetInfo')).targetInfo.targetId === targetId;
      } finally {
        await session.detach();
      }
    };
    const contexts = browser.contexts();
    const selected = Promise.withResolvers();
    const candidate = (page) =>
      match(page).then(
        (ok) => {
          if (ok) selected.resolve(page);
        },
        () => {}
      );
    const deadline = setTimeout(
      () =>
        selected.reject(
          Error(
            'stock Playwright did not attach the selected fixture page; refused methods: ' +
              [...refused].join(', ')
          )
        ),
      8000
    );
    try {
      for (const context of contexts) {
        context.on('page', candidate);
        for (const page of context.pages()) void candidate(page);
      }
      return { page: await selected.promise, close, clean: async () => !errors.length };
    } finally {
      clearTimeout(deadline);
      for (const context of contexts) context.off('page', candidate);
    }
  } catch (error) {
    await close();
    throw error;
  }
}
