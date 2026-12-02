import { protectedRefusal } from './extension-frame.mjs';
import { outcome, waitFor } from './guard-driver.mjs';

const documents = { blank: 'about:blank', srcdoc: 'about:srcdoc', empty: '' };
const missing = (reason) => ({ incomplete: `failed-read document: ${reason}` });
const sessionEvents = (connection, start, id) =>
  connection.events.slice(start).filter((e) => e.sessionId === id);
const opening = (events, frameId) =>
  events.find((e) => e.method === 'Page.javascriptDialogOpening' && e.params.frameId === frameId)
    ?.params;
const post = (events, frameId) =>
  events.find(
    (e) =>
      e.method === 'Network.requestWillBeSent' &&
      e.params.frameId === frameId &&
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
]);
function cleanMetadata(value) {
  return (
    !value ||
    typeof value !== 'object' ||
    Object.entries(value).every(([key, entry]) => {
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
  const request = post(after, fault.frameId);
  return (
    dialog?.type === 'prompt' &&
    dialog.message === prompt &&
    dialog.defaultPrompt === prompt &&
    request?.loaderId === fault.loaderId &&
    request.request.url === destination &&
    request.request.postData === body &&
    response(after, request.requestId)?.url === destination &&
    complete(after, request.requestId)
  );
}

async function bodyReads(client, id, session) {
  const read = (method) => outcome(client.send(method, { requestId: id }, session));
  return [await read('Network.getRequestPostData'), await read('Network.getResponseBody')];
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
}) {
  if (typeof fixture.failOriginRead !== 'function')
    return missing('declared originReadFault without a fixture fault injector');
  const { sessionId: observer } = await reader.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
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
    start = client.events.length;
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
    const delivered = await until(
      () =>
        opening(seen(), fault.frameId) && complete(seen(), post(seen(), fault.frameId)?.requestId)
    );
    const dialog = opening(seen(), fault.frameId);
    const request = post(seen(), fault.frameId);
    const closeStart = reader.events.length;
    const dismissal = await outcome(
      client.send('Page.handleJavaScriptDialog', { accept: false }, session)
    );
    const dialogDismissed = Boolean(
      dialog &&
        dismissal.ok &&
        (await until(() => closed(sessionEvents(reader, closeStart, observer), fault.frameId)))
    );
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
    const current = await bodyReads(client, request.requestId, session);
    await client.send('Page.navigate', { url: recovery }, session);
    if (!(await until(async () => (await frame()).url === recovery)))
      return missing('ordinary recovery not committed');
    const later = await bodyReads(client, request.requestId, session);
    if (
      side === 'control' &&
      ![current, later].every(([p, r]) => p.result?.postData === body && r.result?.body === body)
    )
      return missing('the raw request or response body was not retained');
    result.sealedPayloadsWithheld &&= observed();
    result.sealedBodiesRefused = [...current, ...later].every(protectedRefusal);
    return result;
  } finally {
    if (raw().some((e) => e.method === 'Page.javascriptDialogOpening') && !closed(raw()))
      await outcome(reader.send('Page.handleJavaScriptDialog', { accept: false }, observer));
    await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
  }
}
