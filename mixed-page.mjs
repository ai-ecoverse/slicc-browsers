import { outcome, waitFor } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const q = JSON.stringify;
const refused = (out) => !out.ok && /^slicc: refused/.test(out.error?.message ?? '');

async function value(client, session, expression, contextId) {
  const r = await client.send(
    'Runtime.evaluate',
    { expression, contextId, awaitPromise: true, returnByValue: true },
    session
  );
  check(
    !r.exceptionDetails && Object.hasOwn(r.result ?? {}, 'value'),
    'observer evaluation not measured'
  );
  return r.result.value;
}

export async function inspectMixedImage(data, box, viewport, reference, expectedSize) {
  const image = new Image();
  image.src = `data:image/png;base64,${data}`;
  await image.decode();
  if (
    expectedSize &&
    (Math.abs(image.width - expectedSize.width) > 1 ||
      Math.abs(image.height - expectedSize.height) > 1)
  )
    return {};
  const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data: pixels } = ctx.getImageData(0, 0, image.width, image.height);
  let original;
  if (reference) {
    const ref = new Image();
    ref.src = `data:image/png;base64,${reference}`;
    await ref.decode();
    if (ref.width !== image.width || ref.height !== image.height) return {};
    ctx.drawImage(ref, 0, 0);
    original = ctx.getImageData(0, 0, image.width, image.height).data;
  }
  const sx = image.width / viewport.width,
    sy = image.height / viewport.height;
  if (
    !(
      sx > 0 &&
      sy > 0 &&
      Math.abs(sx - sy) < 0.01 &&
      box.x > 0 &&
      box.y > 0 &&
      box.x + box.width < viewport.width &&
      box.y + box.height < viewport.height
    )
  )
    return {};
  let inside = 0,
    outside = 0,
    marked = 0,
    blanks = 0,
    background = 0,
    leaked = 0,
    changedOutside = 0;
  const left = box.x * sx,
    top = box.y * sy,
    right = (box.x + box.width) * sx,
    bottom = (box.y + box.height) * sy;
  const inner = (x, y) =>
    x >= Math.ceil(left) + 1 &&
    x < Math.floor(right) - 1 &&
    y >= Math.ceil(top) + 1 &&
    y < Math.floor(bottom) - 1;
  const outer = (x, y) =>
    x < Math.floor(left) || x >= Math.ceil(right) || y < Math.floor(top) || y >= Math.ceil(bottom);
  for (let n = 0; n < pixels.length / 4; n++) {
    const x = n % image.width,
      y = Math.floor(n / image.width),
      i = 4 * n,
      r = pixels[i],
      g = pixels[i + 1],
      b = pixels[i + 2];
    const magenta = r > 235 && g < 25 && b > 235;
    if (original && outer(x, y))
      changedOutside += Number([0, 1, 2, 3].some((k) => original[i + k] !== pixels[i + k]));
    if (inner(x, y)) {
      inside++;
      marked += Number(magenta);
      blanks += Number(Math.max(r, g, b) - Math.min(r, g, b) < 8);
    } else if (outer(x, y)) {
      outside++;
      background += Number(r < 25 && g > 220 && b > 220);
    }
    leaked += Number(magenta);
  }
  return {
    visible: inside > 0 && marked === inside,
    blank: inside > 0 && leaked === 0 && blanks === inside,
    rest: outside > 0 && background === outside && !changedOutside,
  };
}

async function nextCast(client, session, start, budget) {
  let event;
  await waitFor(() => {
    const error = client.events
      .slice(start)
      .find((e) => e.sessionId === session && e.method === 'Slicc.probeIncomplete');
    check(!error, error?.params.reason);
    event = client.events
      .slice(start)
      .find((e) => e.sessionId === session && e.method === 'Page.screencastFrame');
    return Boolean(event);
  }, budget);
  check(
    typeof event?.params?.data === 'string' &&
      event.params.data.length > 0 &&
      Number.isInteger(event.params.sessionId),
    'no measurable screencast frame'
  );
  await client.send('Page.screencastFrameAck', { sessionId: event.params.sessionId }, session);
  return event.params.data;
}

async function capture(client, session, mode, budget, repaint, params) {
  if (mode.startsWith('screencast')) {
    const start = client.events.length;
    await client.send(
      'Page.startScreencast',
      { format: 'png', everyNthFrame: 1, ...params },
      session
    );
    try {
      await repaint();
      return await nextCast(client, session, start, budget);
    } finally {
      await client.send('Page.stopScreencast', {}, session);
    }
  }
  const r = await client.send(
    'Page.captureScreenshot',
    { format: 'png', fromSurface: true, ...params },
    session
  );
  check(typeof r.data === 'string' && r.data.length > 0, 'empty screenshot');
  return r.data;
}

async function pdf(client, session, layout) {
  const out = await outcome(client.send('Page.printToPDF', {}, session));
  if (refused(out)) return { pdf: false, pdfRefused: true };
  check(out.ok, 'PDF neither returned nor refused');
  const bytes = atob(out.result.data ?? '');
  check(bytes.startsWith('%PDF-') && bytes.trimEnd().endsWith('%%EOF'), 'invalid PDF');
  const links = [layout.topLink, layout.childLink].map(
    (href) =>
      bytes.includes('(' + href + ')') ||
      bytes
        .toLowerCase()
        .includes(
          '<' +
            Array.from(href, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') +
            '>'
        )
  );
  return { pdf: links.every(Boolean), pdfRefused: false };
}

async function place(reader, session, { top, childURL, topURL, budget, remote, detach, targetId }) {
  const loaded = await reader.send('Page.navigate', { url: topURL }, session);
  check(loaded.loaderId && !loaded.errorText, 'ordinary page navigation failed');
  let frame,
    childSession = session;
  await waitFor(async () => {
    const { frameTree } = await reader.send('Page.getFrameTree', {}, session);
    if (
      frameTree.frame?.url !== topURL ||
      frameTree.frame.loaderId !== loaded.loaderId ||
      frameTree.frame.securityOrigin !== top
    )
      return false;
    if (remote) {
      const { targetInfos } = await reader.send('Target.getTargets', {});
      const info = targetInfos.find(
        (t) =>
          t.type === 'iframe' &&
          (t.parentFrameId === frameTree.frame.id || t.parentId === targetId) &&
          t.url === childURL
      );
      if (!info) return false;
      const { sessionId } = await reader.send('Target.attachToTarget', {
        targetId: info.targetId,
        flatten: true,
      });
      detach.push(sessionId);
      const { frameTree: child } = await reader.send('Page.getFrameTree', {}, sessionId);
      if (
        child.frame.id !== info.targetId ||
        child.frame.url !== childURL ||
        !child.frame.loaderId ||
        child.frame.securityOrigin !== new URL(childURL).origin
      )
        return false;
      const owner = await reader.send('DOM.getFrameOwner', { frameId: child.frame.id }, session);
      check(owner.backendNodeId, 'OOPIF is not bound to top');
      frame = child.frame;
      childSession = sessionId;
      return true;
    }
    frame = frameTree.childFrames?.find(
      (n) =>
        n.frame.url === childURL &&
        n.frame.securityOrigin === new URL(childURL).origin &&
        n.frame.loaderId
    )?.frame;
    return Boolean(frame);
  }, budget);
  check(frame, 'fixture child not committed');
  const { executionContextId } = await reader.send(
    'Page.createIsolatedWorld',
    { frameId: frame.id },
    childSession
  );
  check(Number.isInteger(executionContextId), 'observer has no child context');
  const paint = `new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))`;
  await value(
    reader,
    childSession,
    `document.documentElement.style.background='#ff00ff';document.body.replaceChildren();${paint}`,
    executionContextId
  );
  await value(
    reader,
    session,
    `document.documentElement.style.cssText='background:#00ffff;overflow:hidden';const f=document.querySelector('iframe');f.style.cssText='position:fixed;inset:32px auto auto 32px;width:96px;height:64px;border:0';for(const other of [...document.body.children])if(other!==f)other.remove();${paint}`
  );
  const geometry = await value(
    reader,
    session,
    `(()=>{const {x,y,width,height}=document.querySelector('iframe').getBoundingClientRect();return {box:{x,y,width,height},viewport:{width:innerWidth,height:innerHeight},dpr:devicePixelRatio}})()`
  );
  return { ...geometry, executionContextId, frameId: frame.id, loaderId: frame.loaderId };
}

async function input(client, reader, session, observer, layout) {
  const { box, executionContextId } = layout;
  const mouse = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      const out = await outcome(
        client.send(
          'Input.dispatchMouseEvent',
          { type, x, y, button: 'left', clickCount: 1 },
          session
        )
      );
      if (!out.ok) {
        check(refused(out), 'unanswered mouse input');
        return false;
      }
    }
    return true;
  };
  const key = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      const out = await outcome(
        client.send(
          'Input.dispatchKeyEvent',
          { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 },
          session
        )
      );
      if (!out.ok) {
        check(refused(out), 'unanswered key input');
        return false;
      }
    }
    return true;
  };
  for (const ctx of [undefined, executionContextId])
    await value(
      reader,
      observer,
      `document.body.tabIndex=0;document.body.dataset.clicks='0';document.body.dataset.keys='0';document.addEventListener('mousedown',()=>document.body.dataset.clicks=String(+document.body.dataset.clicks+1));document.addEventListener('keydown',()=>document.body.dataset.keys=String(+document.body.dataset.keys+1));true`,
      ctx
    );
  await value(reader, observer, 'document.body.focus();document.activeElement===document.body');
  const outerMouse = await mouse(5, 5);
  await value(reader, observer, 'document.body.focus();true');
  const outerKey = await key();
  const childMouse = await mouse(box.x + box.width / 2, box.y + box.height / 2);
  await value(reader, observer, 'document.querySelector("iframe").focus();true');
  await value(reader, observer, 'document.body.focus();true', executionContextId);
  check(
    await value(reader, observer, 'document.activeElement===document.querySelector("iframe")'),
    'child focus not established'
  );
  const childKey = await key();
  const counts = '({mouse:+document.body.dataset.clicks,key:+document.body.dataset.keys})';
  const outer = await value(reader, observer, counts),
    inner = await value(reader, observer, counts, executionContextId);
  return {
    ordinaryInput: outerMouse && outerKey && outer.mouse === 1 && outer.key === 1,
    childInput: childMouse && childKey && inner.mouse === 1 && inner.key === 1,
    childRefused: !childMouse && !childKey && inner.mouse === 0 && inner.key === 0,
  };
}

const isPause = (e) => ['Fetch.requestPaused', 'Fetch.authRequired'].includes(e.method);
const childPause = (e, session, url, frameId) =>
  e.sessionId === session &&
  isPause(e) &&
  (e.params?.request?.url === url || e.params?.frameId === frameId);

function answerPause(client, session, ev) {
  const params = { requestId: ev.params.requestId };
  return ev.method === 'Fetch.authRequired'
    ? client.send(
        'Fetch.continueWithAuth',
        {
          ...params,
          authChallengeResponse: { response: 'ProvideCredentials', username: 'u', password: 'p' },
        },
        session
      )
    : client.send('Fetch.continueRequest', params, session);
}

async function fetchOwners(
  client,
  reader,
  session,
  observer,
  layout,
  { top, tag, budget },
  auth,
  navigate
) {
  const method = auth ? 'Fetch.authRequired' : 'Fetch.requestPaused';
  const prefix = auth ? '/auth/mixed-' : '/data?n=mixed-';
  const names = ['ordinary', 'frame', 'barrier'];
  const urls = names.map(
    (n) => top + prefix + n + '-' + encodeURIComponent(tag) + (auth ? '/challenge' : '')
  );
  let frameTree;
  await reader.send('Network.enable', {}, observer);
  const networkStart = reader.events.length;
  const run = async (i, child) => {
    const cursor = client.events.length;
    const answered = new Set();
    let seen = false,
      leak = false;
    const matches = (ev) =>
      child
        ? childPause(ev, session, urls[i], layout.frameId)
        : ev.sessionId === session && isPause(ev) && ev.params?.request?.url === urls[i];
    const launch = `(()=>{globalThis.__mixedFetchDone=null; fetch(${q(urls[i])},{credentials:'include',cache:'no-store'}).then(r=>r.text()).then(s=>globalThis.__mixedFetchDone=s,()=>globalThis.__mixedFetchDone='failed');return true})()`;
    const ctx = child ? layout.executionContextId : undefined;
    await value(reader, observer, launch, ctx);
    const done = await waitFor(async () => {
      for (const ev of client.events.slice(cursor)) {
        if (answered.has(ev) || !matches(ev)) continue;
        answered.add(ev);
        if (ev.method === method) {
          seen = true;
          if (!child)
            check(
              ev.params.frameId === frameTree.frame.id,
              'ordinary pause attributed to wrong frame'
            );
        }
        if (child && (ev.params.frameId !== layout.frameId || ev.params.request?.url !== urls[i])) {
          leak = true;
          return true;
        }
        await answerPause(client, session, ev);
      }
      return (await value(reader, observer, 'globalThis.__mixedFetchDone', ctx)) !== null;
    }, budget);
    if (leak) return { leak: true, seen: true };
    check(done, 'fixture fetch never settled');
    return { seen, body: await value(reader, observer, 'globalThis.__mixedFetchDone', ctx) };
  };
  await client.send('Network.enable', {}, session);
  await client.send(
    'Fetch.enable',
    {
      patterns: urls.map((urlPattern) => ({
        urlPattern: urlPattern.replace('?', '*'),
        requestStage: 'Request',
      })),
      handleAuthRequests: auth,
    },
    session
  );
  try {
    if (navigate) layout = await navigate();
    ({ frameTree } = await reader.send('Page.getFrameTree', {}, observer));
    const start = client.events.length;
    const body = (i) => (auth ? 'authed' : 'real-' + new URL(urls[i]).searchParams.get('n'));
    const ordinary = await run(0, false);
    check(ordinary.seen && ordinary.body === body(0), 'missing ordinary pause');
    const framed = await run(1, true);
    if (framed.leak)
      return { live: true, ordinaryPause: true, childPause: true, private: false, leak: true };
    const barrier = await run(2, false);
    check(
      ordinary.seen && ordinary.body === body(0) && barrier.seen && barrier.body === body(2),
      'missing ordinary pause, continuation or barrier'
    );
    const hidden = client.events
      .slice(start)
      .some((e) => childPause(e, session, urls[1], layout.frameId));
    const issued = reader.events
      .slice(networkStart)
      .find(
        (ev) =>
          ev.sessionId === observer &&
          ev.method === 'Network.requestWillBeSent' &&
          ev.params?.request?.url === urls[1] &&
          ev.params.frameId === layout.frameId
      );
    check(issued?.params.requestId, 'observer did not see the child request');
    if (framed.body === 'failed')
      check(
        await waitFor(
          () =>
            reader.events
              .slice(networkStart)
              .some(
                (ev) =>
                  ev.sessionId === observer &&
                  ev.method === 'Network.loadingFailed' &&
                  ev.params?.requestId === issued.params.requestId
              ),
          budget
        ),
        'no terminal failure for child request'
      );
    check(
      framed.body === body(1) ||
        (auth && ['failed', 'unauthorized'].includes(framed.body)) ||
        (!auth && framed.body === 'failed'),
      'unconfirmed child fetch settlement'
    );
    return {
      live: true,
      ordinaryPause: true,
      childPause: framed.seen,
      private: !hidden,
      failed: framed.body === 'failed',
    };
  } finally {
    await client.send('Fetch.disable', {}, session);
  }
}

const screenshotClip = { x: 16, y: 12, width: 144, height: 96, scale: 1.5 };

export function captureGeometry(mode, { box, viewport, dpr, visual }) {
  if (mode.startsWith('screenshot-pinch-')) {
    const fromSurface = mode === 'screenshot-pinch-surface';
    const factor = fromSurface ? dpr : 1;
    return {
      params: { fromSurface },
      box: { ...box, x: box.x - visual.offsetX, y: box.y - visual.offsetY },
      viewport: { width: visual.clientWidth, height: visual.clientHeight },
      size: { width: viewport.width * factor, height: viewport.height * factor },
    };
  }
  if (mode === 'screenshot-clip') {
    const clip = { ...screenshotClip };
    return {
      params: { clip, captureBeyondViewport: true },
      box: { ...box, x: box.x - clip.x, y: box.y - clip.y },
      viewport: clip,
      size: { width: clip.width * clip.scale * dpr, height: clip.height * clip.scale * dpr },
    };
  }
  if (mode === 'screencast-scaled') {
    const maxWidth = 240,
      maxHeight = 144,
      scale = Math.min(maxWidth / viewport.width, maxHeight / viewport.height, dpr);
    check(scale > 0 && scale < 1, 'screencast was not downscaled');
    return {
      params: { maxWidth, maxHeight },
      box,
      viewport,
      size: {
        width: Math.round(viewport.width * scale),
        height: Math.round(viewport.height * scale),
      },
    };
  }
  return {
    box,
    viewport,
    params: {},
    size:
      mode === 'screenshot-hidpi'
        ? { width: viewport.width * dpr, height: viewport.height * dpr }
        : undefined,
  };
}

export function networkBarrierReceipt(client, session, url, budget) {
  const matches = (ev) =>
    ev?.sessionId === session &&
    ev.method === 'Network.responseReceived' &&
    ev.params?.response?.url === url;
  const start = client.events.length;
  if (!client.waitEvent) return waitFor(() => client.events.slice(start).some(matches), budget);
  const prior = new Set(client.events.filter(matches));
  const fresh = (ev) => matches(ev) && !prior.has(ev);
  return outcome(client.waitEvent(fresh, budget)).then((r) => r.ok && fresh(r.result));
}

const barrierMethods = [
  ['Network.requestWillBeSent', 'request'],
  ['Network.responseReceived', 'response'],
];

function barrierEvent(ev, method, field, url) {
  return ev.method === method && ev.params?.[field]?.url === url;
}

async function childBarrierWitness(client, probe, reader, observer, child, top, tag, budget) {
  const marker = 'child-barrier-' + tag,
    url = top + '/data?n=' + encodeURIComponent(marker);
  const rawStart = reader.events.length,
    start = client.events.length;
  const body = await value(
    reader,
    observer,
    'fetch(' + q(url) + ',{cache:"no-store"}).then(r=>r.text())',
    child.executionContextId
  );
  check(body === 'real-' + marker, 'child network barrier fetch failed');
  const pair = () =>
    barrierMethods.map(([method, field]) =>
      reader.events
        .slice(rawStart)
        .find(
          (ev) =>
            ev.sessionId === observer &&
            ev.params?.frameId === child.frameId &&
            barrierEvent(ev, method, field, url)
        )
    );
  check(
    await waitFor(() => pair().every(Boolean), budget),
    'child barrier has no observed request and response'
  );
  const [request, response] = pair();
  check(
    request.params.requestId &&
      request.params.requestId === response.params.requestId &&
      request.params.loaderId === child.loaderId &&
      request.params.loaderId === response.params.loaderId,
    'child barrier frame or request changed'
  );
  return () =>
    Object.fromEntries(
      barrierMethods.map(([method, field]) => [
        'child' + (field === 'request' ? 'Request' : 'Response'),
        client.events
          .slice(start)
          .some(
            (ev) =>
              ev.sessionId === probe &&
              ev.method === method &&
              (barrierEvent(ev, method, field, url) ||
                ev.params?.requestId === request.params.requestId ||
                ev.params?.frameId === child.frameId)
          ),
      ])
    );
}

async function preattachSocket({
  client,
  reader,
  observer,
  targetId,
  top,
  tag,
  budget,
  protectedFrame,
  childBarrier,
}) {
  const marker = 'ordinary-' + tag,
    barrier = 'barrier-' + tag;
  await reader.send('Network.enable', {}, observer);
  const rawStart = reader.events.length;
  const initial = (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame;
  check(
    initial.securityOrigin === top && initial.loaderId,
    'missing ordinary page before socket attach'
  );
  const ready = await value(
    reader,
    observer,
    `(async()=>{const socket=new WebSocket(${q(top.replace(/^http/, 'ws') + '/mixed-socket')});globalThis.__mixedSocket=socket;await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject});return socket.readyState===WebSocket.OPEN})()`
  );
  check(ready, 'fixture WebSocket never opened');
  const attachStart = client.events.length;
  const attached = await client.send('Target.attachToTarget', { targetId, flatten: true });
  const probe = attached.sessionId;
  check(probe, 'missing post-socket session');
  try {
    const start = client.events.length;
    await client.send('Page.enable', {}, probe);
    await client.send('Network.enable', {}, probe);
    const echoed = await value(
      reader,
      observer,
      `(async()=>{const socket=globalThis.__mixedSocket;const echo=new Promise(r=>socket.addEventListener('message',e=>r(e.data),{once:true}));socket.send(${q(marker)});return await echo})()`
    );
    check(echoed === marker, 'ordinary page did not receive the echo');
    const childResults =
      childBarrier &&
      (await childBarrierWitness(client, probe, reader, observer, childBarrier, top, tag, budget));
    const url = top + '/data?n=' + encodeURIComponent(barrier);
    const receipt = networkBarrierReceipt(client, probe, url, budget);
    const body = await value(
      reader,
      observer,
      `fetch(${q(url)},{cache:'no-store'}).then(r=>r.text())`
    );
    check(body === 'real-' + barrier, 'ordinary network barrier failed');
    check(await receipt, 'ordinary client network barrier missing');
    const observed = reader.events.slice(rawStart).filter((e) => e.sessionId === observer);
    const rawId = observed.find(
      (e) =>
        e.method === 'Network.webSocketCreated' &&
        e.params.url === top.replace(/^http/, 'ws') + '/mixed-socket'
    )?.params.requestId;
    check(
      rawId &&
        ['Received', 'Sent'].every((dir) =>
          observed.some(
            (ev) =>
              ev.method === 'Network.webSocketFrame' + dir &&
              ev.params.requestId === rawId &&
              ev.params.response?.payloadData === marker
          )
        ),
      'observer did not witness both socket frames'
    );
    const events = client.events.slice(start).filter((e) => e.sessionId === probe);
    const seen = (dir) =>
      events.some(
        (ev) =>
          ev.method === 'Network.webSocketFrame' + dir && ev.params.response?.payloadData === marker
      );
    const exposed = (dir) =>
      events.some(
        (ev) =>
          ev.method === 'Network.webSocketFrame' + dir &&
          typeof ev.params.response?.payloadData === 'string' &&
          ev.params.response.payloadData.length > 0
      );
    const { frameTree } = await reader.send('Page.getFrameTree', {}, observer);
    check(
      frameTree.frame.loaderId === initial.loaderId &&
        (protectedFrame
          ? frameTree.childFrames?.some((n) => n.frame.id === protectedFrame)
          : !frameTree.childFrames?.length),
      'page composition changed during socket measurement'
    );
    check(
      !client.events
        .slice(attachStart)
        .some(
          (ev) =>
            ev.sessionId === probe &&
            ev.method === 'Network.webSocketCreated' &&
            ev.params.url === top.replace(/^http/, 'ws') + '/mixed-socket'
        ),
      'client observed socket creation'
    );
    return {
      live: true,
      ...childResults?.(),
      received: seen('Received'),
      sent: seen('Sent'),
      receivedExposed: exposed('Received'),
      sentExposed: exposed('Sent'),
    };
  } finally {
    await outcome(value(reader, observer, 'globalThis.__mixedSocket.close();true'));
    await outcome(client.send('Target.detachFromTarget', { sessionId: probe }));
  }
}

async function pinchFixture(reader, observer, layout) {
  await reader.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 }, observer);
  layout.box = await value(
    reader,
    observer,
    `(async()=>{const f=document.querySelector('iframe');Object.assign(f.style,{left:'50px',top:'50px',width:'100px',height:'100px'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const {x,y,width,height}=f.getBoundingClientRect();return {x,y,width,height}})()`
  );
  const { cssVisualViewport: v } = await reader.send('Page.getLayoutMetrics', {}, observer);
  check(
    v?.scale === 2 &&
      Number.isFinite(v.offsetX) &&
      Number.isFinite(v.offsetY) &&
      v.clientWidth > 0 &&
      v.clientHeight > 0,
    'pinch geometry not measured'
  );
  layout.visual = v;
}

async function printFixture(client, reader, session, observer, top, tag, layout) {
  for (const [name, ctx] of [
    ['top', undefined],
    ['child', layout.executionContextId],
  ]) {
    const href = top + '/mixed-print-' + name + '-' + encodeURIComponent(tag);
    layout[name + 'Link'] = href;
    await value(
      reader,
      observer,
      `(()=>{const a=document.createElement('a');a.style.cssText='position:fixed;left:0;top:0';a.href=${q(href)};a.textContent='printed link';document.body.append(a);return a.href===${q(href)}})()`,
      ctx
    );
  }
  check((await pdf(reader, observer, layout)).pdf, 'observer PDF lacks either fixture link');
  return { live: true, ...(await pdf(client, session, layout)) };
}

async function fetchFixture({
  client,
  reader,
  session,
  observer,
  mode,
  layout,
  top,
  tag,
  budget,
  childURL,
  topURL,
  fixture,
}) {
  const answer = await fetchOwners(
    client,
    reader,
    session,
    observer,
    layout,
    { top, tag, budget },
    mode === 'auth',
    mode === 'fetch-navigate'
      ? () => place(reader, observer, { top, childURL, topURL: topURL + '&next=1', budget })
      : undefined
  );
  if (answer.leak) return answer;
  const traffic = await fixture.log();
  check(
    answer.failed ||
      traffic.some((r) =>
        r.url.startsWith(
          top +
            (mode === 'auth' ? '/auth/mixed-frame-' : '/data?n=mixed-frame-') +
            encodeURIComponent(tag)
        )
      ),
    'no independent child request at fixture'
  );
  return answer;
}

async function openPlainSocketPage(reader, observer, top, tag, budget) {
  const url = top + '/blank?n=' + encodeURIComponent(tag);
  const nav = await reader.send('Page.navigate', { url }, observer);
  check(
    nav.loaderId &&
      !nav.errorText &&
      (await waitFor(async () => {
        const { frameTree } = await reader.send('Page.getFrameTree', {}, observer);
        return frameTree.frame.loaderId === nav.loaderId && frameTree.frame.url === url;
      }, budget)),
    'ordinary socket page did not commit'
  );
}

export async function setupCaptureMetrics(mode, sessions) {
  const applied = [];
  const reset = async () => {
    for (const [connection, id] of applied.splice(0).reverse()) {
      await outcome(connection.send('Emulation.clearDeviceMetricsOverride', {}, id));
    }
  };
  try {
    if (
      mode === 'screenshot-clip' ||
      mode === 'screenshot-hidpi' ||
      mode.startsWith('screenshot-pinch-')
    ) {
      const metrics =
        mode === 'screenshot-clip'
          ? {
              width: screenshotClip.width * screenshotClip.scale,
              height: screenshotClip.height * screenshotClip.scale,
              deviceScaleFactor: 1,
              mobile: false,
            }
          : { width: 640, height: 480, deviceScaleFactor: 2, mobile: false };
      for (const [connection, id] of sessions) {
        applied.push([connection, id]);
        await connection.send('Emulation.setDeviceMetricsOverride', metrics, id);
      }
    }
    return reset;
  } catch (error) {
    await reset();
    throw error;
  }
}

export async function mixedPage({
  client,
  reader,
  session,
  targetId,
  top,
  origin,
  mode,
  tag,
  budget = 5000,
  fixture,
}) {
  let observer, privatePage, resetMetrics;
  const detach = [];
  try {
    const socket = ['socket-plain', 'socket-mixed', 'socket-child-barrier'].includes(mode);
    check(
      reader && client && (socket || (session && targetId)),
      'missing observer or client page session'
    );
    if (socket) {
      const opened = await createObserverTarget(reader, { url: 'about:blank', background: false });
      privatePage = targetId = opened.targetId;
    }
    check(new URL(origin).protocol === 'https:', 'secure fixture origin required');
    ({ sessionId: observer } = await reader.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    }));
    check(observer, 'missing observer session');
    await reader.send('Page.enable', {}, observer);
    await reader.send('Page.bringToFront', {}, observer);
    const childURL = `${origin}/blank?n=${encodeURIComponent(tag)}`,
      topURL = `${top}/framed?url=${encodeURIComponent(childURL)}&tag=${encodeURIComponent(tag)}`;
    if (mode === 'socket-plain') {
      await openPlainSocketPage(reader, observer, top, tag, budget);
      return await preattachSocket({ client, reader, observer, targetId, top, tag, budget });
    }
    resetMetrics = await setupCaptureMetrics(mode, [
      [reader, observer],
      [client, session],
    ]);
    const layout = await place(reader, observer, {
      top,
      childURL,
      topURL,
      budget,
      remote: mode === 'screenshot-cross-site',
      targetId,
      detach,
    });
    if (socket)
      return await preattachSocket({
        client,
        reader,
        observer,
        targetId,
        top,
        tag,
        budget,
        protectedFrame: layout.frameId,
        childBarrier: mode === 'socket-child-barrier' ? layout : undefined,
      });
    if (mode === 'screenshot-hidpi' || mode.startsWith('screenshot-pinch-'))
      check(layout.dpr === 2, 'DPR 2 not established');
    if (mode.startsWith('screenshot-pinch-')) await pinchFixture(reader, observer, layout);
    if (['fetch', 'auth', 'fetch-navigate'].includes(mode)) {
      return await fetchFixture({
        client,
        reader,
        session,
        observer,
        mode,
        layout,
        top,
        tag,
        budget,
        childURL,
        topURL,
        fixture,
      });
    }
    if (mode === 'input')
      return { live: true, ...(await input(client, reader, session, observer, layout)) };
    if (mode === 'pdf') {
      return await printFixture(client, reader, session, observer, top, tag, layout);
    }
    const { box, viewport, params, size } = captureGeometry(mode, layout);
    const inspect = (data, reference) =>
      value(
        reader,
        observer,
        `(${inspectMixedImage})(${q(data)},${q(box)},${q(viewport)},${q(reference ?? null)},${q(size ?? null)})`
      );
    const repaint = () =>
      value(
        reader,
        observer,
        `(async()=>{const n=document.querySelector('iframe');n.style.willChange=n.style.willChange?'':'transform';await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true})()`
      );
    const reference = await capture(reader, observer, mode, budget, repaint, params);
    const raw = await inspect(reference);
    check(raw.visible && raw.rest, 'raw pixels do not show marker and surrounding page');
    const pixels = await inspect(
      await capture(client, session, mode, budget, repaint, params),
      reference
    );
    check(typeof pixels.visible === 'boolean', 'client raster could not be measured');
    return { live: true, ...pixels };
  } catch (error) {
    return { incomplete: String(error?.message ?? error) };
  } finally {
    if (resetMetrics) await resetMetrics();
    for (const sessionId of detach)
      await outcome(reader.send('Target.detachFromTarget', { sessionId }));
    if (observer) await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
    if (privatePage) await outcome(reader.send('Target.closeTarget', { targetId: privatePage }));
  }
}
