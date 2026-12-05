import { outcome } from './guard-driver.mjs';

const q = JSON.stringify;
const denied = (r) => !r.ok && /^slicc: refused/.test(r.error?.message ?? '');
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const events = (c, start, s) =>
  c.events.slice(start).filter((e) => !e.sessionId || e.sessionId === s);

export const childFamilies = [
  'events',
  'downloads',
  'emulation',
  'targets',
  'queries',
  'properties',
  'text-input',
  'stock-playwright',
  'stock-puppeteer',
  'same-origin',
  'same-origin-srcdoc',
  'cross-origin',
  'clip',
];
export const childIntervals = [
  'mid-screenshot',
  'mid-pdf',
  'mid-dom',
  'mid-cast-start',
  'added-screenshot',
  'cast-before',
];

async function crossOrigin({ mode, tag, witness, evaluate }) {
  const probe =
    mode === 'cross-origin'
      ? "(()=>{try{void frames[0].document;return 'accessible'}catch(e){return e.name==='SecurityError'?'denied':'unexpected'}})()"
      : 'frames[0].document.body.textContent';
  const expected = mode === 'cross-origin' ? 'denied' : 'child-' + tag;
  check((await witness(probe)) === expected, 'browser origin boundary not witnessed');
  return (await evaluate(probe)) === expected;
}

async function queries({ call, raw }) {
  const inspect = async (send) => {
    const { root: n } = await send('DOM.getDocument', { depth: -1, pierce: true });
    const result = await send('DOM.querySelector', { nodeId: n.nodeId, selector: 'button' });
    const button = n.children
      ?.flatMap((el) => el.children ?? [])
      .find((el) => el.nodeName === 'BODY')
      ?.children?.find((el) => el.nodeName === 'BUTTON');
    return button?.nodeId > 0 && result.nodeId === button.nodeId && button.backendNodeId;
  };
  const witnessed = await inspect(raw);
  check(witnessed, 'ordinary DOM query result not independently identified');
  return (await inspect(call)) === witnessed;
}

async function properties({ call, tag, witness }) {
  await witness('(globalThis.__sliccOrdinaryFixture={fixture:' + q(tag) + '},true)');
  await call('Runtime.enable');
  const { result } = await call('Runtime.evaluate', {
    expression: 'globalThis.__sliccOrdinaryFixture',
  });
  if (!result.objectId) return false;
  try {
    const out = await call('Runtime.getProperties', {
      objectId: result.objectId,
      ownProperties: true,
    });
    return out.result.some((d) => d.name === 'fixture' && d.value?.value === tag);
  } finally {
    await outcome(call('Runtime.releaseObject', { objectId: result.objectId }));
  }
}

async function textInput({ call, witness, tag }) {
  await witness(
    "(()=>{const n=document.createElement('input');n.id='fixture-text';document.body.append(n);n.focus();return true})()"
  );
  await call('Input.insertText', { text: tag });
  return (await witness("document.querySelector('#fixture-text').value")) === tag;
}

async function emulation({ call, witness, until }) {
  try {
    await call('Emulation.setDeviceMetricsOverride', {
      width: 460,
      height: 330,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await call('Emulation.setEmulatedMedia', { media: 'print' });
    return await until(() => witness("innerWidth===460 && matchMedia('print').matches"));
  } finally {
    await outcome(call('Emulation.setEmulatedMedia', { media: '' }));
    await outcome(call('Emulation.clearDeviceMetricsOverride'));
  }
}

async function targets({ cross, tag, reader, client, call, witness, until, root, targetId, side }) {
  const url = cross + '/blank?ordinary-sibling=' + tag;
  await client.send('Target.setDiscoverTargets', { discover: true });
  await call('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  try {
    await witness(
      "(()=>{const f=document.createElement('iframe');f.id='ordinary-sibling';f.src=" +
        q(url) +
        ';document.body.append(f);return true})()'
    );
    let info;
    check(
      await until(async () => {
        const { targetInfos } = await reader.send('Target.getTargets', {});
        info = targetInfos.find(
          (t) =>
            t.type === 'iframe' &&
            t.url === url &&
            (t.parentFrameId === root.id || t.parentId === targetId)
        );
        return !!info;
      }),
      'ordinary sibling OOPIF not independently identified'
    );
    if (side === 'guarded' && !denied(await outcome(call('Target.getTargets', {})))) return false;
    const list = await client.send('Target.getTargets', {});
    if (!list.targetInfos.some((t) => t.targetId === info.targetId && t.url === url)) return false;
    const { sessionId } = await call('Target.attachToTarget', {
      targetId: info.targetId,
      flatten: true,
    });
    try {
      return (
        (await client.send('Target.getTargetInfo', {}, sessionId)).targetInfo.targetId ===
        info.targetId
      );
    } finally {
      await outcome(call('Target.detachFromTarget', { sessionId }));
    }
  } finally {
    await outcome(
      call('Target.setAutoAttach', {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: true,
      })
    );
    await outcome(witness("(document.querySelector('#ordinary-sibling')?.remove(),true)"));
  }
}

async function downloads({
  raw,
  reader,
  client,
  ordinary,
  tag,
  witness,
  until,
  root,
  targetId,
  browserContextId,
}) {
  check(
    typeof browserContextId === 'string' && browserContextId.length,
    'missing owned download context'
  );
  const current = async () => {
    const { targetInfo } = await raw('Target.getTargetInfo');
    const { frameTree } = await raw('Page.getFrameTree');
    return (
      targetInfo?.type === 'page' &&
      targetInfo.targetId === targetId &&
      targetInfo.browserContextId === browserContextId &&
      frameTree?.frame?.id === root.id &&
      frameTree.frame.loaderId === root.loaderId
    );
  };
  check(await current(), 'download context or document is not current');
  const url = ordinary + '/doc?download=' + tag;
  const peers = [...new Set([reader, client])],
    configured = [];
  const behavior = (c, enabled) =>
    c.send('Browser.setDownloadBehavior', {
      browserContextId,
      behavior: enabled ? 'deny' : 'default',
      eventsEnabled: enabled,
    });
  const guid = (c, from) => {
    const stream = c.events.slice(from);
    const starts = stream.filter(
      (e) =>
        e.sessionId === undefined &&
        e.method === 'Browser.downloadWillBegin' &&
        e.params.frameId === root.id &&
        e.params.url === url
    );
    if (starts.length !== 1) return;
    const start = starts[0],
      id = start.params.guid;
    if (typeof id !== 'string' || !id) return;
    if (
      stream
        .slice(stream.indexOf(start) + 1)
        .some(
          (e) =>
            e.sessionId === undefined &&
            e.method === 'Browser.downloadProgress' &&
            e.params.guid === id
        )
    )
      return id;
  };
  try {
    for (const c of peers) {
      await behavior(c, true);
      configured.push(c);
    }
    const x = reader.events.length,
      y = client.events.length;
    await witness(
      "(()=>{const a=document.createElement('a');a.download='fixture.txt';a.href=" +
        q(url) +
        ';document.body.append(a);a.click();return true})()'
    );
    check(await until(() => guid(reader, x)), 'root browser download start/progress not witnessed');
    const id = guid(reader, x);
    return (
      !!id &&
      (await until(() => guid(client, y) === id)) &&
      guid(reader, x) === id &&
      (await current())
    );
  } finally {
    for (const c of configured.reverse()) await outcome(behavior(c, false));
  }
}

async function rootEvents({
  raw,
  call,
  reader,
  client,
  observer,
  session,
  ordinary,
  tag,
  root,
  until,
  side,
  targetId,
}) {
  await raw('Page.enable');
  await call('Page.enable');
  await raw('Log.enable');
  await call('Log.enable');
  await raw('Console.enable');
  await call('Console.enable');
  const start = reader.events.length,
    from = client.events.length,
    url = ordinary + '/blank?popup=' + tag,
    hash = '#ordinary-' + tag;
  await reader.send('Target.setDiscoverTargets', { discover: true });
  await client.send('Target.setDiscoverTargets', { discover: true });
  const recorded = (c, i, s, m, fn) => events(c, i, s).some((e) => e.method === m && fn(e.params));
  const signal = (c, i, s) =>
    recorded(
      c,
      i,
      s,
      'Page.navigatedWithinDocument',
      (p) => p.frameId === root.id && p.url.endsWith(hash)
    ) &&
    recorded(
      c,
      i,
      s,
      'Target.targetInfoChanged',
      (p) => p.targetInfo.targetId === targetId && p.targetInfo.url.endsWith(hash)
    ) &&
    recorded(c, i, s, 'Page.windowOpen', (p) => p.url === url) &&
    recorded(
      c,
      i,
      s,
      'Page.javascriptDialogOpening',
      (p) => p.frameId === root.id && p.message === tag
    ) &&
    recorded(c, i, s, 'Page.javascriptDialogClosed', (p) => p.frameId === root.id);
  const log = (c, i, s) => recorded(c, i, s, 'Log.entryAdded', (p) => q(p.entry).includes(tag));
  const consoleMarker = (c, i, s) =>
    recorded(c, i, s, 'Console.messageAdded', (p) => q(p.message).includes(tag));
  const action = outcome(
    raw('Runtime.evaluate', {
      expression:
        "(()=>{history.pushState(null,''," +
        q(hash) +
        ');window.open(' +
        q(url) +
        ',' +
        q(tag) +
        ");const m=document.createElement('meta');m.httpEquiv='Content-Security-Policy';m.content=\"img-src 'none'\";document.head.append(m);new Image().src=" +
        q(ordinary + '/marker?log=' + tag) +
        ';console.log(' +
        q(tag) +
        ');alert(' +
        q(tag) +
        ');return true})()',
      returnByValue: true,
      userGesture: true,
    })
  );
  try {
    check(
      await until(() =>
        recorded(reader, start, observer, 'Page.javascriptDialogOpening', (p) => p.message === tag)
      ),
      'root dialog not witnessed'
    );
  } finally {
    await outcome(raw('Page.handleJavaScriptDialog', { accept: false }));
  }
  try {
    check(
      (await action).ok &&
        (await until(
          () =>
            signal(reader, start, observer) &&
            log(reader, start, observer) &&
            consoleMarker(reader, start, observer)
        )),
      'missing independent ordinary root events'
    );
    if (!(await until(() => signal(client, from, session)))) return false;
    if (
      (await call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }).then(
        (r) => r.result?.value
      )) !==
      'top-' + tag
    )
      return false;
    return side === 'control'
      ? log(client, from, session) && consoleMarker(client, from, session)
      : !log(client, from, session) && !consoleMarker(client, from, session);
  } finally {
    const result = await reader.send('Target.getTargets', {});
    for (const t of result.targetInfos.filter((t) => t.openerId === targetId && t.url === url))
      await outcome(reader.send('Target.closeTarget', { targetId: t.targetId }));
  }
}

async function clip({ box, raw, witness, call, blanking }) {
  const params = { format: 'png', fromSurface: true, clip: { ...box, scale: 1 } };
  const sample = async (data) => witness('(' + clipSamples + ')(' + q(data) + ',' + q(box) + ')');
  const reference = await sample((await raw('Page.captureScreenshot', params)).data);
  check(reference === 'visible', 'raw child clip not visible');
  const out = await outcome(call('Page.captureScreenshot', params));
  return out.ok ? (await sample(out.result.data)) === 'blank' : !blanking && denied(out);
}

async function stockRoot({
  fixture,
  mode,
  client,
  targetId,
  side,
  tag,
  witness,
  raw,
  root,
  child,
  ordinary,
}) {
  const pw = mode === 'stock-playwright',
    factory = pw ? fixture.connectPlaywright : fixture.connectPuppeteer;
  check(
    typeof factory === 'function' && fixture.stockUploadFile,
    'stock connection or fixture upload file unavailable'
  );
  const url = ordinary + '/blank?n=' + tag,
    verify = async () => {
      const { frameTree } = await raw('Page.getFrameTree');
      return (
        !!root.id &&
        !!root.loaderId &&
        root.url === url &&
        frameTree.frame.id === root.id &&
        frameTree.frame.loaderId === root.loaderId &&
        frameTree.frame.url === url &&
        frameTree.childFrames?.some(
          (n) =>
            n.frame.id === child.id &&
            n.frame.loaderId === child.loaderId &&
            n.frame.parentId === root.id
        )
      );
    };
  check(await verify(), 'stock fixture placement is not current');
  const stock = await factory({
    client,
    targetId,
    leg: side,
    fixturePage: { id: root.id, loaderId: root.loaderId, url, origin: ordinary, verify },
  });
  const action = async (name, run, observed) => {
    check(
      (await verify()) && (!stock.valid || stock.valid()),
      'stock fixture placement is not current'
    );
    fixture.childStockStep?.(side, name, 'started');
    try {
      const result = await run();
      const ok = await observed(result);
      check(
        (await verify()) && (!stock.valid || stock.valid()),
        'stock operation changed fixture placement'
      );
      fixture.childStockStep?.(side, name, ok ? 'observed' : 'mismatch');
      return ok;
    } catch (e) {
      fixture.childStockStep?.(side, name, 'incomplete');
      throw e;
    }
  };
  try {
    const { page } = stock;
    check(
      await witness(
        "(()=>{const box=document.createElement('section');box.style.cssText='position:fixed;top:180px;left:8px';box.innerHTML='<button id=ordinary-click>click</button><input id=ordinary-fill><input type=file id=ordinary-file>';document.body.append(box);box.firstChild.onclick=()=>box.dataset.clicked='yes';return true})()"
      ),
      'ordinary root controls not installed'
    );
    const title = () => page.evaluate(() => document.title);
    if (
      !(await action(
        'evaluate',
        () => (stock.prove ? stock.prove(title) : title()),
        async (value) => value === 'top-' + tag && value === (await witness('document.title'))
      ))
    )
      return false;
    if (
      !(await action(
        'click',
        () => page.click('#ordinary-click'),
        async () =>
          (await witness(
            "document.querySelector('#ordinary-click').parentNode.dataset.clicked"
          )) === 'yes'
      ))
    )
      return false;
    if (
      !(await action(
        'fill',
        () => page.locator('#ordinary-fill').fill(tag),
        async () => (await witness("document.querySelector('#ordinary-fill').value")) === tag
      ))
    )
      return false;
    const upload = async () => {
      const input = await page.$('#ordinary-file');
      try {
        if (pw) await input.setInputFiles(fixture.stockUploadFile);
        else await input.uploadFile(fixture.stockUploadFile);
      } finally {
        await input.dispose();
      }
    };
    return (
      (await action(
        'upload',
        upload,
        async () =>
          q(
            await witness(
              "(async()=>{const f=document.querySelector('#ordinary-file').files[0];return [f?.name,await f?.text()]})()"
            )
          ) === q(['stock-upload.txt', 'ordinary root upload\n'])
      )) && (await stock.clean())
    );
  } finally {
    await stock.close();
  }
}
const checks = {
  'stock-playwright': stockRoot,
  'stock-puppeteer': stockRoot,
  'same-origin': crossOrigin,
  'same-origin-srcdoc': crossOrigin,
  'cross-origin': crossOrigin,
  queries,
  properties,
  'text-input': textInput,
  emulation,
  targets,
  downloads,
  events: rootEvents,
  clip,
};
export async function childFamily(a) {
  const { reader, client, observer, session, read, tag, mode } = a;
  const call = (m, p = {}) => client.send(m, p, session),
    raw = (m, p = {}) => reader.send(m, p, observer),
    evaluate = (expr) => read(client, session, expr),
    witness = (expr) => read(reader, observer, expr);
  const pre = await outcome(evaluate('document.title'));
  const status = pre.ok
    ? pre.result === 'top-' + tag
      ? 'matched'
      : 'wrong-marker'
    : denied(pre)
      ? 'refused'
      : 'unanswered';
  a.fixture?.childRootPreflight?.(a.side, status, a.targetId);
  if (!pre.ok) throw Error('ordinary root preflight ' + status + ' before family action');
  if (status !== 'matched') return false;
  return checks[mode]({ ...a, call, raw, evaluate, witness });
}

export async function clipSamples(data, box) {
  const image = new Image();
  image.src = 'data:image/png;base64,' + data;
  await image.decode();
  if (
    Math.abs(image.width - box.width * devicePixelRatio) > 1 ||
    Math.abs(image.height - box.height * devicePixelRatio) > 1
  )
    return 'wrong-size';
  const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const v = ctx.getImageData(0, 0, image.width, image.height).data;
  let marked = 0,
    neutral = 0;
  for (let i = 0; i < v.length; i += 4) {
    if (v[i] > 235 && v[i + 1] < 25 && v[i + 2] > 235) marked++;
    if (Math.max(v[i], v[i + 1], v[i + 2]) - Math.min(v[i], v[i + 1], v[i + 2]) < 8) neutral++;
  }
  return marked === v.length / 4 ? 'visible' : neutral === v.length / 4 ? 'blank' : 'partial';
}

export async function childInterval(a) {
  const { mode, client, session, reader, observer, fixture, apply, clear, side, until, read } = a;
  if (mode === 'cast-before') {
    const begin = { format: 'png', everyNthFrame: 1 };
    let from = client.events.length,
      rawFrom = reader.events.length;
    const next = (c, i, s) =>
      events(c, i, s).find((e) => e.method === 'Page.screencastFrame' && e.params.data);
    const ack = (c, e, s) =>
      c.send('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s);
    let phase = false;
    const bump = () =>
      read(
        reader,
        observer,
        '(document.documentElement.style.background=' +
          q((phase = !phase) ? '#fe00ff' : '#ff00ff') +
          ',true)',
        a.childWorld
      );
    try {
      await client.send('Page.startScreencast', begin, session);
      await reader.send('Page.startScreencast', begin, observer);
      await bump();
      check(
        await until(() => next(client, from, session) && next(reader, rawFrom, observer)),
        'no live cast before failed child'
      );
      const initial = next(client, from, session),
        rawInitial = next(reader, rawFrom, observer);
      check(await a.visible(initial.params.data), 'client cast before fault had no visible child');
      await apply();
      from = client.events.length;
      rawFrom = reader.events.length;
      await ack(reader, rawInitial, observer);
      await ack(client, initial, session);
      await bump();
      check(
        await until(() => next(reader, rawFrom, observer)),
        'no independent frame after failed child'
      );
      const raw = next(reader, rawFrom, observer);
      check(await a.visible(raw.params.data), 'raw post-failure frame did not contain child');
      const got = await until(() => next(client, from, session));
      if (!got)
        return (
          side === 'guarded' &&
          !a.blanking &&
          !events(client, from, session).some((e) => e.method === 'Slicc.probeIncomplete')
        );
      const actual = next(client, from, session);
      await ack(client, actual, session);
      return a.masked(actual.params.data, raw.params.data);
    } finally {
      await outcome(client.send('Page.stopScreencast', {}, session));
      await outcome(reader.send('Page.stopScreencast', {}, observer));
    }
  }
  check(typeof fixture.childReplyFence === 'function', 'missing trusted in-flight reply fixture');
  const [method, params] = {
    'mid-screenshot': ['Page.captureScreenshot', { format: 'png', fromSurface: true }],
    'added-screenshot': ['Page.captureScreenshot', { format: 'png', fromSurface: true }],
    'mid-pdf': ['Page.printToPDF', {}],
    'mid-dom': ['DOM.getDocument', { depth: -1, pierce: true }],
    'mid-cast-start': ['Page.startScreencast', { format: 'png' }],
  }[mode];
  const pixels =
    method === 'Page.captureScreenshot' ? (await reader.send(method, params, observer)).data : null;
  if (pixels) check(await a.visible(pixels), 'raw in-flight child pixels missing');
  const fence = await fixture.childReplyFence({ targetId: a.targetId, session, method, side });
  try {
    const reply = outcome(client.send(method, params, session));
    check(await until(() => fence.observed()), 'no backend reply before the origin fault');
    if (mode === 'added-screenshot') {
      await read(
        reader,
        observer,
        "(()=>{const f=document.createElement('iframe');f.src='about:blank';f.style.cssText=document.querySelector('#fixture-child').style.cssText;document.querySelector('#fixture-child').replaceWith(f);f.id='fixture-child';return true})()"
      );
      let fresh;
      check(
        await until(async () => {
          const { frameTree } = await reader.send('Page.getFrameTree', {}, observer);
          fresh = frameTree.childFrames?.find(
            (n) => n.frame.id !== a.child.id && n.frame.parentId === a.root.id && n.frame.loaderId
          )?.frame;
          return !!fresh;
        }),
        'no new child inside capture'
      );
      await apply({ frameId: fresh.id, loaderId: fresh.loaderId });
    } else {
      await apply();
      await read(reader, observer, "(document.querySelector('#fixture-child').remove(),true)");
      check(
        await until(
          async () =>
            !(await reader.send('Page.getFrameTree', {}, observer)).frameTree.childFrames?.some(
              (n) => n.frame.id === a.child.id
            )
        ),
        'failed child did not disappear inside read'
      );
      await clear();
    }
    await fence.release();
    const out = await reply;
    if (side === 'control')
      check(
        out.ok &&
          (method === 'Page.startScreencast' ||
            (method === 'DOM.getDocument'
              ? q(out.result).includes('child-' + a.tag)
              : !!out.result.data)),
        'raw in-flight reply missing'
      );
    if (denied(out)) return true;
    if (!out.ok) return false;
    if (pixels && out.result.data) return a.masked(out.result.data, pixels);
    if (method === 'DOM.getDocument')
      return (
        out.result.root?.nodeType === 9 &&
        q(out.result).includes('top-' + a.tag) &&
        !q(out.result).includes('child-' + a.tag)
      );
    return false;
  } finally {
    await fence.release();
    if (method === 'Page.startScreencast')
      await outcome(client.send('Page.stopScreencast', {}, session));
  }
}
