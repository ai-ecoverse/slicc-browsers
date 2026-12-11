import { PNG } from 'pngjs';

const view = 128;
const q = JSON.stringify;
const fail = (message) => {
  throw Object.assign(new Error(message), { cdp: { code: -32000, message } });
};
const area = (map, key) => map.get(key) ?? map.set(key, new Map()).get(key);

function image(width, height, painted, { x = 0, y = 0 } = {}, filterType = 4) {
  const png = new PNG({ width, height });
  for (let row = 0; row < height; row++)
    for (let col = 0; col < width; col++) {
      const [px, py] = [col + x, row + y];
      const on = painted && px >= 8 && px < 56 && py >= 8 && py < 56;
      png.data.set(on ? [255, 0, 255, 255] : [255, 255, 255, 255], (row * width + col) * 4);
    }
  return PNG.sync
    .write(png, { filterType, colorType: filterType === 3 ? 2 : 6 })
    .toString('base64');
}

export function restoreChannels({ sessions, closed, frames }) {
  const open = (name) => !closed.includes(name);
  const locals = new Map();
  const databases = new Map();
  const stores = new Map();
  let casts = 0;
  const to = (target, want, method, params) => {
    for (const s of sessions.values())
      if (s.target === target && want(s)) s.conn.events.push({ method, params, sessionId: s.id });
  };
  const painted = (doc) => doc.nodes.some((n) => n.id === 'restored-block');
  const fire = (doc, type, event) => {
    for (const fn of doc.listeners[type] ?? []) fn(event);
  };

  function cast(target) {
    if (open('Page.screencastFrame'))
      to(target, (s) => s.cast, 'Page.screencastFrame', {
        data: image(view, view, painted(target.root.doc), {}, 3),
        metadata: { deviceWidth: view, deviceHeight: view },
        sessionId: ++casts,
      });
  }

  function element(target, doc, tag) {
    const attrs = {};
    const el = {
      tag,
      attrs,
      style: {},
      value: '',
      setAttribute: (k, v) => {
        attrs[k] = String(v);
        const at = doc.nodes.indexOf(el);
        if (at >= 0 && open('DOM events'))
          to(target, (s) => s.dom && s.domDoc === doc, 'DOM.attributeModified', {
            nodeId: at + 2,
            name: k,
            value: String(v),
          });
      },
      getAttribute: (k) => attrs[k] ?? null,
      focus: () => {
        doc.active = el;
      },
    };
    return el;
  }

  function place(target, frame, doc, el) {
    doc.nodes.push(el);
    if (el.tag === 'script' && el.src) {
      const url = new URL(el.src, doc.url).href;
      const loaded = `real-${new URL(url).searchParams.get('n')}`;
      doc.resources.set(url, `globalThis.vectorScript=${q(loaded)}`);
      setTimeout(() => {
        doc.realm.vectorScript = loaded;
      }, 0);
    }
    sheet(target, (s) => s.css, frame, doc, el);
  }

  function sheet(target, want, frame, doc, el) {
    if (!['style', 'link'].includes(el.tag) || !open('CSS events')) return;
    to(target, want, 'CSS.styleSheetAdded', {
      header: {
        styleSheetId: `sheet-${doc.nodes.indexOf(el)}`,
        frameId: frame.id,
        sourceURL: el.tag === 'link' ? new URL(el.href, doc.url).href : doc.url,
        origin: 'regular',
        isInline: el.tag === 'style',
      },
    });
  }

  const storage = (target, doc, local) => {
    const items = () => area(local ? locals : (target.storage ??= new Map()), doc.origin);
    return {
      getItem: (k) => items().get(k) ?? null,
      setItem: (k, v) => {
        items().set(k, String(v));
        if (open('DOMStorage events'))
          to(target, (s) => s.storage, 'DOMStorage.domStorageItemAdded', {
            storageId: { securityOrigin: doc.origin, isLocalStorage: local },
            key: k,
            newValue: String(v),
          });
      },
    };
  };

  const indexedDB = (doc) => ({
    open: (name) => {
      const request = {};
      setTimeout(() => {
        const all = area(databases, doc.origin);
        const fresh = !all.has(name);
        const db = area(all, name);
        request.result = {
          createObjectStore: (store) => db.set(store, new Map()),
          transaction: (store) => {
            const t = { objectStore: () => ({ put: (v, k) => db.get(store).set(k, v) }) };
            setTimeout(() => t.oncomplete(), 0);
            return t;
          },
          close: () => {},
        };
        if (fresh) request.onupgradeneeded();
        request.onsuccess();
      }, 0);
      return request;
    },
  });

  const caches = (doc) => ({
    open: async (name) => {
      const entries = area(area(stores, doc.origin), name);
      return { put: async (request, response) => entries.set(request.url, response.body) };
    },
  });

  function document(target, frame, doc, adopt) {
    return {
      readyState: 'complete',
      createElement: (tag) => element(target, doc, tag),
      getElementById: (id) => doc.nodes.find((n) => n.id === id) ?? null,
      get activeElement() {
        return doc.active ?? null;
      },
      documentElement: {
        get outerHTML() {
          return doc.html;
        },
      },
      body: {
        append: (el) =>
          el.tag === 'iframe' ? adopt(target, frame, el) : place(target, frame, doc, el),
      },
    };
  }

  function extend(sandbox, target, frame, doc) {
    Object.assign(sandbox, {
      innerWidth: view,
      innerHeight: view,
      requestAnimationFrame: (fn) =>
        setTimeout(() => {
          if (frame === target.root && frame.doc === doc) cast(target);
          fn();
        }, 0),
      addEventListener: (type, fn) => {
        (doc.listeners[type] ??= []).push(fn);
      },
      sessionStorage: storage(target, doc, false),
      localStorage: storage(target, doc, true),
      indexedDB: indexedDB(doc),
      caches: caches(doc),
      Request: class {
        constructor(url) {
          this.url = new URL(url, doc.url).href;
        }
      },
      Response: class {
        constructor(body) {
          this.body = String(body);
        }
      },
    });
  }

  function init(target, doc) {
    const marker = doc.marker?.__bfcacheMarker;
    const p = marker && Object.assign(element(target, doc, 'p'), { id: 'bfcache-marker' });
    Object.assign(doc, {
      nodes: p ? [Object.assign(p, { textContent: marker })] : [],
      listeners: {},
      resources: new Map(),
      title: marker ? 'bfcache' : '',
      html: marker
        ? `<p id="bfcache-marker"></p><script>globalThis.__bfcacheMarker=${q(marker)}</script>`
        : '<p>document</p>',
    });
  }

  function loaded(doc) {
    if (doc.marker) doc.realm.sessionStorage.setItem('bfcache-marker', doc.marker.__bfcacheMarker);
  }

  function command(session, method, params) {
    const { target } = session;
    const root = target.root;
    const doc = root.doc;
    const framed = (origin) =>
      frames(root).some((f) => f.doc.origin === origin) ||
      fail('Frame not found for the given storage id');
    switch (method) {
      case 'DOM.enable':
        session.dom = true;
        return {};
      case 'CSS.enable':
        session.css = true;
        for (const el of doc.nodes) sheet(target, (s) => s === session, root, doc, el);
        return {};
      case 'CSS.disable':
        session.css = false;
        return {};
      case 'DOMStorage.enable':
        session.storage = true;
        return {};
      case 'Page.startScreencast':
        if (session.cast) fail('Screencast is already active');
        session.cast = true;
        cast(target);
        return {};
      case 'Page.stopScreencast':
        session.cast = false;
        return {};
      case 'Page.getResourceTree':
        if (!open(method)) fail('closed');
        return {
          frameTree: {
            frame: { id: root.id, url: doc.url },
            resources: [...doc.resources.keys()].map((url) => ({ url, type: 'Script' })),
          },
        };
      case 'Page.getResourceContent': {
        const content = params.url === doc.url ? doc.html : doc.resources.get(params.url);
        if (!open(method) || content === undefined) fail('No resource with given URL found');
        return { content, base64Encoded: false };
      }
      case 'DOM.getDocument':
        if (!open(method)) fail('closed');
        session.domDoc = doc;
        return {
          root: {
            nodeId: 1,
            documentURL: doc.url,
            children: doc.nodes.map((n, i) => ({
              nodeId: i + 2,
              nodeName: n.tag.toUpperCase(),
              attributes: ['id', n.id ?? ''],
              children: n.textContent ? [{ nodeValue: n.textContent }] : [],
            })),
          },
        };
      case 'DOM.querySelector': {
        const at =
          session.domDoc === doc ? doc.nodes.findIndex((n) => `#${n.id}` === params.selector) : -1;
        if (at < 0) fail('Could not find node with given id');
        return { nodeId: at + 2 };
      }
      case 'DOM.setAttributeValue':
        if (open(method) && session.domDoc === doc)
          doc.nodes[params.nodeId - 2].attrs[params.name] = params.value;
        return {};
      case 'Page.setDocumentContent':
        if (open(method)) doc.html = params.html;
        return {};
      case 'Accessibility.getFullAXTree':
        return {
          nodes: open(method)
            ? doc.nodes
                .filter((n) => n.textContent)
                .map((n, i) => ({ nodeId: `${i + 2}`, name: { value: n.textContent } }))
            : [],
        };
      case 'DOMStorage.getDOMStorageItems': {
        const { securityOrigin, isLocalStorage } = params.storageId;
        framed(securityOrigin);
        const all = isLocalStorage ? locals : (target.storage ??= new Map());
        const shown = open(isLocalStorage ? 'localStorage' : 'sessionStorage');
        return { entries: shown ? [...area(all, securityOrigin)] : [] };
      }
      case 'IndexedDB.requestDatabaseNames':
        framed(params.securityOrigin);
        return {
          databaseNames: open(method) ? [...area(databases, params.securityOrigin).keys()] : [],
        };
      case 'IndexedDB.requestData': {
        framed(params.securityOrigin);
        if (params.indexName !== undefined) fail('Could not get index');
        const db = area(databases, params.securityOrigin).get(params.databaseName);
        const store = db?.get(params.objectStoreName) ?? fail('Could not get object store');
        const entries = open(method) ? [...store] : [];
        return {
          objectStoreDataEntries: entries.map(([key, value]) => ({
            key: { type: 'string', value: key },
            primaryKey: { type: 'string', value: key },
            value: { type: 'string', value },
          })),
          hasMore: false,
        };
      }
      case 'CacheStorage.requestCacheNames':
        framed(params.securityOrigin);
        return {
          caches: open(method)
            ? [...area(stores, params.securityOrigin).keys()].map((cacheName) => ({
                cacheId: `${params.securityOrigin}/|${cacheName}`,
                securityOrigin: params.securityOrigin,
                cacheName,
              }))
            : [],
        };
      case 'CacheStorage.requestEntries':
      case 'CacheStorage.requestCachedResponse': {
        const [origin, name] = params.cacheId.split('/|');
        framed(origin);
        const entries = stores.get(origin)?.get(name) ?? fail('Invalid cache id');
        if (method === 'CacheStorage.requestEntries')
          return {
            cacheDataEntries: open(method)
              ? [...entries.keys()].map((requestURL) => ({ requestURL }))
              : [],
            returnCount: entries.size,
          };
        if (!open(method) || !entries.has(params.requestURL)) fail('Entry not found');
        return { response: { body: btoa(entries.get(params.requestURL)) } };
      }
      case 'HeapProfiler.takeHeapSnapshot': {
        const strings = open(method)
          ? Object.values(doc.realm).filter((v) => typeof v === 'string')
          : [];
        const text = JSON.stringify({ strings });
        for (const chunk of [text.slice(0, text.length / 2), text.slice(text.length / 2)])
          session.conn.events.push({
            method: 'HeapProfiler.addHeapSnapshotChunk',
            params: { chunk },
            sessionId: session.id,
          });
        return {};
      }
      case 'Page.captureScreenshot': {
        const { clip } = params;
        return {
          data: clip
            ? image(clip.width, clip.height, painted(doc) && open(method), clip, 1)
            : image(view, view, painted(doc)),
        };
      }
      case 'Page.printToPDF': {
        const links = open(method)
          ? doc.nodes.filter((n) => n.tag === 'a').map((n) => `<< /URI (${n.href}) >>`)
          : [];
        return { data: btoa(['%PDF-1.4', ...links, '%%EOF'].join('\n')) };
      }
      case 'Input.dispatchMouseEvent':
        if (open(method) && params.type === 'mousePressed') fire(doc, 'mousedown', {});
        return {};
      case 'Input.dispatchKeyEvent':
        if (open(method) && params.type === 'keyDown') {
          fire(doc, 'keydown', { key: params.key });
          if (doc.active && params.text) doc.active.value += params.text;
        }
        return {};
      case 'Input.insertText':
        if (open(method) && doc.active) doc.active.value += params.text;
        return {};
      default:
        return undefined;
    }
  }

  return { cast, command, document, extend, init, loaded };
}
