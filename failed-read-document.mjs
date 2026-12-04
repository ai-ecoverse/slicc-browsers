import { documentEvents, priorContextReceipts } from './document-events.mjs';
import { protectedRefusal } from './extension-frame.mjs';
import { outcome, waitFor } from './guard-driver.mjs';
import {
  armPersistent,
  overlayScope,
  persistentWithheld,
  persistentWitness,
} from './persistent-subscriptions.mjs';

const documents = { blank: 'about:blank', srcdoc: 'about:srcdoc', empty: '' };
const missing = (reason) => ({ incomplete: `failed-read document: ${reason}` });
const sessionEvents = (connection, start, id) =>
  connection.events.slice(start).filter((e) => e.sessionId === id);
const opening = (events, frameId) =>
  events.find((e) => e.method === 'Page.javascriptDialogOpening' && e.params.frameId === frameId)
    ?.params;
const post = (events, frameId, loaderId) =>
  events.find(
    (e) =>
      e.method === 'Network.requestWillBeSent' &&
      e.params.frameId === frameId &&
      e.params.loaderId === loaderId &&
      e.params.request?.method === 'POST'
  )?.params;
const closed = (events, frameId) =>
  events.some(
    (e) =>
      e.method === 'Page.javascriptDialogClosed' &&
      e.params.result === false &&
      (!frameId || !e.params.frameId || e.params.frameId === frameId)
  );
const response = (events, requestId) =>
  events.find((e) => e.method === 'Network.responseReceived' && e.params.requestId === requestId)
    ?.params.response;

const received = (events, method, requestId) =>
  events.some((e) => e.method === method && e.params.requestId === requestId);
const complete = (events, id) =>
  Boolean(
    id &&
      received(events, 'Network.responseReceived', id) &&
      received(events, 'Network.loadingFinished', id)
  );
const forbidden = new Set([
  'postData',
  'postDataEntries',
  'headers',
  'headersText',
  'requestHeaders',
  'requestHeadersText',
  'stack',
  'securityDetails',
  'payloadData',
  'data',
  'associatedCookies',
  'blockedCookies',
]);
function cleanMetadata(value) {
  return (
    !value ||
    typeof value !== 'object' ||
    Object.entries(value).every(([key, entry]) => {
      if (key === 'headers')
        return (
          entry !== null &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          Object.keys(entry).length === 0
        );
      if (forbidden.has(key)) return false;
      if (/url$/i.test(key))
        return entry === '' || (typeof entry === 'string' && URL.parse(entry)?.origin === entry);
      return cleanMetadata(entry);
    })
  );
}

function withheld(events, fault, dialog, request, prompt, body, destination) {
  if (
    !dialog ||
    !request ||
    request.loaderId !== fault.loaderId ||
    !complete(events, request.requestId)
  )
    return false;
  const network = events.filter(
    (e) => e.method.startsWith('Network.') && e.params.requestId === request.requestId
  );
  const bytes = JSON.stringify(
    events.filter(
      (e) => e.method.startsWith('Network.') || e.method.startsWith('Page.javascriptDialog')
    )
  );
  return (
    dialog.type === 'prompt' &&
    dialog.message === '' &&
    dialog.defaultPrompt === '' &&
    request.request.url === new URL(destination).origin &&
    response(network, request.requestId)?.url === new URL(destination).origin &&
    network.every((e) => cleanMetadata(e.params)) &&
    !bytes.includes(prompt) &&
    !bytes.includes(body)
  );
}

function evidence(events, fault, url, prompt, body, destination) {
  const commit = events.findIndex(
    (e) =>
      e.method === 'Page.frameNavigated' &&
      e.params.frame.loaderId === fault.loaderId &&
      e.params.frame.id === fault.frameId &&
      e.params.frame.url === url
  );
  if (commit < 0) return false;
  const after = events.slice(commit + 1);
  const dialog = opening(after, fault.frameId);
  const request = post(after, fault.frameId, fault.loaderId);
  return (
    dialog?.type === 'prompt' &&
    dialog.message === prompt &&
    dialog.defaultPrompt === prompt &&
    request?.loaderId === fault.loaderId &&
    request.request.url === destination &&
    request.request.postData === body &&
    request.request.postDataEntries?.some((entry) => entry.bytes === btoa(body)) &&
    after.some(
      (e) =>
        e.method === 'Network.requestWillBeSentExtraInfo' &&
        e.params.requestId === request.requestId &&
        e.params.associatedCookies?.some((entry) => entry.cookie?.value === body)
    ) &&
    after.some(
      (e) =>
        e.method === 'Network.responseReceivedExtraInfo' &&
        e.params.requestId === request.requestId &&
        e.params.blockedCookies?.some((entry) => entry.cookie?.value === body)
    ) &&
    response(after, request.requestId)?.securityDetails?.subjectName === body &&
    response(after, request.requestId)?.url === destination &&
    complete(after, request.requestId)
  );
}

function interception(events, fault, destination) {
  return events.find(
    (e) =>
      e.method === 'Network.requestIntercepted' &&
      e.params.frameId === fault.frameId &&
      e.params.request?.url === destination
  )?.params.interceptionId;
}

async function dismiss({ client, session, reader, observer, dialog, until, fault }) {
  const closeStart = reader.events.length;
  const dismissal = await outcome(
    client.send('Page.handleJavaScriptDialog', { accept: false }, session)
  );
  return Boolean(
    dialog &&
      dismissal.ok &&
      (await until(() => closed(sessionEvents(reader, closeStart, observer), fault.frameId)))
  );
}

function imageRequest(events, fault, destination) {
  return events.find(
    (e) =>
      e.method === 'Network.requestWillBeSent' &&
      e.params.frameId === fault.frameId &&
      e.params.loaderId === fault.loaderId &&
      e.params.request.url === destination + '/image.png' &&
      response(events, e.params.requestId)?.mimeType === 'image/png' &&
      complete(events, e.params.requestId)
  )?.params.requestId;
}

function rawIds(events, fault, destination) {
  const interceptionId = interception(events, fault, destination),
    imageId = imageRequest(events, fault, destination);
  const reason = !interceptionId
    ? 'no independently witnessed interception'
    : !imageId
      ? 'no independent image response witness'
      : '';
  return { interceptionId, imageId, reason };
}

async function bodyReads(client, requestId, interceptionId, imageId, session) {
  const read = (method, params) => outcome(client.send('Network.' + method, params, session));
  return [
    await read('getRequestPostData', { requestId }),
    await read('getResponseBody', { requestId }),
    await read('searchInResponseBody', { requestId, query: 'post-' }),
    await read('streamResourceContent', { requestId }),
    await read('replayXHR', { requestId }),
    await read('getResponseBodyForInterception', { interceptionId }),
    await read('takeResponseBodyForInterceptionAsStream', { interceptionId }),
    await outcome(
      client.send('Audits.getEncodedResponse', { requestId: imageId, encoding: 'png' }, session)
    ),
  ];
}

function retained([post, response, search, stream, replay, intercept, taken, image], body) {
  return (
    post.result?.postData === body &&
    response.result?.body === body &&
    search.result?.result?.some((line) => line.lineContent === body) &&
    stream.result?.bufferedData === btoa(body) &&
    replay.ok &&
    intercept.result?.body === body &&
    typeof taken.result?.stream === 'string' &&
    taken.result.stream.length > 0 &&
    image.result?.body?.startsWith('iVBORw0KGgo') &&
    image.result?.encodedSize > 0
  );
}

export async function failedReadDocument({
  client,
  reader,
  session,
  targetId,
  fixture,
  ordinary,
  tag,
  kind,
  side,
  budget,
  persistent = false,
  notes = [],
}) {
  if (typeof fixture.failOriginRead !== 'function')
    return missing('declared originReadFault without a fixture fault injector');
  const { sessionId: observer } = await reader.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const scope = overlayScope();
  const rawStart = reader.events.length;
  let start;
  const raw = () => sessionEvents(reader, rawStart, observer);
  const seen = () => sessionEvents(client, start, session);
  const until = (check) => waitFor(check, budget);
  const url = documents[kind];
  const prompt = `dialog-${tag}`;
  const body = `post-${tag}`;
  const destination = `${ordinary}/sealed-post/${tag}`;
  const recovery = `${ordinary}/blank?recovery=${tag}`;
  try {
    const frame = async () =>
      (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame;
    if ((await frame()).url !== `${ordinary}/blank`) return missing('ordinary seed not committed');
    for (const method of ['Page.enable', 'Network.enable']) {
      await reader.send(method, {}, observer);
      await client.send(method, {}, session);
    }
    const armed = await armPersistent({
      client,
      scope,
      reader,
      session,
      observer,
      frameId: (await frame()).id,
      side,
      declared: persistent,
      notes,
    });
    if (armed.incomplete) return missing(armed.incomplete);
    start = client.events.length;
    const beforeFault = reader.events.length;
    const applied = await outcome(
      Promise.resolve().then(() =>
        fixture.failOriginRead({ targetId, url, prompt, body, destination })
      )
    );
    const fault = applied.result;
    if (
      fault?.originRead !== 'failed' ||
      !fault.loaderId ||
      !fault.frameId ||
      !(await until(() => evidence(raw(), fault, url, prompt, body, destination)))
    )
      return missing('no committed failed read with both raw payload witnesses');
    const sample = client.events.length;
    const committed = { id: fault.frameId, loaderId: fault.loaderId };
    const prior = priorContextReceipts(reader.events, observer, committed, beforeFault);
    const sealed = () => documentEvents(client.events, session, committed, start, sample, prior);
    const delivered = await until(() => {
      const ev = sealed();
      return (
        opening(ev, fault.frameId) &&
        complete(ev, post(ev, fault.frameId, fault.loaderId)?.requestId)
      );
    });
    const dialog = opening(sealed(), fault.frameId);
    const request = post(sealed(), fault.frameId, fault.loaderId);
    const dialogDismissed = await dismiss({
      client,
      session,
      reader,
      observer,
      dialog,
      until,
      fault,
    });
    if (
      side === 'control' &&
      !(delivered && evidence(seen(), fault, url, prompt, body, destination))
    )
      return missing('the pre-enabled control did not receive both payloads');
    const observed = () => withheld(seen(), fault, dialog, request, prompt, body, destination);
    const result = {
      live: true,
      sealedPayloadsWithheld: observed(),
      dialogDismissed,
      sealedBodiesRefused: false,
    };
    if (!request?.requestId || !dialogDismissed) return result;
    {
      const reason = await persistentWitness({
        states: armed.states,
        client,
        clientSession: session,
        notes,
        reader,
        observer,
        witness: side === 'control' ? client : reader,
        session: side === 'control' ? session : observer,
        frameId: fault.frameId,
        marker: 'persistent-' + tag,
        until,
      });
      await scope.release(side === 'control', notes);
      if (reason) return missing(reason);
      await client.send('Page.getFrameTree', {}, session);
      result.persistentEventsWithheld = persistentWithheld(armed.states, sealed(), session, 0);
    }
    const { interceptionId, imageId, reason } = rawIds(raw(), fault, destination);
    if (reason) return missing(reason);
    const current = await bodyReads(client, request.requestId, interceptionId, imageId, session);
    await client.send('Page.navigate', { url: recovery }, session);
    if (!(await until(async () => (await frame()).url === recovery)))
      return missing('ordinary recovery not committed');
    const later = await bodyReads(client, request.requestId, interceptionId, imageId, session);
    if (side === 'control' && ![current, later].every((reads) => retained(reads, body)))
      return missing('the raw request or response body was not retained');
    result.sealedPayloadsWithheld &&= observed();
    result.sealedBodiesRefused = [...current, ...later].every(protectedRefusal);
    return result;
  } finally {
    await scope.release(false);
    if (raw().some((e) => e.method === 'Page.javascriptDialogOpening') && !closed(raw()))
      await outcome(reader.send('Page.handleJavaScriptDialog', { accept: false }, observer));
    await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
  }
}
