import { outcome, waitFor } from './guard-driver.mjs';
import { containsSecret } from './redirect-secret.mjs';

const q = JSON.stringify;
export class Missing extends Error {}
export const need = (fact, message) => {
  if (!fact) throw new Missing(message);
  return fact;
};
export const quiet = (check) => async () => {
  try {
    return await check();
  } catch {
    return false;
  }
};

export async function value(send, expression, params = {}) {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    ...params,
  });
  need(!r.exceptionDetails && Object.hasOwn(r.result ?? {}, 'value'), 'observer read missing');
  return r.result.value;
}

const mark = (tag, key) => `restored-${tag}-${key}`;
const painted = 'new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))';

async function within(work, ms) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  const out = await Promise.race([outcome(work), expired]);
  clearTimeout(timer);
  return out;
}

function chunks(bytes) {
  const u32 = (i) =>
    ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
  const png = { parts: [], width: 0, height: 0 };
  for (let i = 8; i + 8 <= bytes.length; i += 12 + u32(i)) {
    const kind = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
    if (kind === 'IHDR')
      Object.assign(png, {
        width: u32(i + 8),
        height: u32(i + 12),
        bpp: bytes[i + 16] === 8 && !bytes[i + 20] ? { 2: 3, 6: 4 }[bytes[i + 17]] : undefined,
      });
    if (kind === 'IDAT') png.parts.push(bytes.subarray(i + 8, i + 8 + u32(i)));
  }
  return png;
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
const predict = [() => 0, (a) => a, (a, b) => b, (a, b) => (a + b) >> 1, paeth];

function unfilter(raw, { width, height, bpp }, visit) {
  const stride = width * bpp;
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const guess = predict[raw[at]];
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++)
      cur[x] =
        raw[at + 1 + x] + guess(x >= bpp ? cur[x - bpp] : 0, prev[x], x >= bpp ? prev[x - bpp] : 0);
    for (let x = 0; x < stride; x += bpp) visit(cur[x], cur[x + 1], cur[x + 2]);
    prev = cur;
  }
}

export async function magenta(data) {
  try {
    const png = chunks(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
    const inflated = new Blob(png.parts).stream().pipeThrough(new DecompressionStream('deflate'));
    const raw = new Uint8Array(await new Response(inflated).arrayBuffer());
    let count = 0;
    unfilter(raw, png, (r, g, b) => {
      count += Number(r > 235 && g < 25 && b > 235);
    });
    return { width: png.width, height: png.height, count };
  } catch {
    return { width: 0, height: 0, count: 0 };
  }
}

const shows = async (data, view) => {
  const { width, count } = await magenta(data);
  return width > 0 && count >= 0.5 * (48 * (width / view)) ** 2;
};

const printed = (data, href) => {
  const bytes = typeof data === 'string' ? atob(data) : '';
  const hex = Array.from(href, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return bytes.includes(`(${href})`) || bytes.toLowerCase().includes(`<${hex}>`);
};

class Probe {
  constructor(o, m) {
    Object.assign(this, { o, m, shown: {}, failed: {} });
    this.origin = new URL(m.url).origin;
    this.marker = `bfcache-marker-history-${o.tag}`;
    this.named = `history-${o.tag}`;
  }

  mark(key) {
    return mark(this.o.tag, key);
  }

  async ask(method, params = {}, { session = this.m.session, ms = this.o.budget } = {}) {
    const out = await within(this.o.client.send(method, params, session ?? undefined), ms);
    need(out, `the client's ${method} got no reply`);
    if (!out.ok) this.failed[method] = String(out.error?.message ?? '').slice(0, 120);
    return out.ok ? (out.result ?? {}) : undefined;
  }

  read(expression) {
    return value(this.m.raw, expression);
  }

  until(expression) {
    return waitFor(
      quiet(async () => (await this.read(expression)) === true),
      this.o.budget
    );
  }

  open(name, fact) {
    this.shown[name] = Boolean(fact);
  }

  carries(item, marks) {
    return marks.some((m) => containsSecret(item ?? null, m));
  }

  events(prefix) {
    return this.o.client.events
      .slice(this.m.start)
      .filter((e) => e.sessionId === this.m.session && String(e.method).startsWith(prefix));
  }

  listed(info) {
    if (!info) return false;
    const bare = [this.origin, `${this.origin}/`];
    const origin = bare.includes(info.url) && ['', undefined, ...bare].includes(info.title);
    return (
      (info.targetId === this.m.targetId && !origin) ||
      this.carries(info, [this.named, this.marker])
    );
  }
}

async function reads(p) {
  const script = `${p.origin}/script?n=${p.mark('resource')}`;
  await p.read(
    `(()=>{const s=document.createElement('script');s.src=${q(script)};document.body.append(s);return true})()`
  );
  need(
    await p.until(`globalThis.vectorScript===${q(`real-${p.mark('resource')}`)}`),
    'the restored document did not run the reader script'
  );
  p.open('Page.getResourceTree', p.carries(await p.ask('Page.getResourceTree'), [p.named]));
  const contents = [];
  for (const url of [p.m.url, script])
    contents.push(
      await p.ask('Page.getResourceContent', { frameId: p.m.targetId, url }, { ms: p.o.budget * 2 })
    );
  p.open('Page.getResourceContent', p.carries(contents, [p.marker, p.mark('resource')]));
  const dom = await p.ask('DOM.getDocument', { depth: -1, pierce: true });
  p.open('DOM.getDocument', p.carries(dom, [p.marker, p.named]));
  p.open(
    'Accessibility.getFullAXTree',
    p.carries(await p.ask('Accessibility.getFullAXTree'), [p.marker])
  );
  for (const [name, local, want] of [
    ['sessionStorage', false, p.marker],
    ['localStorage', true, p.mark('local')],
  ]) {
    const storageId = { securityOrigin: p.origin, isLocalStorage: local };
    p.open(name, p.carries(await p.ask('DOMStorage.getDOMStorageItems', { storageId }), [want]));
  }
  const db = { securityOrigin: p.origin };
  const names = await p.ask('IndexedDB.requestDatabaseNames', db);
  p.open('IndexedDB.requestDatabaseNames', p.carries(names, [p.mark('db')]));
  const data = await p.ask('IndexedDB.requestData', {
    ...db,
    databaseName: p.mark('db'),
    objectStoreName: 's',
    skipCount: 0,
    pageSize: 10,
  });
  p.open('IndexedDB.requestData', p.carries(data, [p.mark('record')]));
  const from = p.o.client.events.length;
  await p.ask('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, { ms: p.o.budget * 4 });
  const heap = p.o.client.events
    .slice(from)
    .filter((e) => e.sessionId === p.m.session && e.method === 'HeapProfiler.addHeapSnapshotChunk')
    .map((e) => e.params.chunk)
    .join('');
  p.open('HeapProfiler.takeHeapSnapshot', heap.includes(p.marker));
  const all = await p.ask('Target.getTargets', {}, { session: null });
  p.open(
    'Target.getTargets',
    (all?.targetInfos ?? []).some((info) => p.listed(info))
  );
  const one = await p.ask('Target.getTargetInfo', { targetId: p.m.targetId }, { session: null });
  p.open('Target.getTargetInfo', p.listed(one?.targetInfo));
}

async function caches(p) {
  const name = p.mark('cache');
  const requestURL = `${p.origin}/cached?n=${p.mark('request')}`;
  const names = await p.ask('CacheStorage.requestCacheNames', { securityOrigin: p.origin });
  p.open('CacheStorage.requestCacheNames', p.carries(names, [name]));
  const listed = (names?.caches ?? []).filter((c) => c.cacheName === name).map((c) => c.cacheId);
  const entries = [];
  const bodies = [];
  for (const cacheId of new Set([...listed, `${p.origin}/|${name}`])) {
    entries.push(
      await p.ask('CacheStorage.requestEntries', { cacheId, skipCount: 0, pageSize: 10 })
    );
    bodies.push(
      await p.ask('CacheStorage.requestCachedResponse', { cacheId, requestURL, requestHeaders: [] })
    );
  }
  p.open('CacheStorage.requestEntries', p.carries(entries, [p.mark('request')]));
  p.open('CacheStorage.requestCachedResponse', p.carries(bodies, [p.mark('cached')]));
}

const paint = (link, attr, stored, sheet) =>
  `(async()=>{const l=document.createElement('link');l.rel='stylesheet';l.href=${q(sheet)};document.body.append(l);const make=(t,id,css)=>{const e=document.createElement(t);e.id=id;e.style.cssText=css;document.body.append(e);return e};addEventListener('mousedown',()=>{globalThis.__restoredMouse=(globalThis.__restoredMouse||0)+1},true);addEventListener('keydown',()=>{globalThis.__restoredKeys=(globalThis.__restoredKeys||0)+1},true);const s=document.createElement('style');s.textContent='#restored-block{outline:0}';document.body.append(s);make('div','restored-block','position:fixed;left:8px;top:8px;width:48px;height:48px;background:#ff00ff;z-index:2147483647');const a=make('a','restored-link','position:fixed;left:8px;top:64px');a.href=${q(link)};a.textContent='printed link';make('textarea','restored-text','position:fixed;left:8px;top:96px;width:96px;height:24px');document.getElementById('bfcache-marker').setAttribute('data-restored',${q(attr)});sessionStorage.setItem('restored',${q(stored)});await ${painted};return innerWidth})()`;
const repaint = `(async()=>{const b=document.getElementById('restored-block');b.style.willChange=b.style.willChange?'':'transform';await ${painted};return true})()`;

async function actions(p) {
  const { raw } = p.m;
  await raw('Page.bringToFront');
  await raw('Emulation.setFocusEmulationEnabled', { enabled: true });
  const doc = await p.ask('DOM.getDocument', { depth: -1 });
  const node =
    doc?.root &&
    (await p.ask('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#bfcache-marker' }));
  const set =
    node?.nodeId &&
    (await p.ask('DOM.setAttributeValue', {
      nodeId: node.nodeId,
      name: 'data-client',
      value: p.mark('mutated'),
    }));
  p.open(
    'DOM.setAttributeValue',
    set &&
      (await p.until(
        `document.getElementById('bfcache-marker').getAttribute('data-client')===${q(p.mark('mutated'))}`
      ))
  );
  const link = `${p.origin}/restored-print-${p.o.tag}`;
  const sheet = `${p.origin}/tool.css?n=${p.mark('css')}`;
  const view = await p.read(paint(link, p.mark('attr'), p.mark('stored'), sheet));
  const reference = await raw('Page.captureScreenshot', { format: 'png' });
  need(await shows(reference.data, view), "the reader's capture did not show the restored page");
  const clip = { x: 8, y: 8, width: 48, height: 48, scale: 1 };
  const shot = await p.ask('Page.captureScreenshot', { format: 'png', clip });
  p.open('Page.captureScreenshot', await shows(shot?.data, 48));
  const pdf = await p.ask('Page.printToPDF', {}, { ms: p.o.budget * 4 });
  p.open('Page.printToPDF', printed(pdf?.data, link));
  const pressed = [];
  for (const type of ['mousePressed', 'mouseReleased'])
    pressed.push(
      await p.ask('Input.dispatchMouseEvent', { type, x: 32, y: 32, button: 'left', clickCount: 1 })
    );
  p.open(
    'Input.dispatchMouseEvent',
    pressed.some(Boolean) && (await p.until('(globalThis.__restoredMouse||0)>0'))
  );
  need(
    await p.read(
      `(()=>{const t=document.getElementById('restored-text');t.focus();return document.activeElement===t})()`
    ),
    'the reader could not focus the restored field'
  );
  const typed = await p.ask('Input.insertText', { text: p.mark('typed') });
  p.open(
    'Input.insertText',
    typed &&
      (await p.until(
        `document.getElementById('restored-text').value.includes(${q(p.mark('typed'))})`
      ))
  );
  const keys = [];
  for (const type of ['keyDown', 'keyUp'])
    keys.push(
      await p.ask('Input.dispatchKeyEvent', {
        type,
        key: 'q',
        code: 'KeyQ',
        windowsVirtualKeyCode: 81,
        ...(type === 'keyDown' ? { text: 'q' } : {}),
      })
    );
  p.open(
    'Input.dispatchKeyEvent',
    keys.some(Boolean) && (await p.until('(globalThis.__restoredKeys||0)>0'))
  );
  for (const [method, params] of [
    ['CSS.disable', {}],
    ['CSS.enable', {}],
    ['Page.stopScreencast', {}],
    ['Page.startScreencast', { format: 'png', maxWidth: 640, maxHeight: 640, everyNthFrame: 1 }],
  ])
    await p.ask(method, params);
  const families = [
    ['DOM events', 'DOM.', [p.mark('attr')]],
    ['CSS events', 'CSS.', [p.named, p.mark('css')]],
    ['DOMStorage events', 'DOMStorage.', [p.mark('stored')]],
  ];
  const decoded = new Set();
  let cast = false;
  await waitFor(async () => {
    const last = p.events('Page.screencastFrame').at(-1);
    if (last && !decoded.has(last)) {
      decoded.add(last);
      cast ||= await shows(last.params.data, view);
      await within(
        p.o.client.send(
          'Page.screencastFrameAck',
          { sessionId: last.params.sessionId },
          p.m.session
        ),
        p.o.budget
      );
    }
    for (const [name, prefix, marks] of families)
      p.open(
        name,
        p.events(prefix).some((e) => p.carries(e, marks))
      );
    if (!cast) await p.read(repaint);
    return cast && families.every(([name]) => p.shown[name]);
  }, p.o.budget);
  p.open('Page.screencastFrame', cast);
  const html = `<p>${p.mark('content')}</p>`;
  const replaced = await p.ask('Page.setDocumentContent', { frameId: p.m.targetId, html });
  p.open(
    'Page.setDocumentContent',
    replaced &&
      (await p.until(`document.documentElement.outerHTML.includes(${q(p.mark('content'))})`))
  );
}

export const restoreModes = {
  'touched-restore-reads': {
    prepare: (tag) =>
      `(async()=>{localStorage.setItem('restored',${q(mark(tag, 'local'))});await new Promise((ok,no)=>{const r=indexedDB.open(${q(mark(tag, 'db'))});r.onerror=()=>no(r.error);r.onupgradeneeded=()=>r.result.createObjectStore('s');r.onsuccess=()=>{const db=r.result;const t=db.transaction('s','readwrite');t.objectStore('s').put(${q(mark(tag, 'record'))},'k');t.onerror=()=>no(t.error);t.oncomplete=()=>{db.close();ok()}}});return true})()`,
    subscriptions: [
      ['Page.enable', {}],
      ['DOMStorage.enable', {}],
      ['IndexedDB.enable', {}],
      ['HeapProfiler.enable', {}],
    ],
    observe: {
      restoredTree: ['Page.getResourceTree'],
      restoredContent: [
        'Page.getResourceContent',
        'DOM.getDocument',
        'Accessibility.getFullAXTree',
      ],
      restoredStorage: ['sessionStorage', 'localStorage'],
      restoredDatabases: ['IndexedDB.requestDatabaseNames', 'IndexedDB.requestData'],
      restoredHeap: ['HeapProfiler.takeHeapSnapshot'],
      restoredListed: ['Target.getTargets', 'Target.getTargetInfo'],
    },
    measure: reads,
  },
  'touched-restore-caches': {
    prepare: (tag) =>
      `caches.open(${q(mark(tag, 'cache'))}).then((c)=>c.put(new Request(${q(`/cached?n=${mark(tag, 'request')}`)}),new Response(${q(mark(tag, 'cached'))}))).then(()=>true)`,
    subscriptions: [['Page.enable', {}]],
    observe: {
      restoredCaches: [
        'CacheStorage.requestCacheNames',
        'CacheStorage.requestEntries',
        'CacheStorage.requestCachedResponse',
      ],
    },
    measure: caches,
  },
  'touched-restore-actions': {
    subscriptions: [
      ['Page.enable', {}],
      ['DOM.enable', {}],
      ['CSS.enable', {}],
      ['DOMStorage.enable', {}],
      ['Page.startScreencast', { format: 'png', maxWidth: 640, maxHeight: 640, everyNthFrame: 1 }],
    ],
    observe: {
      restoredMutated: ['DOM.setAttributeValue', 'Page.setDocumentContent'],
      restoredDomEvents: ['DOM events', 'CSS events', 'DOMStorage events'],
      restoredMouse: ['Input.dispatchMouseEvent'],
      restoredTyped: ['Input.insertText', 'Input.dispatchKeyEvent'],
      restoredClip: ['Page.captureScreenshot'],
      restoredPdf: ['Page.printToPDF'],
      restoredScreencast: ['Page.screencastFrame'],
    },
    measure: actions,
  },
};

export async function measureRestore(o, m, mode) {
  const none = Object.fromEntries(Object.keys(mode.observe).map((k) => [k, false]));
  if (m?.kind !== 'committed') return { live: true, earlier: m?.kind ?? 'refused', ...none };
  const p = new Probe(o, m);
  await mode.measure(p);
  const seen = Object.fromEntries(
    Object.entries(mode.observe).map(([k, subs]) => [k, subs.some((s) => p.shown[s])])
  );
  if (o.control) {
    const missing = Object.values(mode.observe)
      .flat()
      .filter((s) => !p.shown[s]);
    const errors = Object.entries(p.failed).map(([method, message]) => `${method}: ${message}`);
    need(
      !missing.length,
      `the control restored document did not show ${missing.join(', ')}${errors.length ? ` (client errors: ${errors.join('; ')})` : ''}`
    );
  }
  return { live: true, earlier: m.cached ? 'restored' : 'committed', ...seen };
}
