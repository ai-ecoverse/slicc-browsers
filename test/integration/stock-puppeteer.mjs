import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';

import { noteRootDelivery } from './failed-child-root-trace.mjs';

export async function connectPuppeteer({ client, targetId, rootContextDelivered, rootSelection }) {
  let cursor = client.events.length;
  const errors = [];
  let closed = false;
  const note = (err) => errors.push(err);
  const flush = () => {
    while (!closed && transport.onmessage && cursor < client.events.length) {
      const ev = client.events[cursor++];
      transport.onmessage(JSON.stringify(ev));
      noteRootDelivery(rootContextDelivered, ev);
    }
  };
  const transport = {
    send(message) {
      const { id, method, params, sessionId } = JSON.parse(message);
      const reply = (packet) => {
        flush();
        if (!closed) transport.onmessage?.(JSON.stringify({ id, sessionId, ...packet }));
      };
      Promise.resolve()
        .then(() => client.send(method, params ?? {}, sessionId))
        .then(
          (result) => reply({ result }),
          (error) => reply({ error: { code: error.cdp?.code ?? -32000, message: error.message } })
        )
        .catch(note);
    },
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
  const timer = setInterval(flush, 5);
  process.on('unhandledRejection', note);
  let browser;
  const close = async () => {
    try {
      await browser?.disconnect();
      await client.close?.();
    } finally {
      transport.close();
      process.off('unhandledRejection', note);
    }
  };
  try {
    rootSelection?.('opening-browser');
    browser = await puppeteer.connect({ transport });
    rootSelection?.('browser-connected');
    rootSelection?.('waiting-target');
    const target = await browser.waitForTarget((t) => t._targetId === targetId, { timeout: 15000 });
    rootSelection?.('target-selected');
    const page = await target.page();
    assert.ok(page);
    rootSelection?.('page-acquired');
    return {
      page,
      close,
      clean: async () => {
        await turn();
        return errors.length === 0;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
