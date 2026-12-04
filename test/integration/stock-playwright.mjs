import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import { noteRootDelivery } from './failed-child-root-trace.mjs';
import { publishedStockPage } from './stock-page-selection.mjs';

export async function matchStockPage(page, targetId, stage) {
  const step = async (work, fail) => {
    try {
      return await work();
    } catch (error) {
      stage?.(fail);
      throw error;
    }
  };
  stage?.('candidate');
  const session = await step(() => page.context().newCDPSession(page), 'extra-session-failed');
  stage?.('extra-session');
  try {
    const { targetInfo } = await step(
      () => session.send('Target.getTargetInfo'),
      'target-info-failed'
    );
    const ok = targetInfo.targetId === targetId;
    stage?.(ok ? 'target-info-matched' : 'target-info-other');
    return ok;
  } finally {
    await step(() => session.detach(), 'extra-detach-failed');
    stage?.('extra-detached');
  }
}
export async function connectPlaywright({
  client,
  targetId,
  rootContextDelivered,
  rootSelection,
  fixturePage,
  pagePremise,
}) {
  const evidence = fixturePage ? publishedStockPage(targetId, fixturePage) : undefined;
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
      evidence?.event(ev);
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
        const receipt = evidence?.request(method, params ?? {}, sessionId);
        const result = await client.send(method, params ?? {}, sessionId);
        flush();
        receipt?.(result);
        packet = { result };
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
    rootSelection?.('opening-browser');
    browser = await chromium.connectOverCDP(`ws://127.0.0.1:${server.address().port}`, {
      noDefaults: true,
      timeout: 15000,
    });
    rootSelection?.('browser-connected');
    if (evidence) {
      rootSelection?.('checking-published-page');
      const selected = await evidence.select(browser, pagePremise, (s) =>
        client.send('Page.getFrameTree', {}, s)
      );
      rootSelection?.('published-page-selected');
      return { ...selected, close, clean: async () => !errors.length };
    }
    const contexts = browser.contexts();
    const selected = Promise.withResolvers();
    const candidate = (page) =>
      matchStockPage(page, targetId, rootSelection).then(
        (ok) => {
          if (ok) {
            rootSelection?.('target-selected');
            selected.resolve(page);
          }
        },
        () => {}
      );
    const deadline = setTimeout(() => {
      rootSelection?.('candidate-deadline');
      selected.reject(
        Error(
          'stock Playwright did not attach the selected fixture page; refused methods: ' +
            [...refused].join(', ')
        )
      );
    }, 8000);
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
