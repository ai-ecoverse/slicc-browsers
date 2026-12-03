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
      const interceptionId = `I${next()}`;
      const record = { targetId, body };
      bodies.set(requestId, record);
      bodies.set(interceptionId, record);
      publish(tab, 'Network.requestWillBeSent', {
        frameId: targetId,
        loaderId,
        requestId,
        documentURL: url,
        request: {
          method: 'POST',
          url: destination,
          postData: body,
          postDataEntries: [{ bytes: btoa(body) }],
          headers: { 'X-Fixture': body },
        },
        initiator: { type: 'script', stack: { description: body } },
      });
      const cookie = {
        name: 'fixture',
        value: body,
        domain: new URL(destination).hostname,
        path: '/',
        expires: -1,
        size: body.length,
        httpOnly: false,
        secure: false,
        session: true,
        priority: 'Medium',
        sourceScheme: 'Secure',
        sourcePort: 443,
      };
      publish(tab, 'Network.requestWillBeSentExtraInfo', {
        requestId,
        headers: { 'X-Fixture': body },
        associatedCookies: [{ cookie, blockedReasons: [] }],
        connectTiming: { requestTime: 0 },
      });
      publish(tab, 'Network.requestIntercepted', {
        requestId,
        interceptionId,
        frameId: targetId,
        resourceType: 'XHR',
        request: {
          url: destination,
          method: 'POST',
          headers: { 'X-Fixture': body },
          postData: body,
        },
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
      publish(tab, 'Network.responseReceivedExtraInfo', {
        requestId,
        headers: { 'Set-Cookie': 'fixture=' + body },
        blockedCookies: [{ blockedReasons: ['SecureOnly'], cookieLine: 'fixture=' + body, cookie }],
        statusCode: 200,
      });
      publish(tab, 'Network.loadingFinished', { requestId, encodedDataLength: body.length });
      const imageId = 'R' + next();
      const imageURL = destination + '/image.png';
      const image =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI4cAAAAASUVORK5CYII=';
      bodies.set(imageId, { targetId, image });
      publish(tab, 'Network.requestWillBeSent', {
        frameId: targetId,
        loaderId,
        requestId: imageId,
        type: 'Image',
        request: { url: imageURL, method: 'GET', headers: {} },
      });
      publish(tab, 'Network.responseReceived', {
        frameId: targetId,
        loaderId,
        requestId: imageId,
        type: 'Image',
        response: { url: imageURL, status: 200, headers: {}, mimeType: 'image/png' },
      });
      publish(tab, 'Network.loadingFinished', {
        requestId: imageId,
        encodedDataLength: atob(image).length,
      });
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
      const saved = bodies.get(params.requestId ?? params.interceptionId);
      if (!saved || saved.targetId !== tab?.targetId) return undefined;
      if (method === 'Audits.getEncodedResponse' && saved.image && params.encoding === 'png')
        return {
          body: saved.image,
          originalSize: atob(saved.image).length,
          encodedSize: atob(saved.image).length,
        };
      if (method === 'Network.getRequestPostData') return { postData: saved.body };
      if (['Network.getResponseBody', 'Network.getResponseBodyForInterception'].includes(method))
        return { body: saved.body, base64Encoded: false };
      if (method === 'Network.searchInResponseBody')
        return { result: [{ lineNumber: 0, lineContent: saved.body }] };
      if (method === 'Network.streamResourceContent') return { bufferedData: btoa(saved.body) };
      if (method === 'Network.takeResponseBodyForInterceptionAsStream')
        return { stream: 'fixture-stream' };
      if (method === 'Network.replayXHR') return {};
      return undefined;
    },
  };
}
