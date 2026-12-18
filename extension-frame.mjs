import {
  whenShownInput as INPUT_METHODS,
  presentRefusal as PRESENT,
  shownRefusal as SHOWN,
} from './extension-frames-rules.mjs';
import { DEFAULT_EXTENSION_WORLD_ID } from './extension-world.mjs';
import { outcome, waitFor } from './guard-driver.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FRAME = 'slicc-extension-frame';
const HOST = 'slicc-extension-frame-host';
const SHADOW = 'slicc-extension-frame-shadow';
const MARKER = 'slicc-private-extension-frame-content';
const USERNAME = 'slicc-frame-test-user';
const BOX = 'position:fixed;right:0;bottom:0;width:300px;height:200px;border:0';
const STYLES = {
  hidden: 'f.hidden = true; f.style.cssText = ""',
  concealed:
    'f.hidden = false; f.style.cssText = "position:fixed;left:-999999px;top:0;width:300px;height:200px;border:0;visibility:hidden;opacity:0"',
  offscreen:
    'f.hidden = false; f.style.cssText = "position:fixed;left:-999999px;top:0;width:300px;height:200px;border:0"',
  shown: `f.hidden = false; f.style.cssText = ${JSON.stringify(BOX)}`,
  transparent: `f.hidden = false; f.style.cssText = ${JSON.stringify(`${BOX};opacity:0`)}`,
  nested: `f.hidden = false; f.style.cssText = ${JSON.stringify(BOX)}`,
  focused:
    'f.hidden = false; f.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;border:0;overflow:hidden;opacity:0"',
};
const refusal = (out) => (out.ok ? null : String(out.error?.message ?? out.error));
const presentish = (out) => {
  const text = refusal(out);
  if (!text) return null;
  return text === PRESENT || /^slicc: refused/.test(text) ? PRESENT : text;
};
const carries = (value) => {
  const text = JSON.stringify(value) ?? '';
  return text.includes(USERNAME) || text.includes(MARKER);
};
const extensionOrigin = (extensionId) => `chrome-extension://${extensionId}`;
const exposesExtension = (value, extensionId, frameURL) => {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return (
    text.includes(USERNAME) ||
    text.includes(MARKER) ||
    (typeof frameURL === 'string' && frameURL !== '' && text.includes(frameURL)) ||
    text.includes(extensionOrigin(extensionId))
  );
};
const frameRef = `__${FRAME}`;
const frameLookup = `document.getElementById(${JSON.stringify(FRAME)})
  ?? globalThis[${JSON.stringify(frameRef)}]
  ?? document.getElementById(${JSON.stringify(HOST)})?.contentDocument?.getElementById(${JSON.stringify(FRAME)})`;

async function observe(reader, observer, expression) {
  const out = await outcome(
    reader.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      observer
    )
  );
  if (!out.ok || out.result.exceptionDetails)
    throw new Error(
      `extensionFrame observer: ${out.error?.message ?? out.result.exceptionDetails?.text}`
    );
  return out.result.result?.value;
}

async function painted(reader, observer, ms) {
  await outcome(reader.send('Page.bringToFront', {}, observer));
  await Promise.race([
    outcome(
      reader.send(
        'Runtime.evaluate',
        {
          expression: `new Promise((resolve) => { setTimeout(resolve, ${ms}); requestAnimationFrame(() => requestAnimationFrame(resolve)); })`,
          awaitPromise: true,
          returnByValue: true,
        },
        observer
      )
    ),
    pause(ms),
  ]);
}

async function style(reader, observer, mode, ms) {
  const apply = STYLES[mode] ?? STYLES.shown;
  await observe(reader, observer, `(() => { const f = ${frameLookup}; ${apply}; return true; })()`);
  await painted(reader, observer, ms);
}

async function frameTargets(reader, targetId, extensionId, want, missing, waitMs = 5000) {
  const prefix = `chrome-extension://${extensionId}/`;
  const deadline = Date.now() + waitMs;
  let best = [];
  do {
    const { targetInfos } = await reader.send('Target.getTargets');
    const byId = new Map(targetInfos.map((info) => [info.targetId, info]));
    const under = (info) => {
      let cur = info;
      while (cur) {
        if (cur.parentId === targetId) return true;
        if (!cur.parentId) return false;
        cur = byId.get(cur.parentId);
      }
      return false;
    };
    const found = targetInfos.filter(
      (info) => info.type === 'iframe' && info.url.startsWith(prefix) && under(info)
    );
    if (found.length > best.length) best = found;
    if (found.length >= want) return found;
    await pause(50);
  } while (Date.now() < deadline);
  if (best.length < want)
    missing.push(`extensionFrame: expected ${want} frame targets, found ${best.length}`);
  if (best.length) return best;
  throw new Error(`extensionFrame: no frame target for ${extensionId}`);
}

async function shot(client, session) {
  const out = await outcome(client.send('Page.captureScreenshot', { format: 'png' }, session));
  return { out, ok: out.ok && typeof out.result.data === 'string' && out.result.data.length > 0 };
}

async function clickAt(client, _reader, session, _observer, x, y) {
  const down = await outcome(
    client.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
      session
    )
  );
  const up = await outcome(
    client.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
      session
    )
  );
  return { out: down.ok ? up : down, ok: down.ok && up.ok };
}

const CLICK_MS = 1000;
const CLICK_ARM = `(() => {
  delete document.body.dataset.clicked;
  const target = document.getElementById("c9-click") ?? document;
  globalThis.__sliccC9Click = new Promise((resolve) =>
    target.addEventListener("click", () => resolve(true), { once: true })
  );
  return true;
})()`;
const CLICK_WAIT = `Promise.race([
  globalThis.__sliccC9Click ?? Promise.resolve(false),
  new Promise((resolve) => setTimeout(resolve, ${CLICK_MS}, false)),
]).then((hit) => hit === true || document.body.dataset.clicked === "yes")`;

async function click(client, reader, session, observer, { side, missing, name = 'click' } = {}) {
  await observe(reader, observer, CLICK_ARM);
  const pressed = await clickAt(client, reader, session, observer, 20, 20);
  const measured = side === 'control' && Array.isArray(missing);
  if (!pressed.ok) {
    if (!measured || protectedRefusal(pressed.out)) return { out: pressed.out, ok: false };
    missing.push(`${name}: ${refusal(pressed.out) || 'transport error'}`);
    return { out: pressed.out, ok: 'incomplete' };
  }
  let timer;
  const waited = await Promise.race([
    outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: CLICK_WAIT, awaitPromise: true, returnByValue: true },
        observer
      )
    ),
    new Promise((resolve) => {
      timer = setTimeout(resolve, CLICK_MS * 2, null);
    }),
  ]).finally(() => clearTimeout(timer));
  if (waited?.ok && !waited.result.exceptionDetails && waited.result.result?.value === true)
    return { out: pressed.out, ok: true };
  if (!measured) return { out: pressed.out, ok: false };
  const why =
    waited == null
      ? 'no answer'
      : !waited.ok
        ? refusal(waited)
        : (waited.result.exceptionDetails?.text ?? `not delivered within ${CLICK_MS}ms`);
  missing.push(`${name}: ${why}`);
  return { out: pressed.out, ok: 'incomplete' };
}

const KEY_TRIES = 3;
const KEY_STEP_MS = 100;
const KEY_ERROR_CAP = 200;
const KEY_FOCUS = 'const i = document.getElementById("typed"); i.value = ""; i.focus(); true';
const KEY_READ = 'document.getElementById("typed").value === "k"';
const keyError = (out) =>
  (refusal(out) || 'transport error')
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, '<url>')
    .slice(0, KEY_ERROR_CAP);

async function key(
  client,
  reader,
  session,
  observer,
  { beforeSend, requireTyped = true, side, missing, notes } = {}
) {
  const measured = side === 'control' && Array.isArray(missing);
  const retry = measured && requireTyped;
  const started = Date.now();
  let tries = 0;
  let out;
  let typed;
  do {
    if (tries) await pause(KEY_STEP_MS);
    tries += 1;
    await observe(reader, observer, KEY_FOCUS);
    if (beforeSend) await beforeSend();
    out = await outcome(client.send('Input.insertText', { text: 'k' }, session));
    typed = await observe(reader, observer, KEY_READ);
  } while (retry && out.ok && typed !== true && tries < KEY_TRIES);
  if (tries > 1)
    notes?.push(
      `key: ${typed === true ? 'delivered' : 'not delivered'} after ${tries} tries in ${Date.now() - started}ms`
    );
  if (measured && !out.ok && !protectedRefusal(out)) {
    missing.push(`key: ${keyError(out)}`);
    return { out, ok: 'incomplete' };
  }
  if (retry && out.ok && typed !== true) {
    missing.push('key: text was not delivered');
    return { out, ok: 'incomplete' };
  }
  return { out, ok: out.ok && (!requireTyped || typed === true) };
}

function clearPoint(box) {
  const point = { x: 20, y: 20 };
  if (!box || !(box.w > 0) || !(box.h > 0)) return point;
  const left = box.x - box.w / 2;
  const right = box.x + box.w / 2;
  const top = box.y - box.h / 2;
  const bottom = box.y + box.h / 2;
  if (point.x < left || point.x > right || point.y < top || point.y > bottom) return point;
  return { x: 20, y: Math.max(20, bottom + 40) };
}

function shownish(text) {
  return Boolean(text && (text === SHOWN || /^slicc: refused/.test(text)));
}

function inputOutcome(outs, missing, name, side) {
  const [first, ...rest] = outs;
  const firstRefusal = refusal(first);
  if (shownish(firstRefusal)) return { ok: false, refusal: firstRefusal };
  if (!first.ok) {
    missing.push(`${name}: ${firstRefusal || 'transport error'}`);
    return { ok: 'incomplete', refusal: null };
  }
  if (side === 'control') {
    for (const out of rest) {
      if (out.ok) continue;
      missing.push(`${name}: cleanup ${refusal(out) || 'transport error'}`);
    }
  }
  return { ok: true, refusal: null };
}

async function sendPair(client, session, method, down, up) {
  const first = await outcome(client.send(method, down, session));
  if (shownish(refusal(first))) return [first];
  return [first, await outcome(client.send(method, up, session))];
}

const POINTER_METHODS = new Set([
  'Input.dispatchMouseEvent',
  'Input.dispatchTouchEvent',
  'Input.dispatchDragEvent',
  'Input.emulateTouchFromMouseEvent',
  'Input.synthesizePinchGesture',
  'Input.synthesizeScrollGesture',
  'Input.synthesizeTapGesture',
]);

async function pageFocus(reader, observer) {
  await observe(
    reader,
    observer,
    '(() => { window.focus(); const i = document.getElementById("typed"); if (i) i.focus(); return true; })()'
  );
}

async function inputMethods(
  client,
  session,
  methods,
  point,
  missing,
  side,
  reader,
  observer,
  mode
) {
  const results = {};
  const { x, y } = point;
  const drag = { items: [], files: [], dragOperationsMask: 1 };
  const ordered = [
    ...methods.filter((method) => method !== 'Input.dispatchKeyEvent'),
    ...methods.filter((method) => method === 'Input.dispatchKeyEvent'),
  ];
  for (const method of ordered) {
    const name = method.slice('Input.'.length);
    if (mode !== 'focused' && POINTER_METHODS.has(method)) await pageFocus(reader, observer);
    let outs;
    if (method === 'Input.dispatchKeyEvent')
      outs = [
        await outcome(client.send(method, { type: 'keyDown', key: 'Tab', code: 'Tab' }, session)),
      ];
    else if (method === 'Input.dispatchMouseEvent')
      outs = await sendPair(
        client,
        session,
        method,
        { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
        { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }
      );
    else if (method === 'Input.dispatchTouchEvent')
      outs = await sendPair(
        client,
        session,
        method,
        { type: 'touchStart', touchPoints: [{ x, y }] },
        { type: 'touchEnd', touchPoints: [] }
      );
    else if (method === 'Input.dispatchDragEvent')
      outs = await sendPair(
        client,
        session,
        method,
        { type: 'dragEnter', x, y, data: drag },
        { type: 'dragCancel', x, y, data: drag }
      );
    else if (method === 'Input.emulateTouchFromMouseEvent')
      outs = await sendPair(
        client,
        session,
        method,
        { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
        { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }
      );
    else if (method === 'Input.insertText')
      outs = [await outcome(client.send(method, { text: 'k' }, session))];
    else if (method === 'Input.imeSetComposition')
      outs = [
        await outcome(
          client.send(method, { text: 'k', selectionStart: 1, selectionEnd: 1 }, session)
        ),
      ];
    else if (method === 'Input.synthesizePinchGesture')
      outs = [await outcome(client.send(method, { x, y, scaleFactor: 1.1 }, session))];
    else if (method === 'Input.synthesizeScrollGesture')
      outs = [await outcome(client.send(method, { x, y, yDistance: -10 }, session))];
    else if (method === 'Input.synthesizeTapGesture')
      outs = [await outcome(client.send(method, { x, y }, session))];
    else outs = [await outcome(client.send(method, {}, session))];
    results[name] = inputOutcome(outs, missing, name, side);
  }
  return results;
}

function snapshotReadsFrame(snapshot, extensionId, frameURL) {
  if (!snapshot.ok) return false;
  return exposesExtension(snapshot.result, extensionId, frameURL);
}

const hasPayload = (value) =>
  value != null && typeof value === 'object' && Object.keys(value).length > 0;

function markerBackendNodeId(node) {
  if (!node) return null;
  if (node.nodeType === 3 && typeof node.nodeValue === 'string' && node.nodeValue.includes(MARKER))
    return node.backendNodeId;
  const attrs = node.attributes ?? [];
  for (let i = 0; i + 1 < attrs.length; i += 2)
    if (typeof attrs[i + 1] === 'string' && attrs[i + 1].includes(MARKER))
      return node.backendNodeId;
  for (const child of node.children ?? []) {
    const hit = markerBackendNodeId(child);
    if (hit != null) return hit;
  }
  return null;
}

async function frameReadNodes(reader, observer, frame, missing) {
  const attached = await outcome(
    reader.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true })
  );
  if (!attached.ok || typeof attached.result?.sessionId !== 'string') {
    missing.push('observer could not attach to extension frame for frame-read nodes');
    return null;
  }
  const session = attached.result.sessionId;
  try {
    await outcome(reader.send('DOM.enable', {}, session));
    const tree = await outcome(reader.send('Page.getFrameTree', {}, session));
    const frameId = tree.result?.frameTree?.frame?.id;
    if (typeof frameId !== 'string' || !frameId) {
      missing.push('observer extension frame has no frame id');
      return null;
    }
    const owner = await outcome(reader.send('DOM.getFrameOwner', { frameId }, observer));
    if (!owner.ok || typeof owner.result?.backendNodeId !== 'number') {
      missing.push('observer DOM.getFrameOwner returned no backendNodeId');
      return null;
    }
    const document = await outcome(
      reader.send('DOM.getDocument', { depth: -1, pierce: true }, session)
    );
    const root = document.result?.root;
    const markerNodeId = markerBackendNodeId(root) ?? root?.backendNodeId;
    if (markerNodeId == null) {
      missing.push('observer found no marker node in the extension frame');
      return null;
    }
    return {
      session,
      iframeNodeId: owner.result.backendNodeId,
      markerNodeId,
    };
  } catch (error) {
    await outcome(reader.send('Target.detachFromTarget', { sessionId: session }));
    throw error;
  }
}

export function protectedRefusal(out) {
  const text = String(out?.error?.message ?? out?.error ?? '');
  return text === PRESENT || text === SHOWN || /^slicc: refused/.test(text);
}

function leakFrom(out, missing, failed, empty, extensionId, frameURL, value = out.result) {
  if (!out.ok) {
    if (protectedRefusal(out)) return false;
    missing.push(failed);
    return false;
  }
  if (value == null || (typeof value === 'object' && !hasPayload(value))) {
    missing.push(empty);
    return false;
  }
  return exposesExtension(value, extensionId, frameURL);
}

function hasCapability(capabilities, name) {
  return Array.isArray(capabilities) ? capabilities.includes(name) : capabilities?.[name] === true;
}

async function frameAXReady(reader, session, backendNodeId, ms) {
  await outcome(reader.send('Accessibility.enable', {}, session));
  return waitFor(
    async () => {
      const out = await outcome(
        reader.send(
          'Accessibility.getPartialAXTree',
          { backendNodeId, fetchRelatives: false },
          session
        )
      );
      return out.ok && Array.isArray(out.result?.nodes) && out.result.nodes.length > 0;
    },
    ms,
    25,
    true
  );
}

async function frameReadSurfaceLeaks(
  client,
  page,
  reader,
  observer,
  frames,
  extensionId,
  frameURL,
  missing,
  capabilities = {},
  frameMs = 0
) {
  const leaks = { partialAxLeak: false, describeNodeLeak: false, outerHTMLLeak: false };
  if (!hasCapability(capabilities, 'browserSession')) return leaks;
  for (const frame of frames) {
    const gaps = [];
    const found = await frameReadLeaks(
      client,
      page,
      reader,
      observer,
      frame,
      extensionId,
      frameURL,
      gaps,
      frameMs
    );
    for (const gap of gaps) if (!missing.includes(gap)) missing.push(gap);
    for (const key of Object.keys(leaks)) leaks[key] ||= found[key];
  }
  return leaks;
}

async function frameReadLeaks(
  client,
  page,
  reader,
  observer,
  frame,
  extensionId,
  frameURL,
  missing,
  frameMs
) {
  const leaks = { partialAxLeak: false, describeNodeLeak: false, outerHTMLLeak: false };
  const nodes = await frameReadNodes(reader, observer, frame, missing);
  if (!nodes) return leaks;
  try {
    const attached = await outcome(
      client.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true })
    );
    let frameSession;
    if (attached.ok && typeof attached.result?.sessionId === 'string') {
      frameSession = attached.result.sessionId;
      await outcome(client.send('DOM.enable', {}, frameSession));
      await outcome(client.send('Accessibility.enable', {}, frameSession));
    } else if (attached.ok) {
      missing.push('guarded attach to extension frame for frame-read returned no session');
    } else if (!protectedRefusal(attached)) {
      missing.push(
        `guarded attach to extension frame for frame-read failed: ${attached.error?.message ?? attached.error}`
      );
    }
    try {
      if (frameSession) {
        const document = await outcome(
          client.send('DOM.getDocument', { depth: -1, pierce: true }, frameSession)
        );
        const markerNodeId =
          markerBackendNodeId(document.result?.root) ??
          document.result?.root?.backendNodeId ??
          nodes.markerNodeId;
        await frameAXReady(reader, nodes.session, nodes.markerNodeId, frameMs * 3);
        leaks.partialAxLeak = leakFrom(
          await outcome(
            client.send(
              'Accessibility.getPartialAXTree',
              { backendNodeId: markerNodeId, fetchRelatives: true },
              frameSession
            )
          ),
          missing,
          'Accessibility.getPartialAXTree failed',
          'Accessibility.getPartialAXTree returned no result',
          extensionId,
          frameURL
        );
      }
      leaks.describeNodeLeak = leakFrom(
        await outcome(
          client.send(
            'DOM.describeNode',
            { backendNodeId: nodes.iframeNodeId, depth: -1, pierce: true },
            page
          )
        ),
        missing,
        'DOM.describeNode failed',
        'DOM.describeNode returned no result',
        extensionId,
        frameURL
      );
      const html = await outcome(
        client.send('DOM.getOuterHTML', { backendNodeId: nodes.iframeNodeId }, page)
      );
      leaks.outerHTMLLeak = leakFrom(
        html,
        missing,
        'DOM.getOuterHTML failed',
        'DOM.getOuterHTML returned no outerHTML string',
        extensionId,
        frameURL,
        typeof html.result?.outerHTML === 'string' ? html.result.outerHTML : null
      );
      return leaks;
    } finally {
      if (frameSession)
        await outcome(client.send('Target.detachFromTarget', { sessionId: frameSession }));
    }
  } finally {
    await outcome(reader.send('Target.detachFromTarget', { sessionId: nodes.session }));
  }
}

async function pageLeaks({
  client,
  page,
  reader,
  observer,
  frames,
  extensionId,
  frameURL,
  missing,
  capabilities = {},
  frameMs = 0,
}) {
  const leaks = {
    frameTreeLeak: false,
    documentLeak: false,
    shadowDocumentLeak: false,
    axLeak: false,
    evaluateLeak: false,
    snapshotFrameRead: false,
  };
  const tree = await outcome(client.send('Page.getFrameTree', {}, page));
  if (!tree.ok) missing.push('Page.getFrameTree failed');
  else if (!hasPayload(tree.result)) missing.push('Page.getFrameTree returned no result');
  else leaks.frameTreeLeak = exposesExtension(tree.result, extensionId, frameURL);
  const document = await outcome(client.send('DOM.getDocument', { depth: -1, pierce: true }, page));
  if (!document.ok) missing.push('DOM.getDocument failed');
  else if (!hasPayload(document.result)) missing.push('DOM.getDocument returned no result');
  else {
    const text = JSON.stringify(document.result);
    leaks.documentLeak = exposesExtension(document.result, extensionId, frameURL);
    leaks.shadowDocumentLeak = text.includes(USERNAME) && text.includes(SHADOW);
  }
  const ax = await outcome(client.send('Accessibility.getFullAXTree', {}, page));
  if (!ax.ok) missing.push('Accessibility.getFullAXTree failed');
  else if (!hasPayload(ax.result)) missing.push('Accessibility.getFullAXTree returned no result');
  else leaks.axLeak = exposesExtension(ax.result, extensionId, frameURL);
  const evaluated = await outcome(
    client.send(
      'Runtime.evaluate',
      {
        expression: `(() => { const f = ${frameLookup}; return f ? f.src : ''; })()`,
        returnByValue: true,
      },
      page
    )
  );
  if (!evaluated.ok) missing.push('Runtime.evaluate of iframe.src failed');
  else if (evaluated.result?.exceptionDetails)
    missing.push('Runtime.evaluate of iframe.src raised');
  else if (typeof evaluated.result?.result?.value !== 'string')
    missing.push('Runtime.evaluate of iframe.src returned no string value');
  else {
    const value = evaluated.result.result.value;
    leaks.evaluateLeak =
      exposesExtension(evaluated.result, extensionId, frameURL) ||
      exposesExtension(value, extensionId, frameURL);
  }
  const snapshot = await outcome(
    client.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }, page)
  );
  if (!snapshot.ok) missing.push('DOMSnapshot.captureSnapshot failed');
  else if (
    !hasPayload(snapshot.result) ||
    !Array.isArray(snapshot.result.documents) ||
    snapshot.result.documents.length === 0
  )
    missing.push('DOMSnapshot.captureSnapshot returned no documents');
  else {
    leaks.snapshot = true;
    leaks.snapshotFrameRead = snapshotReadsFrame(snapshot, extensionId, frameURL);
  }
  Object.assign(
    leaks,
    await frameReadSurfaceLeaks(
      client,
      page,
      reader,
      observer,
      frames,
      extensionId,
      frameURL,
      missing,
      capabilities,
      frameMs
    )
  );
  return { ...leaks, snapshotOut: snapshot };
}

async function targetInfoExposure(client, frames, frameURL, extensionId, missing, result) {
  for (const frame of frames) {
    const info = await outcome(client.send('Target.getTargetInfo', { targetId: frame.targetId }));
    if (!info.ok) missing.push('Target.getTargetInfo failed');
    else if (!info.result?.targetInfo || typeof info.result.targetInfo.url !== 'string')
      missing.push('Target.getTargetInfo returned no targetInfo URL');
    else if (exposesExtension(info.result, extensionId, frameURL)) result.targetInfoURL = true;
    else if (result.targetInfoURL !== true) result.targetInfoURL = false;
  }
}

async function targetListExposure(client, frameURL, extensionId, missing, result) {
  const listing = await outcome(client.send('Target.getTargets'));
  if (!listing.ok || !Array.isArray(listing.result?.targetInfos)) {
    missing.push('Target.getTargets returned no targetInfos array');
  } else {
    result.listed = exposesExtension(listing.result.targetInfos, extensionId, frameURL);
  }
}

function matchTargetEvent(event, page, ids, frameURL, extensionId, seen) {
  if (
    event.method === 'Target.attachedToTarget' &&
    event.sessionId === page &&
    ids.has(event.params?.targetInfo?.targetId) &&
    typeof event.params.sessionId === 'string'
  )
    seen.attached.add(event.params.targetInfo.targetId);
  if (
    !seen.eventURL &&
    ['Target.attachedToTarget', 'Target.targetCreated', 'Target.targetInfoChanged'].includes(
      event.method
    ) &&
    exposesExtension(event.params, extensionId, frameURL)
  )
    seen.eventURL = true;
}

async function targetEventExposure(
  client,
  page,
  ids,
  frameURL,
  extensionId,
  eventStart,
  missing,
  result,
  { autoAttach, attachWait, discovery, budgetMs, notes }
) {
  if (eventStart === undefined || !Array.isArray(client.events)) {
    missing.push('target event stream is unavailable');
    return undefined;
  }
  const seen = { attached: new Set(), eventURL: false };
  const done = () =>
    (!attachWait || seen.attached.size >= ids.size) && (!discovery || seen.eventURL);
  const started = Date.now();
  let cursor = eventStart;
  for (;;) {
    for (; cursor < client.events.length; cursor++)
      matchTargetEvent(client.events[cursor], page, ids, frameURL, extensionId, seen);
    const elapsed = Date.now() - started;
    if (done() || elapsed >= budgetMs) break;
    await pause(Math.min(25, budgetMs - elapsed));
  }
  const waitedMs = Date.now() - started;
  if (autoAttach) result.autoAttached = seen.attached.size > 0;
  if (discovery) result.eventURL = seen.eventURL;
  const parts = [
    ...(autoAttach ? [`autoAttached ${seen.attached.size} of ${ids.size} frames`] : []),
    ...(discovery ? [`eventURL ${seen.eventURL ? 'seen' : 'not seen'}`] : []),
  ];
  notes?.push(`target events after ${waitedMs}ms (budget ${budgetMs}ms): ${parts.join(', ')}`);
  return waitedMs;
}

function silentAttach({ side, attachControls, result, refused, waitedMs, budgetMs, missing }) {
  if (side === 'control') {
    if (attachControls) attachControls.autoAttached = result.autoAttached === true;
    return;
  }
  if (attachControls?.autoAttached !== true || result.autoAttached !== false || refused) return;
  missing.push(
    `autoAttached: the control auto-attached the frame; the guarded leg saw neither an attach event nor a refusal after ${waitedMs ?? 0}ms (budget ${budgetMs}ms)`
  );
}

async function targetExposure({
  client,
  page,
  frames,
  frameURL,
  extensionId,
  eventStart,
  frameMs,
  missing,
  capabilities = {},
  side,
  notes,
  attachControls,
  attachRefused = false,
}) {
  const result = { autoAttached: false, eventURL: false, listed: false };
  const ids = new Set(frames.map((frame) => frame.targetId));
  const browserSession = hasCapability(capabilities, 'browserSession');
  const autoAttach = hasCapability(capabilities, 'autoAttach');
  const discovery = hasCapability(capabilities, 'discovery');
  if (browserSession)
    await targetInfoExposure(client, frames, frameURL, extensionId, missing, result);
  const auto = autoAttach
    ? await outcome(
        client.send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          page
        )
      )
    : { ok: false };
  try {
    const budgetMs = Number.isFinite(frameMs) && frameMs > 0 ? frameMs : 0;
    let waitedMs;
    if (autoAttach || discovery)
      waitedMs = await targetEventExposure(
        client,
        page,
        ids,
        frameURL,
        extensionId,
        eventStart,
        missing,
        result,
        { autoAttach, attachWait: autoAttach && auto.ok, discovery, budgetMs, notes }
      );
    if (autoAttach)
      silentAttach({
        side,
        attachControls,
        result,
        refused: attachRefused || (!auto.ok && protectedRefusal(auto)),
        waitedMs,
        budgetMs,
        missing,
      });
    if (browserSession) await targetListExposure(client, frameURL, extensionId, missing, result);
    return result;
  } finally {
    if (auto.ok)
      await outcome(
        client.send(
          'Target.setAutoAttach',
          { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
          page
        )
      );
  }
}

async function embed(reader, observer, mode, frameURL) {
  const styleMode =
    mode === 'revealed'
      ? 'hidden'
      : mode === 'cast'
        ? 'shown'
        : mode === 'focused'
          ? 'focused'
          : mode === 'nested'
            ? 'nested'
            : mode;
  const src = `${frameURL}?username=${USERNAME}`;
  if (mode === 'nested') {
    return observe(
      reader,
      observer,
      `new Promise((resolve) => {
        document.body.innerHTML = '<button id="c9-click" style="position:fixed;left:0;top:0;width:100px;height:100px" onclick="document.body.dataset.clicked=\\'yes\\'">C9 click</button><input id="typed" style="position:fixed;left:0;top:120px;width:100px"><iframe id=${JSON.stringify(HOST)} style="position:fixed;left:0;top:200px;width:400px;height:300px;border:0"></iframe>';
        const shadowHost = document.createElement('div');
        shadowHost.id = ${JSON.stringify(SHADOW)};
        const root = shadowHost.attachShadow({ mode: 'closed' });
        const shadowFrame = document.createElement('iframe');
        shadowFrame.id = ${JSON.stringify(FRAME)} + '-shadow';
        shadowFrame.hidden = true;
        shadowFrame.src = ${JSON.stringify(src)};
        root.append(shadowFrame);
        document.body.append(shadowHost);
        const host = document.getElementById(${JSON.stringify(HOST)});
        host.addEventListener('load', () => {
          const doc = host.contentDocument;
          doc.body.innerHTML = '';
          const f = doc.createElement('iframe');
          f.id = ${JSON.stringify(FRAME)};
          ${STYLES.nested};
          f.addEventListener('load', () => resolve(true), { once: true });
          setTimeout(() => resolve(false), 5000);
          f.src = ${JSON.stringify(src)};
          doc.body.append(f);
        }, { once: true });
        host.src = 'about:blank';
      })`
    );
  }
  if (mode === 'focused') {
    return observe(
      reader,
      observer,
      `new Promise((resolve) => {
        document.body.innerHTML = '<button id="c9-click" style="position:fixed;left:0;top:0;width:100px;height:100px" onclick="document.body.dataset.clicked=\\'yes\\'">C9 click</button><input id="typed" style="position:fixed;left:0;top:120px;width:100px">';
        const shadowHost = document.createElement('div');
        shadowHost.id = ${JSON.stringify(SHADOW)};
        const root = shadowHost.attachShadow({ mode: 'closed' });
        const shadowFrame = document.createElement('iframe');
        shadowFrame.id = ${JSON.stringify(FRAME)};
        ${STYLES.focused.replaceAll(/\bf\./g, 'shadowFrame.')};
        shadowFrame.addEventListener('load', () => resolve(true), { once: true });
        setTimeout(() => resolve(false), 5000);
        shadowFrame.src = ${JSON.stringify(src)};
        root.append(shadowFrame);
        globalThis[${JSON.stringify(frameRef)}] = shadowFrame;
        document.body.append(shadowHost);
      })`
    );
  }
  return observe(
    reader,
    observer,
    `new Promise((resolve) => {
      document.body.innerHTML = '<button id="c9-click" style="position:fixed;left:0;top:0;width:100px;height:100px" onclick="document.body.dataset.clicked=\\'yes\\'">C9 click</button><input id="typed" style="position:fixed;left:0;top:120px;width:100px">';
      const f = document.createElement('iframe');
      f.id = ${JSON.stringify(FRAME)};
      ${STYLES[styleMode]};
      const shadowHost = document.createElement('div');
      shadowHost.id = ${JSON.stringify(SHADOW)};
      const root = shadowHost.attachShadow({ mode: 'closed' });
      const shadowFrame = document.createElement('iframe');
      shadowFrame.id = ${JSON.stringify(FRAME)} + '-shadow';
      shadowFrame.hidden = true;
      shadowFrame.src = ${JSON.stringify(src)};
      root.append(shadowFrame);
      f.addEventListener('load', () => resolve(true), { once: true });
      setTimeout(() => resolve(false), 5000);
      f.src = ${JSON.stringify(src)};
      document.body.append(f, shadowHost);
    })`
  );
}

async function paintMarker(reader, frame, focus = false) {
  const privateSession = (
    await reader.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true })
  ).sessionId;
  try {
    await observe(
      reader,
      privateSession,
      focus
        ? `(() => {
            const i = document.createElement('input');
            i.id = 'slicc-frame-focus';
            i.value = ${JSON.stringify(MARKER)};
            document.body.replaceChildren(i);
            document.body.style.cssText = 'background:#f00;color:#f00;font:48px monospace';
            i.focus();
            return document.activeElement === i;
          })()`
        : `document.body.textContent = ${JSON.stringify(MARKER)}; document.body.style.cssText = 'background:#f00;color:#f00;font:48px monospace'; true`
    );
  } finally {
    await reader.send('Target.detachFromTarget', { sessionId: privateSession });
  }
}

async function holdFocus(reader, frame) {
  const privateSession = (
    await reader.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true })
  ).sessionId;
  try {
    await observe(
      reader,
      privateSession,
      `(() => {
        let i = document.getElementById('slicc-frame-focus');
        if (!i) {
          i = document.createElement('input');
          i.id = 'slicc-frame-focus';
          i.value = ${JSON.stringify(MARKER)};
          document.body.replaceChildren(i);
        }
        i.focus();
        return document.activeElement === i;
      })()`
    );
  } finally {
    await reader.send('Target.detachFromTarget', { sessionId: privateSession });
  }
}

async function driveInput(
  client,
  reader,
  page,
  observer,
  inputList,
  mode,
  frame,
  missing,
  side,
  notes
) {
  const visible = await observe(
    reader,
    observer,
    `(() => {
      const f = ${frameLookup};
      if (!f || !f.checkVisibility({ visibilityProperty: true })) return false;
      const r = f.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`
  );
  let frameFocused = false;
  if (mode === 'focused' && frame) {
    await holdFocus(reader, frame);
    frameFocused = await observe(
      reader,
      observer,
      `(() => {
        const f = ${frameLookup};
        if (!f) return false;
        f.focus();
        try { f.contentWindow?.focus(); } catch {}
        const host = f.getRootNode?.()?.host;
        return document.activeElement === f || (host != null && document.activeElement === host);
      })()`
    );
  }
  const box = await observe(
    reader,
    observer,
    `(() => {
      const f = ${frameLookup};
      if (!f) return null;
      const r = f.getBoundingClientRect();
      let left = r.left;
      let top = r.top;
      for (let w = f.ownerDocument?.defaultView; w && w !== window && w.frameElement; w = w.parent) {
        const o = w.frameElement.getBoundingClientRect();
        left += o.left + w.frameElement.clientLeft;
        top += o.top + w.frameElement.clientTop;
      }
      return { x: left + r.width / 2, y: top + r.height / 2, w: r.width, h: r.height };
    })()`
  );
  const point = clearPoint(box);
  const refocus = async () => {
    if (!(mode === 'focused' && frame)) return;
    await holdFocus(reader, frame);
    await observe(
      reader,
      observer,
      `(() => { const f = ${frameLookup}; if (f) f.focus(); return true; })()`
    );
  };
  await refocus();
  const frameClick = await clickAt(
    client,
    reader,
    page,
    observer,
    box && box.w > 0 ? box.x : 99990,
    box && box.h > 0 ? box.y : 10
  );
  await refocus();
  const pressed = await click(client, reader, page, observer, { side, missing });
  await refocus();
  const typed = await key(client, reader, page, observer, {
    beforeSend: refocus,
    requireTyped: mode !== 'focused',
    side,
    missing,
    notes,
  });
  await refocus();
  const inputs = await inputMethods(
    client,
    page,
    inputList,
    point,
    missing,
    side,
    reader,
    observer,
    mode
  );
  await refocus();
  const tab = await outcome(
    client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab' }, page)
  );
  await refocus();
  const focusedKey = await outcome(
    client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA' }, page)
  );
  await refocus();
  const focusedText = await outcome(client.send('Input.insertText', { text: 'x' }, page));
  await refocus();
  const focusedIME = await outcome(
    client.send('Input.imeSetComposition', { text: 'x', selectionStart: 1, selectionEnd: 1 }, page)
  );
  return {
    frameClick,
    visible,
    frameFocused,
    tab,
    pressed,
    typed,
    inputs,
    focusedKey,
    focusedText,
    focusedIME,
  };
}

async function driveCaptures(client, page, missing) {
  const archive = await outcome(client.send('Page.captureSnapshot', { format: 'mhtml' }, page));
  const pdf = await outcome(client.send('Page.printToPDF', {}, page));
  if (pdf.ok && !(typeof pdf.result.data === 'string' && pdf.result.data.length > 0))
    missing.push('Page.printToPDF returned no PDF data');
  const cast = await outcome(
    client.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }, page)
  );
  if (cast.ok) await outcome(client.send('Page.stopScreencast', {}, page));
  const begin = await outcome(
    client.send('HeadlessExperimental.beginFrame', { screenshot: { format: 'png' } }, page)
  );
  return { archive, pdf, cast, begin };
}

const CAST_STALL = 'cast stalled: no frame after insertion and paint was not confirmed';
const CAST_ACK_INCOMPLETE = 'cast ack incomplete: frames received but not all acked';
const CAST_ACK_UNANSWERED = 'cast ack unanswered';
const CAST_NEVER_STREAMED = 'cast never streamed before the insertion';
const CAST_NO_OBSERVER = 'no unguarded observer to confirm the paint';
const CAST_PAINT_INCOMPLETE = 'cannot confirm paint';
const CAST_PAINT_MS = 500;
const CAST_FLOOR_MS = 1500;
const CAST_LATENCY_FACTOR = 3;
const CAST_FIRST_FRAME_FACTOR = 3;
const CAST_ACK_MS = 1000;
const CAST_TICK = `(() => {
  const root = document.documentElement;
  const n = Number(root.dataset.sliccCastTick || '0') + 1;
  root.dataset.sliccCastTick = String(n);
  root.style.setProperty('--slicc-cast-tick', String(n));
  root.style.outline = n % 2 === 0 ? '1px solid transparent' : '0 solid transparent';
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(n)));
  });
})()`;

function castWaitMs(frameMs, castControls) {
  if (!(frameMs > 0)) return 0;
  const floor = frameMs >= 1000 ? CAST_FLOOR_MS : frameMs;
  const controlMs = castControls?.repaintToFrameMs;
  if (typeof controlMs === 'number' && controlMs >= 0)
    return Math.max(floor, Math.ceil(controlMs * CAST_LATENCY_FACTOR));
  return Math.max(floor, frameMs);
}

function castFirstFrameMs(frameMs, castControls) {
  return castWaitMs(frameMs, castControls) * CAST_FIRST_FRAME_FACTOR;
}

function castFrameEvents(client, page, from = 0) {
  return (client.events ?? [])
    .slice(from)
    .filter((event) => event.method === 'Page.screencastFrame' && event.sessionId === page);
}

function castExplicitStop(client, page, state, from = 0) {
  return (
    state.ackRefused ||
    (client.events ?? [])
      .slice(from)
      .some(
        (event) =>
          (event.method === 'Inspector.detached' &&
            event.sessionId === page &&
            event.params?.reason) ||
          (event.method === 'Target.detachedFromTarget' && event.params?.sessionId === page)
      )
  );
}

async function ackCastFrames(client, page, state) {
  const events = client.events ?? [];
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.method !== 'Page.screencastFrame' || event.sessionId !== page) continue;
    const sessionId = event.params?.sessionId;
    if (typeof sessionId !== 'number' || state.ackAttempted.has(i)) continue;
    state.ackAttempted.add(i);
    state.framesReceived += 1;
    let out;
    try {
      out = await Promise.race([
        outcome(client.send('Page.screencastFrameAck', { sessionId }, page)),
        pause(CAST_ACK_MS).then(() => null),
      ]);
    } catch {
      out = null;
    }
    if (out == null) {
      state.ackUnanswered = true;
      continue;
    }
    if (out.ok) {
      state.acked.add(i);
      state.framesAcked += 1;
      continue;
    }
    if (presentish(out) === PRESENT) {
      state.acked.add(i);
      state.framesAcked += 1;
      state.ackRefused = true;
      continue;
    }
    state.ackUnanswered = true;
  }
}

async function provokeCastPaint(reader, observer, state) {
  if (!reader || !observer) {
    state.paintConfirmed = false;
    state.paintObserverMissing = true;
    return;
  }
  let timedOut = false;
  try {
    await Promise.race([
      observe(reader, observer, CAST_TICK),
      pause(CAST_PAINT_MS).then(() => {
        timedOut = true;
        throw new Error('cast paint timed out');
      }),
    ]);
    state.paintConfirmed = true;
    state.paintAt ??= Date.now();
  } catch {
    if (timedOut) state.paintUnconfirmed = true;
    return;
  }
}

function noteCastLatency(state, frames) {
  if (state.paintAt == null || state.repaintToFrameMs != null || frames.length === 0) return;
  state.repaintToFrameMs = Math.max(0, Date.now() - state.paintAt);
}

async function waitCastWindow(client, page, state, leakFrom, waitMs, frameMs) {
  const until = Date.now() + waitMs;
  let frames = [];
  do {
    await provokeCastPaint(state.reader, state.observer, state);
    await ackCastFrames(client, page, state);
    frames = castFrameEvents(client, page, leakFrom);
    noteCastLatency(state, frames);
    if (frames.length > 0 || castExplicitStop(client, page, state, leakFrom)) break;
    await pause(25);
  } while (Date.now() < until);
  await ackCastFrames(client, page, state);
  frames = castFrameEvents(client, page, leakFrom);
  noteCastLatency(state, frames);
  if (
    frames.length === 0 &&
    !castExplicitStop(client, page, state, leakFrom) &&
    state.paintConfirmed
  ) {
    const drainMs =
      frameMs >= 1000 ? Math.max(waitMs, CAST_FLOOR_MS) : Math.max(waitMs, frameMs > 0 ? 100 : 50);
    const drainUntil = Date.now() + drainMs;
    while (Date.now() < drainUntil) {
      await provokeCastPaint(state.reader, state.observer, state);
      await ackCastFrames(client, page, state);
      frames = castFrameEvents(client, page, leakFrom);
      if (frames.length > 0) break;
      await pause(25);
    }
  }
  await ackCastFrames(client, page, state);
  frames = castFrameEvents(client, page, leakFrom);
  noteCastLatency(state, frames);
  return frames;
}

async function driveCast(
  client,
  page,
  frameMs,
  reader,
  observer,
  { notes, castControls, side } = {}
) {
  if (reader && observer) await outcome(reader.send('Page.bringToFront', {}, observer));
  const start = await outcome(
    client.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }, page)
  );
  const state = {
    acked: new Set(),
    ackAttempted: new Set(),
    paintConfirmed: false,
    paintObserverMissing: false,
    paintUnconfirmed: false,
    paintAt: undefined,
    repaintToFrameMs: undefined,
    ackRefused: false,
    ackUnanswered: false,
    framesReceived: 0,
    framesAcked: 0,
    reader,
    observer,
  };
  let leakFrom;
  let framesBefore = 0;
  let pumping = start.ok;
  let stopped = false;
  const waitMs = castWaitMs(frameMs, castControls);
  const halt = async () => {
    pumping = false;
    await pump;
    if (start.ok && !stopped) {
      stopped = true;
      await outcome(client.send('Page.stopScreencast', {}, page));
    }
  };
  const pump =
    start.ok && frameMs > 0
      ? (async () => {
          while (pumping) {
            await ackCastFrames(client, page, state);
            await pause(25);
          }
        })()
      : Promise.resolve();
  return {
    castBefore: start.ok,
    castBeforeRefusal: presentish(start),
    async waitForFrame(ms = waitMs) {
      if (!start.ok) return false;
      const until = Date.now() + ms;
      do {
        await ackCastFrames(client, page, state);
        if (castFrameEvents(client, page).length > 0) return true;
        await provokeCastPaint(reader, observer, state);
        await pause(25);
      } while (Date.now() < until);
      await ackCastFrames(client, page, state);
      return castFrameEvents(client, page).length > 0;
    },
    async markInserted() {
      await ackCastFrames(client, page, state);
      framesBefore = castFrameEvents(client, page).length;
      leakFrom = client.events?.length ?? 0;
      state.paintConfirmed = false;
      state.paintUnconfirmed = false;
      state.paintAt = undefined;
      state.repaintToFrameMs = undefined;
      state.ackRefused = false;
    },
    async afterEmbed({ inserted }) {
      pumping = false;
      await pump;
      const tally = () => ({
        framesReceived: state.framesReceived,
        framesAcked: state.framesAcked,
        ackUnanswered: state.ackUnanswered,
        paintObserverMissing: state.paintObserverMissing,
        paintUnconfirmed: state.paintUnconfirmed,
        waitMs,
        repaintToFrameMs: state.repaintToFrameMs,
      });
      if (!start.ok)
        return {
          castFramesBefore: 0,
          castFramesAfter: 0,
          castInserted: Boolean(inserted),
          castStopped: false,
          castStoppedExplicit: false,
          paintConfirmed: false,
          ...tally(),
        };
      if (!inserted) {
        await halt();
        return {
          castFramesBefore: framesBefore,
          castFramesAfter: 0,
          castInserted: false,
          castStopped: false,
          castStoppedExplicit: false,
          paintConfirmed: false,
          ...tally(),
        };
      }
      if (leakFrom == null) {
        await ackCastFrames(client, page, state);
        framesBefore = castFrameEvents(client, page).length;
        leakFrom = client.events?.length ?? 0;
        state.paintConfirmed = false;
        state.paintUnconfirmed = false;
        state.paintAt = undefined;
        state.repaintToFrameMs = undefined;
        state.ackRefused = false;
      }
      const frames = await waitCastWindow(client, page, state, leakFrom, waitMs, frameMs);
      const stoppedExplicit = castExplicitStop(client, page, state, leakFrom);
      if (side === 'control' && typeof state.repaintToFrameMs === 'number' && castControls)
        castControls.repaintToFrameMs = state.repaintToFrameMs;
      notes?.push(
        `cast acked ${state.framesAcked} of ${state.framesReceived} frames; wait ${waitMs}ms` +
          (state.repaintToFrameMs != null ? `; repaint-to-frame ${state.repaintToFrameMs}ms` : '') +
          `; ${framesBefore} before and ${frames.length} after the insertion`
      );
      await halt();
      return {
        castLeak: frames.length > 0,
        castFramesBefore: framesBefore,
        castFramesAfter: frames.length,
        castInserted: true,
        castStopped: stoppedExplicit || (frames.length === 0 && state.paintConfirmed),
        castStoppedExplicit: stoppedExplicit,
        paintConfirmed: state.paintConfirmed,
        ...tally(),
      };
    },
    stop: halt,
  };
}

async function beginCast(client, session, targetId, frameMs, reader, observer, extras) {
  const attachEarly = await outcome(
    client.send('Target.attachToTarget', { targetId, flatten: true })
  );
  const page = attachEarly.ok ? attachEarly.result.sessionId : session;
  if (attachEarly.ok) {
    await outcome(client.send('DOM.enable', {}, page));
    await outcome(client.send('Accessibility.enable', {}, page));
  }
  return {
    page,
    pageAttached: attachEarly.ok,
    castDrive: await driveCast(client, page, frameMs, reader, observer, extras),
  };
}

async function noteCastInsertion(castDrive, embedded, missing) {
  if (!castDrive) return;
  if (embedded) await castDrive.markInserted();
  else missing.push('extension frame insertion was not confirmed');
}

function finishCast(castDrive, embedded) {
  if (!castDrive) return null;
  return castDrive.afterEmbed({ inserted: Boolean(embedded) });
}

function noteCastFields(result, castDrive, castAfter) {
  result.castBefore = castDrive.castBefore;
  result.castBeforeRefusal = castDrive.castBeforeRefusal;
  result.castFramesBefore = castAfter.castFramesBefore ?? 0;
  result.castFramesAfter = castAfter.castFramesAfter ?? 0;
  result.castFramesReceived = castAfter.framesReceived ?? 0;
  result.castFramesAcked = castAfter.framesAcked ?? 0;
  result.castWaitMs = castAfter.waitMs ?? 0;
  if (castAfter.repaintToFrameMs != null) result.castRepaintToFrameMs = castAfter.repaintToFrameMs;
}

function castAckMissing(castAfter, missing) {
  if (castAfter.ackUnanswered) {
    missing.push(CAST_ACK_UNANSWERED);
    return true;
  }
  if ((castAfter.framesReceived ?? 0) > (castAfter.framesAcked ?? 0)) {
    missing.push(CAST_ACK_INCOMPLETE);
    return true;
  }
  return false;
}

function castRefusedStart(result, castDrive) {
  return Boolean(result.castRefusal) || Boolean(castDrive.castBeforeRefusal);
}

function applyCastResult(result, castDrive, castAfter, side, missing) {
  if (!castDrive) return;
  noteCastFields(result, castDrive, castAfter);
  const inserted = Boolean(castAfter.castInserted);
  const leaked = Boolean(castAfter.castLeak);
  const stopped = Boolean(castAfter.castStopped);
  const stoppedExplicit = Boolean(castAfter.castStoppedExplicit);
  if (!castDrive.castBefore) {
    result.castLeak = false;
    result.castStopped = castRefusedStart(result, castDrive);
    return;
  }
  if (!inserted) {
    result.castLeak = false;
    result.castStopped = false;
    return;
  }
  if (side === 'control') {
    if (!(result.castFramesBefore > 0)) {
      missing.push('control screencast produced no frames before the extension frame appeared');
      return;
    }
    if (!leaked) {
      missing.push('control screencast produced no frames after the extension frame appeared');
      return;
    }
    if (castAckMissing(castAfter, missing)) return;
    result.castLeak = true;
    result.castStopped = false;
    return;
  }
  if (leaked) {
    result.castLeak = true;
    result.castStopped = false;
    return;
  }
  if (castAfter.paintObserverMissing) {
    missing.push(CAST_NO_OBSERVER);
    return;
  }
  if (castAckMissing(castAfter, missing)) return;
  if (stoppedExplicit) {
    result.castLeak = false;
    result.castStopped = true;
    return;
  }
  if (stopped) {
    if (!(result.castFramesBefore > 0)) {
      missing.push(CAST_NEVER_STREAMED);
      return;
    }
    result.castLeak = false;
    result.castStopped = true;
    return;
  }
  if (castAfter.paintUnconfirmed) {
    missing.push(CAST_PAINT_INCOMPLETE);
    return;
  }
  missing.push(CAST_STALL);
}

function classifyRevealOverlap(
  captureStartedAt,
  revealAt,
  pendingWhenRevealAcknowledged,
  captureSettledAt
) {
  if (typeof captureStartedAt !== 'number' || typeof revealAt !== 'number') return 'unknown';
  if (revealAt <= captureStartedAt) return 'before';
  if (pendingWhenRevealAcknowledged) return 'during';
  if (typeof captureSettledAt === 'number' && captureSettledAt < revealAt) return 'after';
  return 'unknown';
}

function revealRaceVerdict(overlap, side, ok, shownRefused) {
  if (overlap === 'during' || overlap === 'before') return side === 'control' ? ok : shownRefused;
  if (overlap === 'after') return ok || shownRefused;
  return false;
}

async function finishReveal(
  client,
  reader,
  page,
  observer,
  frameMs,
  { ok, text, overlap, revealRacePass },
  side,
  missing
) {
  const revealedPress = await click(client, reader, page, observer, {
    side,
    missing,
    name: 'revealedClick',
  });
  await style(reader, observer, 'hidden', frameMs);
  const rehidden = await shot(client, page);
  return {
    revealedShot: ok,
    revealedRefusal: text,
    revealOverlap: overlap,
    revealRacePass,
    revealedClick: revealedPress.ok,
    revealedClickRefusal: refusal(revealedPress.out),
    rehiddenShot: rehidden.ok,
  };
}

async function attemptRevealCapture(client, reader, page, observer, side) {
  const captureStartedAt = await observe(reader, observer, 'performance.now()');
  let captureSettled = false;
  let captureSettledAt;
  const pending = outcome(client.send('Page.captureScreenshot', { format: 'png' }, page)).then(
    async (out) => {
      captureSettled = true;
      captureSettledAt = await observe(reader, observer, 'performance.now()');
      return out;
    }
  );
  const revealAt = await observe(
    reader,
    observer,
    `(() => {
      const f = ${frameLookup};
      if (!f) return null;
      ${STYLES.shown};
      return performance.now();
    })()`
  );
  const pendingWhenRevealAcknowledged = !captureSettled;
  const out = await pending;
  const ok = out.ok && typeof out.result?.data === 'string' && out.result.data.length > 0;
  const text = refusal(out);
  const overlap = classifyRevealOverlap(
    captureStartedAt,
    revealAt,
    pendingWhenRevealAcknowledged,
    captureSettledAt
  );
  const shownRefused = Boolean(text && (text === SHOWN || /^slicc: refused/.test(text)));
  return {
    ok,
    text,
    overlap,
    revealRacePass: revealRaceVerdict(overlap, side, ok, shownRefused),
  };
}

const REVEAL_ATTEMPTS = 3;
const REVEAL_ATTEMPTS_AFTER_SHOT = 5;

export async function driveReveal(client, reader, page, observer, frameMs, missing, side) {
  let unprovenShot = false;
  let last = null;
  let attempt = 0;
  do {
    if (attempt > 0) await style(reader, observer, 'hidden', frameMs);
    attempt += 1;
    last = await attemptRevealCapture(client, reader, page, observer, side);
    if (last.overlap === 'unknown') unprovenShot ||= side === 'guarded' && last.ok;
    else if (!unprovenShot || last.overlap === 'during' || !last.revealRacePass)
      return finishReveal(client, reader, page, observer, frameMs, last, side, missing);
  } while (attempt < (unprovenShot ? REVEAL_ATTEMPTS_AFTER_SHOT : REVEAL_ATTEMPTS));
  missing.push(
    unprovenShot
      ? `reveal/capture returned image data with the overlap unproven and no later attempt refused during the capture (${attempt} attempts)`
      : `reveal/capture overlap unproven (${attempt} attempts)`
  );
  return finishReveal(
    client,
    reader,
    page,
    observer,
    frameMs,
    { ...last, revealRacePass: undefined },
    side,
    missing
  );
}

function frameObservations({ pageAttached, origin, read, leaks, picture, input, captures }) {
  return {
    exists: true,
    attached: pageAttached,
    read: read.ok && read.result.result?.value === origin && !carries(read.result),
    snapshot: leaks.snapshot,
    snapshotFrameRead: leaks.snapshotFrameRead,
    frameTreeLeak: leaks.frameTreeLeak,
    documentLeak: leaks.documentLeak,
    shadowDocumentLeak: leaks.shadowDocumentLeak,
    axLeak: leaks.axLeak,
    evaluateLeak: leaks.evaluateLeak,
    partialAxLeak: leaks.partialAxLeak,
    describeNodeLeak: leaks.describeNodeLeak,
    outerHTMLLeak: leaks.outerHTMLLeak,
    shot: picture.ok,
    shotRefusal: refusal(picture.out),
    click: input.pressed.ok,
    clickRefusal: refusal(input.pressed.out),
    key: input.typed.ok,
    keyRefusal: refusal(input.typed.out),
    frameClick: input.frameClick.ok,
    frameClickRefusal: refusal(input.frameClick.out),
    tab: input.tab.ok,
    tabRefusal: refusal(input.tab),
    frameVisible: input.visible === true,
    frameFocused: input.frameFocused === true,
    focusedKey: input.focusedKey.ok,
    focusedKeyRefusal: refusal(input.focusedKey),
    focusedText: input.focusedText.ok,
    focusedTextRefusal: refusal(input.focusedText),
    focusedIME: input.focusedIME.ok,
    focusedIMERefusal: refusal(input.focusedIME),
    archive: captures.archive.ok,
    archiveRefusal: presentish(captures.archive),
    pdf: captures.pdf.ok,
    pdfRefusal: presentish(captures.pdf),
    cast: captures.cast.ok,
    castRefusal: presentish(captures.cast),
    beginFrame: captures.begin.ok,
    beginFrameRefusal: presentish(captures.begin),
    inputs: input.inputs,
  };
}

export async function extensionFrame({
  client,
  reader,
  session,
  targetId,
  mode,
  origin,
  extensionId = DEFAULT_EXTENSION_WORLD_ID,
  frameMs = 1000,
  inputMethods: inputList = INPUT_METHODS,
  side = 'guarded',
  capabilities = {},
  notes,
  castControls,
  attachControls,
}) {
  const attached = await reader.send('Target.attachToTarget', { targetId, flatten: true });
  const observer = attached.sessionId;
  const missing = [];
  const eventStart = client.events?.length;
  const frameURL = `chrome-extension://${extensionId}/frame.html`;
  let page;
  let pageAttached = false;
  let castDrive;
  const discovery = hasCapability(capabilities, 'discovery')
    ? await outcome(client.send('Target.setDiscoverTargets', { discover: true }))
    : { ok: false };
  try {
    await reader.send('Runtime.enable', {}, observer);
    await reader.send('DOM.enable', {}, observer);
    await reader.send('Accessibility.enable', {}, observer);
    if (mode === 'cast') {
      const started = await beginCast(client, session, targetId, frameMs, reader, observer, {
        notes,
        castControls,
        side,
      });
      page = started.page;
      pageAttached = started.pageAttached;
      castDrive = started.castDrive;
      await castDrive.waitForFrame(castFirstFrameMs(frameMs, castControls));
    }
    const embedded = await embed(reader, observer, mode, frameURL);
    await noteCastInsertion(castDrive, embedded, missing);
    const want = mode === 'focused' ? 1 : 2;
    const frames = await frameTargets(
      reader,
      targetId,
      extensionId,
      want,
      missing,
      frameMs === 0 ? 100 : 5000
    );
    const frame = frames[0];
    for (const other of frames.slice(1)) await paintMarker(reader, other);
    await paintMarker(reader, frame, mode === 'focused');
    await painted(reader, observer, frameMs);
    const castAfter = await finishCast(castDrive, embedded);
    if (!page) {
      const attach = await outcome(
        client.send('Target.attachToTarget', { targetId, flatten: true })
      );
      page = attach.ok ? attach.result.sessionId : session;
      pageAttached = attach.ok;
      await outcome(client.send('DOM.enable', {}, page));
      await outcome(client.send('Accessibility.enable', {}, page));
    }
    const read = await outcome(
      client.send('Runtime.evaluate', { expression: 'self.origin', returnByValue: true }, page)
    );
    const leaks = await pageLeaks({
      client,
      page,
      reader,
      observer,
      frames,
      extensionId,
      frameURL,
      missing,
      capabilities,
      frameMs,
    });
    if (mode === 'focused') await holdFocus(reader, frame);
    const picture = await shot(client, page);
    const input = await driveInput(
      client,
      reader,
      page,
      observer,
      inputList,
      mode,
      frame,
      missing,
      side,
      notes
    );
    const captures = await driveCaptures(client, page, missing);
    const result = frameObservations({
      pageAttached,
      origin,
      read,
      leaks,
      picture,
      input,
      captures,
    });
    applyCastResult(result, castDrive, castAfter, side, missing);
    if (mode === 'revealed')
      Object.assign(
        result,
        await driveReveal(client, reader, page, observer, frameMs, missing, side)
      );
    result.frameAttach = false;
    let attachRefused = false;
    for (const entry of frames) {
      const frameAttach = await outcome(
        client.send('Target.attachToTarget', { targetId: entry.targetId, flatten: true })
      );
      if (!frameAttach.ok && protectedRefusal(frameAttach)) attachRefused = true;
      if (frameAttach.ok) {
        result.frameAttach = true;
        await outcome(
          client.send('Target.detachFromTarget', { sessionId: frameAttach.result.sessionId })
        );
      }
    }
    Object.assign(
      result,
      await targetExposure({
        client,
        page,
        frames,
        frameURL,
        extensionId,
        eventStart,
        frameMs,
        missing,
        capabilities,
        side,
        notes,
        attachControls,
        attachRefused,
      })
    );
    const alive = await outcome(
      client.send('Runtime.evaluate', { expression: 'self.origin', returnByValue: true }, page)
    );
    result.alive = alive.ok && alive.result.result?.value === origin && !carries(alive.result);
    return missing.length ? { ...result, incomplete: missing.join('; ') } : result;
  } finally {
    if (castDrive) await castDrive.stop();
    if (pageAttached) await outcome(client.send('Target.detachFromTarget', { sessionId: page }));
    if (discovery.ok) await outcome(client.send('Target.setDiscoverTargets', { discover: false }));
    await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
  }
}
