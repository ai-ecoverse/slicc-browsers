export function failedReadFixture({ tabs, publish, show, next }) {
  const failures = new Set();
  const pending = new Set();
  const bodies = new Map();
  return {
    originReadFor: (frame) => (failures.has(frame.loaderId) ? 'failed' : undefined),
    failOriginRead({ targetId, url, prompt, body, destination }) {
      const tab = tabs.get(targetId);
      const loaderId = `L${next()}`;
      const frame = { id: targetId, url, securityOrigin: '://', loaderId };
      failures.add(loaderId);
      const entry = { id: next(), frame, url, title: '', cached: false };
      tab.entries.splice(tab.index + 1, tab.entries.length, entry);
      tab.index = tab.entries.length - 1;
      show(tab, entry, 'Navigation');
      const requestId = `R${next()}`;
      bodies.set(requestId, { targetId, body });
      publish(tab, 'Network.requestWillBeSent', {
        frameId: targetId,
        loaderId,
        requestId,
        documentURL: url,
        request: {
          method: 'POST',
          url: destination,
          postData: body,
          headers: { 'X-Fixture': body },
        },
        initiator: { type: 'script', stack: { description: body } },
      });
      publish(tab, 'Network.responseReceived', {
        frameId: targetId,
        loaderId,
        requestId,
        response: {
          url: destination,
          status: 200,
          headers: { 'X-Fixture': body },
          securityDetails: { subjectName: body },
        },
      });
      publish(tab, 'Network.loadingFinished', { requestId, encodedDataLength: body.length });
      pending.add(targetId);
      publish(tab, 'Page.javascriptDialogOpening', {
        frameId: targetId,
        url,
        type: 'prompt',
        message: prompt,
        defaultPrompt: prompt,
        hasBrowserHandler: false,
      });
      return { originRead: 'failed', frameId: targetId, loaderId };
    },
    reply(method, params, tab) {
      if (method === 'Page.handleJavaScriptDialog' && pending.delete(tab?.targetId)) {
        publish(tab, 'Page.javascriptDialogClosed', {
          frameId: tab.targetId,
          result: params.accept,
        });
        return {};
      }
      const saved = bodies.get(params.requestId);
      if (!saved || saved.targetId !== tab?.targetId) return undefined;
      if (method === 'Network.getRequestPostData') return { postData: saved.body };
      if (method === 'Network.getResponseBody') return { body: saved.body, base64Encoded: false };
      return undefined;
    },
  };
}
