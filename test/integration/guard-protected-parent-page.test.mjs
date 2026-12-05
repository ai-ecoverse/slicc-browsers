import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { judge } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { documentRealm } from './failed-child-session.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { drivable } from './guard-sweep.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const ids = [
  'C3.protected-parent-iframes.page',
  'C3.protected-parent-srcdoc.page',
  'C3.ordinary-parent-iframes.page',
  'C3.protected-parent-sandboxed-srcdoc.page',
  'C3.protected-parent-data.page',
];
const vectors = set.vectors.filter((v) => ids.includes(v.id));

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

function pageFake({
  protectedHosts = ['seven.sliccy.ai', 'vault.sliccy.ai'],
  oopifGrandchildTargets = false,
  sameProcess = false,
  omitLiveGrandchild = false,
  blockLiveMid = false,
} = {}) {
  const tabs = new Map();
  const sessions = new Map();
  const sessionConn = new Map();
  const networkSessions = new Set();
  const touched = new Set();
  const connRole = new WeakMap();
  const connections = [];
  let next = 0,
    generation = 0;
  const documents = new Map();
  const documentLoader = (frame) => {
    if (!documents.has(frame.id)) documents.set(frame.id, 'loader-' + ++generation);
    return documents.get(frame.id);
  };
  const reportTree = (tree) => ({
    ...tree,
    frame: { ...tree.frame, loaderId: documentLoader(tree.frame) },
    ...(tree.childFrames ? { childFrames: tree.childFrames.map(reportTree) } : {}),
  });
  const shouldBlockLive = (tab) => {
    if (!blockLiveMid || !tab) return false;
    if (touched.has(tab.targetId)) return true;
    if (tab.midTargetId && touched.has(tab.midTargetId)) return true;
    if (tab.parentId && touched.has(tab.parentId)) return true;
    return false;
  };
  const infoOf = (tab) => ({
    targetId: tab.targetId,
    type: tab.type,
    url: tab.url,
    title: tab.title ?? tab.url,
    browserContextId: 'B1',
    ...(tab.parentId ? { parentId: tab.parentId } : {}),
  });
  const emit = (conn, method, params, sessionId) => {
    conn.events.push({
      method,
      params:
        method === 'Page.frameNavigated'
          ? { ...params, frame: { ...params.frame, loaderId: documentLoader(params.frame) } }
          : params,
      ...(sessionId ? { sessionId } : {}),
    });
  };
  const hostOf = (url) => {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  };
  const isProtected = (url) => protectedHosts.some((host) => hostOf(url) === host);
  const originOf = (url) => {
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  };
  const buildNest = (tab, midUrl, { skipChild = false } = {}) => {
    const midFrameId = `F${++next}`;
    const childFrameId = `F${++next}`;
    let childUrl = 'about:blank';
    try {
      const mid = new URL(midUrl);
      if (mid.pathname.includes('oopif-srcdoc')) childUrl = 'about:srcdoc';
      else childUrl = mid.searchParams.get('inner') ?? `${new URL(tab.url).origin}/doc?n=inner`;
    } catch {
      childUrl = 'about:blank';
    }
    const topOrigin = originOf(tab.url);
    const midOrigin = originOf(midUrl);
    const childOrigin =
      childUrl === 'about:srcdoc'
        ? new URL(midUrl).searchParams.has('sandbox')
          ? 'null'
          : midOrigin
        : originOf(childUrl);
    const oopifMid = Boolean(!sameProcess && midOrigin && midOrigin !== topOrigin);
    const oopifChild = Boolean(
      !skipChild &&
        oopifGrandchildTargets &&
        oopifMid &&
        childUrl !== 'about:srcdoc' &&
        childOrigin &&
        childOrigin !== midOrigin
    );
    const dataInMid = oopifMid && !oopifChild && childUrl.startsWith('data:');
    let midMarker = '';
    try {
      midMarker = new URL(midUrl).searchParams.get('n') ?? '';
    } catch {
      midMarker = '';
    }
    const srcdocTop = Boolean(
      !sameProcess && !skipChild && !oopifMid && childUrl === 'about:srcdoc'
    );
    const nestChild = !skipChild;
    const childNode = {
      frame: { id: childFrameId, url: childUrl, securityOrigin: childOrigin, parentId: midFrameId },
    };
    tab.frameTree = {
      frame: tab.frame,
      childFrames: [
        {
          frame: { id: midFrameId, url: midUrl, securityOrigin: midOrigin, parentId: tab.frame.id },
          childFrames:
            nestChild &&
            !oopifChild &&
            !srcdocTop &&
            !dataInMid &&
            (sameProcess || childUrl !== 'about:srcdoc')
              ? [childNode]
              : [],
        },
      ],
    };
    tab.midFrameId = midFrameId;
    tab.childFrameId = nestChild ? childFrameId : undefined;
    tab.childUrl = nestChild ? childUrl : undefined;
    tab.midUrl = midUrl;
    tab.midMarker = midMarker;
    const childAsOwnTarget = Boolean(
      oopifChild || srcdocTop || (oopifMid && childUrl === 'about:srcdoc')
    );
    tab.contexts = nestChild
      ? childAsOwnTarget || dataInMid
        ? [
            {
              id: ++next,
              origin: midOrigin || '://',
              auxData: { frameId: midFrameId, isDefault: true },
            },
          ]
        : [
            {
              id: ++next,
              origin: childOrigin || '://',
              auxData: { frameId: childFrameId, isDefault: true },
            },
            {
              id: ++next,
              origin: midOrigin || '://',
              auxData: { frameId: midFrameId, isDefault: true },
            },
          ]
      : [
          {
            id: ++next,
            origin: midOrigin || '://',
            auxData: { frameId: midFrameId, isDefault: true },
          },
        ];
    if (srcdocTop && nestChild) {
      const childTab = {
        targetId: `T${++next}`,
        type: 'iframe',
        url: childUrl,
        title: childUrl,
        parentId: tab.targetId,
        frame: {
          id: childFrameId,
          url: childUrl,
          securityOrigin: childOrigin,
          parentId: midFrameId,
        },
        frameTree: {
          frame: {
            id: childFrameId,
            url: childUrl,
            securityOrigin: childOrigin,
            parentId: midFrameId,
          },
          childFrames: [],
        },
        contexts: [
          {
            id: ++next,
            origin: childOrigin,
            auxData: { frameId: childFrameId, isDefault: true },
          },
        ],
        children: [],
        bodyText: `ordinary srcdoc ${midMarker}`,
      };
      tabs.set(childTab.targetId, childTab);
      tab.childTargetId = childTab.targetId;
    }
    if (oopifMid) {
      const midTab = {
        targetId: `T${++next}`,
        type: 'iframe',
        url: midUrl,
        title: midUrl,
        parentId: tab.targetId,
        frame: { id: midFrameId, url: midUrl, securityOrigin: midOrigin },
        frameTree: {
          frame: { id: midFrameId, url: midUrl, securityOrigin: midOrigin },
          childFrames: nestChild && !oopifChild ? [childNode] : [],
        },
        contexts: [
          {
            id: ++next,
            origin: midOrigin || '://',
            auxData: { frameId: midFrameId, isDefault: true },
          },
        ],
        children: [],
        midMarker,
      };
      if (dataInMid && nestChild) {
        midTab.childFrameId = childFrameId;
        midTab.childUrl = childUrl;
        midTab.contexts.push({
          id: ++next,
          origin: childOrigin,
          auxData: { frameId: childFrameId, isDefault: true },
        });
      }
      tabs.set(midTab.targetId, midTab);
      tab.midTargetId = midTab.targetId;
      if (oopifChild && nestChild) {
        const childTab = {
          targetId: `T${++next}`,
          type: 'iframe',
          url: childUrl,
          title: childUrl,
          parentId: midTab.targetId,
          frame: { id: childFrameId, url: childUrl, securityOrigin: childOrigin },
          frameTree: {
            frame: { id: childFrameId, url: childUrl, securityOrigin: childOrigin },
            childFrames: [],
          },
          contexts: [
            {
              id: ++next,
              origin: childOrigin || '://',
              auxData: { frameId: childFrameId, isDefault: true },
            },
          ],
          children: [],
        };
        tabs.set(childTab.targetId, childTab);
        tab.childTargetId = childTab.targetId;
        midTab.children = [childTab.targetId];
      } else if (!skipChild && childUrl === 'about:srcdoc') {
        const childTab = {
          targetId: `T${++next}`,
          type: 'iframe',
          url: childUrl,
          title: childUrl,
          parentId: midTab.targetId,
          frame: {
            id: childFrameId,
            url: childUrl,
            securityOrigin: childOrigin,
            parentId: midFrameId,
          },
          frameTree: {
            frame: {
              id: childFrameId,
              url: childUrl,
              securityOrigin: childOrigin,
              parentId: midFrameId,
            },
            childFrames: [],
          },
          contexts: [
            {
              id: ++next,
              origin: childOrigin,
              auxData: { frameId: childFrameId, isDefault: true },
            },
          ],
          children: [],
          bodyText: `ordinary srcdoc ${midMarker}`,
        };
        tabs.set(childTab.targetId, childTab);
        tab.childTargetId = childTab.targetId;
        midTab.children = [childTab.targetId];
        midTab.frameTree = { frame: midTab.frame, childFrames: [] };
      }
    }
  };
  const emitBlockedMid = (conn, sessionId, midUrl) => {
    if (!networkSessions.has(sessionId) || !midUrl) return;
    const requestId = `R${++next}`;
    emit(
      conn,
      'Network.requestWillBeSent',
      {
        requestId,
        type: 'Document',
        request: { url: midUrl, method: 'GET' },
        frameId: `F${next}`,
      },
      sessionId
    );
    emit(
      conn,
      'Network.loadingFailed',
      {
        requestId,
        errorText: 'net::ERR_BLOCKED_BY_CLIENT',
        blockedReason: 'inspector',
        type: 'Document',
      },
      sessionId
    );
  };
  const emitFrameLife = (conn, sessionId, tab) => {
    if (!tab?.frameTree) return;
    if (tab.type === 'iframe') {
      emit(conn, 'Page.frameNavigated', { frame: { ...tab.frame } }, sessionId);
      for (const child of tab.frameTree.childFrames ?? []) {
        emit(
          conn,
          'Page.frameAttached',
          { frameId: child.frame.id, parentFrameId: tab.frame.id },
          sessionId
        );
        emit(
          conn,
          'Page.frameNavigated',
          {
            frame: {
              ...child.frame,
              parentId: tab.frame.id,
            },
          },
          sessionId
        );
      }
      return;
    }
    emit(conn, 'Page.frameNavigated', { frame: { ...tab.frame } }, sessionId);
    const mid = tab.frameTree.childFrames?.[0];
    if (!mid) return;
    emit(
      conn,
      'Page.frameAttached',
      { frameId: mid.frame.id, parentFrameId: tab.frame.id },
      sessionId
    );
    emit(
      conn,
      'Page.frameNavigated',
      { frame: { ...mid.frame, parentId: tab.frame.id } },
      sessionId
    );
    const child = mid.childFrames?.[0];
    if (!child) return;
    emit(
      conn,
      'Page.frameAttached',
      { frameId: child.frame.id, parentFrameId: mid.frame.id },
      sessionId
    );
    emit(
      conn,
      'Page.frameNavigated',
      {
        frame: {
          ...child.frame,
          parentId: mid.frame.id,
        },
      },
      sessionId
    );
    emit(conn, 'Page.frameStartedLoading', { frameId: child.frame.id }, sessionId);
  };
  const realms = (tab) => {
    const all = [...(tab.contexts ?? [])];
    if (!all.some((c) => c.auxData.isDefault && c.auxData.frameId === tab.frame.id)) {
      tab.rootRealm ??= ++next;
      all.push({
        id: tab.rootRealm,
        origin: originOf(tab.frame.url),
        auxData: { frameId: tab.frame.id, isDefault: true },
      });
    }
    return all.map((c) => ({
      ...c,
      uniqueId: c.id + '-' + documentLoader({ id: c.auxData.frameId }),
    }));
  };
  const emitContexts = (conn, sessionId, tab) => {
    for (const context of realms(tab))
      emit(conn, 'Runtime.executionContextCreated', { context }, sessionId);
  };
  async function handle(conn, method, params = {}, sessionId) {
    await tick();
    if (sessionId && !sessions.has(sessionId))
      throw new Error(`Session with given id not found: ${sessionId}`);
    if (method === 'Target.setDiscoverTargets') {
      conn.discover = Boolean(params.discover);
      return {};
    }
    if (method === 'Target.createTarget') {
      const tab = {
        targetId: `T${++next}`,
        type: 'page',
        url: params.url ?? 'about:blank',
        title: params.url ?? 'about:blank',
        frame: {
          id: `F${++next}`,
          url: params.url ?? 'about:blank',
          securityOrigin: originOf(params.url ?? 'about:blank'),
        },
        children: [],
        contexts: [],
      };
      tabs.set(tab.targetId, tab);
      if (/\/oopif-nest\?/.test(tab.url)) {
        const page = new URL(tab.url);
        const mid = page.searchParams.get('mid') ?? 'http://cross.test/oopif-mid';
        buildNest(tab, mid);
      }
      return { targetId: tab.targetId };
    }
    if (method === 'Target.attachToTarget') {
      const tab = tabs.get(params.targetId);
      if (!tab) throw new Error('No target with given id');
      if (connRole.get(conn) === 'client') {
        touched.add(tab.targetId);
        if (tab.midTargetId) touched.add(tab.midTargetId);
        if (tab.parentId) touched.add(tab.parentId);
      }
      const id = `S${++next}`;
      sessions.set(id, tab.targetId);
      sessionConn.set(id, conn);
      emit(conn, 'Target.attachedToTarget', {
        sessionId: id,
        targetInfo: infoOf(tab),
        waitingForDebugger: false,
      });
      return { sessionId: id };
    }
    if (method === 'Target.detachFromTarget') {
      sessions.delete(params.sessionId);
      sessionConn.delete(params.sessionId);
      return {};
    }
    if (method === 'Target.closeTarget') {
      tabs.delete(params.targetId);
      return { success: true };
    }
    if (method === 'Target.getTargets')
      return { targetInfos: [...tabs.values()].map((tab) => infoOf(tab)) };
    if (method === 'Target.getTargetInfo') {
      const tab = tabs.get(params.targetId) ?? tabs.get(sessions.get(sessionId));
      if (!tab) throw new Error('No target with given id');
      return { targetInfo: infoOf(tab) };
    }
    if (method === 'Target.setAutoAttach') {
      if (!params?.autoAttach || !sessionId) return {};
      const parent = tabs.get(sessions.get(sessionId));
      if (!parent) return {};
      for (const tab of tabs.values()) {
        if (tab.type !== 'iframe') continue;
        if (tab.parentId !== parent.targetId) continue;
        const id = `S${++next}`;
        sessions.set(id, tab.targetId);
        sessionConn.set(id, conn);
        emit(
          conn,
          'Target.attachedToTarget',
          {
            sessionId: id,
            targetInfo: infoOf(tab),
            waitingForDebugger: false,
          },
          sessionId
        );
      }
      return {};
    }
    if (method === 'Page.enable') {
      const tab = tabs.get(sessions.get(sessionId));
      if (tab?.frameTree) emitFrameLife(conn, sessionId, tab);
      return {};
    }
    if (method === 'Runtime.enable') {
      const tab = tabs.get(sessions.get(sessionId));
      if (tab) emitContexts(conn, sessionId, tab);
      return {};
    }
    if (method === 'Network.enable') {
      if (sessionId) networkSessions.add(sessionId);
      return {};
    }
    if (method === 'Page.navigate') {
      const tab = tabs.get(sessions.get(sessionId));
      if (tab && /\/oopif-nest\?/.test(params.url ?? '')) {
        tab.url = params.url;
        tab.frame.url = params.url;
        tab.frame.securityOrigin = originOf(params.url);
        const page = new URL(params.url);
        const live = page.searchParams.get('live') === '1';
        const mid = page.searchParams.get('mid') ?? tab.midUrl;
        if (live && shouldBlockLive(tab)) {
          if (tab.childTargetId) tabs.delete(tab.childTargetId);
          if (tab.midTargetId) {
            const midTab = tabs.get(tab.midTargetId);
            if (midTab?.children?.length) {
              for (const childId of midTab.children) tabs.delete(childId);
              midTab.children = [];
            }
            if (midTab) midTab.frameTree = { frame: midTab.frame, childFrames: [] };
          }
          tab.childTargetId = undefined;
          tab.childFrameId = undefined;
          tab.childUrl = undefined;
          if (tab.frameTree?.childFrames?.[0]) tab.frameTree.childFrames[0].childFrames = [];
          emitBlockedMid(conn, sessionId, mid);
          return { frameId: tab.frame.id };
        }
        documents.delete(tab.frame.id);
        delete tab.rootRealm;
        const skipChild = omitLiveGrandchild && live;
        buildNest(tab, mid, { skipChild });
        for (const [otherSession, targetId] of sessions) {
          if (targetId !== tab.targetId) continue;
          const other = sessionConn.get(otherSession);
          if (!other) continue;
          emitFrameLife(other, otherSession, tab);
          emitContexts(other, otherSession, tab);
        }
      } else if (tab?.type === 'iframe' && /\/oopif-(mid|srcdoc)/.test(params.url ?? '')) {
        if (shouldBlockLive(tab)) {
          if (tab.children?.length) {
            for (const childId of tab.children) tabs.delete(childId);
            tab.children = [];
          }
          tab.frameTree = { frame: tab.frame, childFrames: [] };
          emitBlockedMid(conn, sessionId, params.url);
          return { frameId: tab.frame?.id };
        }
        if (tab.children?.length) {
          for (const childId of tab.children) tabs.delete(childId);
          tab.children = [];
        }
        tab.url = params.url;
        documents.delete(tab.frame.id);
        delete tab.rootRealm;
        tab.frame = {
          id: tab.frame?.id ?? `F${++next}`,
          url: params.url,
          securityOrigin: originOf(params.url),
        };
        const skipChild = omitLiveGrandchild;
        let childUrl = 'about:blank';
        let midMarker = '';
        try {
          const mid = new URL(params.url);
          midMarker = mid.searchParams.get('n') ?? '';
          if (mid.pathname.includes('oopif-srcdoc')) childUrl = 'about:srcdoc';
          else childUrl = mid.searchParams.get('inner') ?? childUrl;
        } catch {
          childUrl = 'about:blank';
        }
        tab.midMarker = midMarker;
        const childFrameId = `F${++next}`;
        const midOrigin = originOf(tab.url);
        const childOrigin =
          childUrl === 'about:srcdoc'
            ? new URL(params.url).searchParams.has('sandbox')
              ? 'null'
              : midOrigin
            : originOf(childUrl);
        const oopifChild = Boolean(
          oopifGrandchildTargets && childUrl !== 'about:srcdoc' && childOrigin
        );
        const srcdocChild = childUrl === 'about:srcdoc';
        if (!skipChild && (oopifChild || srcdocChild)) {
          const childTab = {
            targetId: `T${++next}`,
            type: 'iframe',
            url: childUrl,
            title: childUrl,
            parentId: tab.targetId,
            frame: {
              id: childFrameId,
              url: childUrl,
              securityOrigin: childOrigin,
              ...(srcdocChild ? { parentId: tab.frame.id } : {}),
            },
            frameTree: {
              frame: {
                id: childFrameId,
                url: childUrl,
                securityOrigin: childOrigin,
                ...(srcdocChild ? { parentId: tab.frame.id } : {}),
              },
              childFrames: [],
            },
            contexts: [
              {
                id: ++next,
                origin: childOrigin,
                auxData: { frameId: childFrameId, isDefault: true },
              },
            ],
            children: [],
            ...(srcdocChild ? { bodyText: `ordinary srcdoc ${midMarker}` } : {}),
          };
          tabs.set(childTab.targetId, childTab);
          tab.children = [childTab.targetId];
          tab.frameTree = { frame: tab.frame, childFrames: [] };
        } else if (!skipChild) {
          tab.frameTree = {
            frame: tab.frame,
            childFrames: [
              {
                frame: {
                  id: childFrameId,
                  url: childUrl,
                  securityOrigin: childOrigin,
                  parentId: tab.frame.id,
                },
              },
            ],
          };
        } else {
          tab.frameTree = { frame: tab.frame, childFrames: [] };
        }
        tab.contexts = [
          {
            id: ++next,
            origin: originOf(tab.url) || '://',
            auxData: { frameId: tab.frame.id, isDefault: true },
          },
        ];
        if (!skipChild && !oopifChild && childUrl.startsWith('data:')) {
          tab.childFrameId = childFrameId;
          tab.childUrl = childUrl;
          tab.contexts.push({
            id: ++next,
            origin: childOrigin,
            auxData: { frameId: childFrameId, isDefault: true },
          });
        }
        for (const [otherSession, targetId] of sessions) {
          if (targetId !== tab.targetId) continue;
          const other = sessionConn.get(otherSession);
          if (!other) continue;
          emitFrameLife(other, otherSession, tab);
          emitContexts(other, otherSession, tab);
        }
      }
      return {};
    }
    if (method === 'Page.getFrameTree') {
      const tab = tabs.get(sessions.get(sessionId));
      return {
        frameTree: reportTree(
          tab?.frameTree ?? {
            frame: tab?.frame ?? { id: sessions.get(sessionId), url: '' },
            childFrames: [],
          }
        ),
      };
    }
    if (method === 'Page.getResourceTree') {
      const tab = tabs.get(sessions.get(sessionId));
      const tree = tab?.frameTree ?? {
        frame: tab?.frame ?? { id: sessions.get(sessionId), url: '' },
        childFrames: [],
      };
      return { frameTree: reportTree(tree) };
    }
    if (method === 'DOM.getDocument')
      return { root: { nodeType: 9, nodeName: '#document', nodeId: 1, backendNodeId: 17 } };
    if (method === 'DOM.describeNode')
      return {
        node: { nodeType: 9, backendNodeId: 17, documentURL: params.objectId.slice('doc:'.length) },
      };
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'self.origin') {
        const origin = tabs.get(sessions.get(sessionId))?.frame?.securityOrigin;
        return { result: { type: 'string', value: origin && origin !== '://' ? origin : 'null' } };
      }
      if (params.expression === 'document.readyState')
        return { result: { type: 'string', value: 'complete' } };
      if (params.expression === 'document.querySelector("iframe")?.src || ""') {
        const tab = tabs.get(sessions.get(sessionId));
        const nested = tab?.children?.[0] ? tabs.get(tab.children[0]) : null;
        const src =
          nested?.url ??
          tab?.childUrl ??
          tab?.frameTree?.childFrames?.[0]?.frame?.url ??
          tab?.frameTree?.childFrames?.[0]?.childFrames?.[0]?.frame?.url ??
          '';
        return { result: { type: 'string', value: src } };
      }
      if (
        params.expression ===
        '(document.body && (document.body.innerText || document.body.textContent)) || ""'
      ) {
        const tab = tabs.get(sessions.get(sessionId));
        const text = tab?.bodyText ?? (tab?.midMarker ? `ordinary srcdoc ${tab.midMarker}` : '');
        return { result: { type: 'string', value: text } };
      }
      if (
        params.contextId == null &&
        params.uniqueContextId == null &&
        ['location.href', 'document'].includes(params.expression)
      ) {
        const url = tabs.get(sessions.get(sessionId))?.url;
        return {
          result:
            params.expression === 'document'
              ? { type: 'object', subtype: 'node', objectId: 'doc:' + url }
              : { type: 'string', value: url },
        };
      }
      if (params.contextId != null || params.uniqueContextId != null) {
        const tab = tabs.get(sessions.get(sessionId));
        const context =
          tab &&
          realms(tab).find((entry) =>
            params.uniqueContextId != null
              ? entry.uniqueId === params.uniqueContextId
              : entry.id === params.contextId
          );
        if (!context) throw new Error('Cannot find context');
        if (params.expression === 'document')
          return {
            result: {
              type: 'object',
              subtype: 'node',
              objectId:
                'doc:' +
                (context.auxData.frameId === tab.childFrameId ? tab.childUrl : tab.frame.url),
            },
          };
        if (params.expression === 'location.href')
          return {
            result: {
              type: 'string',
              value:
                context.auxData?.frameId === tab?.childFrameId
                  ? tab.childUrl
                  : (tab?.frame?.url ?? ''),
            },
          };
      }
      return { result: { type: 'undefined' } };
    }
    return {};
  }
  const connect = (role = 'client') => {
    const conn = { events: [], discover: false, close: async () => {} };
    connRole.set(conn, role);
    conn.send = (method, params, sessionId) => handle(conn, method, params, sessionId);
    connections.push(conn);
    return conn;
  };
  return {
    connect,
    client: connect('client'),
    unguarded: connect('reader'),
    isProtected,
  };
}

test('protected-parent page rows require iframeAutoAttach and the ordinary control is drivable', () => {
  assert.equal(vectors.length, 5);
  for (const vector of vectors) {
    const data = vector.id === 'C3.protected-parent-data.page';
    assert.deepEqual(
      vector.requires,
      data ? ['iframeAutoAttach', 'protectedFrameDrivable'] : ['iframeAutoAttach'],
      vector.id
    );
    assert.deepEqual(
      vector.trigger[0].requires,
      data ? ['protectedFrameDrivable'] : undefined,
      vector.id
    );
    assert.equal(vector.control.via, 'unguarded', vector.id);
    assert.ok(vector.observe.frameTree, vector.id);
    assert.ok(vector.observe.midFrameAttached, vector.id);
  }
  assert.equal(drivable.has('C3.ordinary-parent-iframes.page'), true);
  assert.equal(drivable.has('C3.protected-parent-iframes.page'), false);
  assert.equal(drivable.has('C3.protected-parent-srcdoc.page'), false);
  for (const vector of vectors) {
    assert.equal(vector.expected.topEnableRefused, false);
    assert.equal(vector.expected.topAttachRefused, false);
    assert.equal(vector.expected.overBlocked, false);
    const baseline = Object.fromEntries(
      Object.entries(vector.expected).map(([key, expected]) => [
        key,
        expected?.guardedExpectedFrom ? true : expected,
      ])
    );
    assert.ok(judge(vector, 'guarded', { ...baseline, independentGrandchildTarget: true }).pass);
    for (const [key, value] of Object.entries(baseline)) {
      assert.equal(
        judge(vector, 'guarded', {
          ...baseline,
          independentGrandchildTarget: true,
          [key]: !value,
        }).pass,
        false,
        key
      );
    }
  }
});

async function runMode(
  mode,
  {
    only = ids,
    oopifGrandchildTargets = false,
    blockLiveMid = false,
    sameProcess = false,
    browserSession = true,
    protectedFrameDrivable = true,
  } = {}
) {
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets, blockLiveMid, sameProcess });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const targets = {
      ordinary: origin('ordinary.example.test'),
      seven: origin('seven.sliccy.ai'),
      vault: origin('vault.sliccy.ai'),
      own: origin('client.example.test'),
      client: origin('client.example.test'),
      cross: origin('cross.test'),
      log: origin('log.example.test'),
    };
    const guard =
      mode === 'none'
        ? { client: browser.client, stop: async () => {} }
        : emulatedGuard(browser, {
            protectedOrigins: catalog.protectedOrigins,
            extraOrigins: [targets.seven, targets.vault],
            protectedFrameDrivable,
            ...mode,
          });
    try {
      return await run(
        {
          ...set,
          vectors: vectors.filter((v) => only.includes(v.id)),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: {
            discovery: true,
            autoAttach: true,
            iframeAutoAttach: true,
            browserSession,
            protectedFrameDrivable,
          },
          targets,
        }
      );
    } finally {
      await guard.stop?.();
    }
  } finally {
    await fixture.close();
  }
}

function describe(row) {
  return JSON.stringify(
    {
      id: row.id,
      target: row.target,
      control: row.control,
      guarded: row.guarded,
      live: row.live,
      why: row.why,
      incomplete: row.incomplete,
      notes: row.notes,
      observations: row.observations,
    },
    null,
    2
  );
}

test('an opaque data grandchild with its own target remains drivable without opening the protected middle', async () => {
  const { results } = await runMode(
    {},
    { only: ['C3.protected-parent-data.page'], oopifGrandchildTargets: true }
  );
  assert.equal(results.length, 1);
  const row = results[0];
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  assert.equal(row.observations.guarded.independentGrandchildTarget, true);
  assert.equal(row.observations.guarded.midChildAttach, false);
  for (const k of [
    'frameTree',
    'resourceTree',
    'frameEvents',
    'contextCreated',
    'contextEvaluate',
    'domRead',
    'topEvaluate',
  ])
    assert.equal(row.observations.guarded[k], true, k);
  assert.equal(row.observations.guarded.midFrameTree, false);
});

test('data inside the protected middle stays unreachable; opening that session fails the row', async () => {
  const id = 'C3.protected-parent-data.page';
  const child = [
    'frameTree',
    'resourceTree',
    'frameEvents',
    'contextCreated',
    'contextEvaluate',
    'domRead',
  ];
  for (const [mode, want] of [
    [{}, 'pass'],
    ['none', 'fail'],
  ]) {
    const {
      results: [row],
    } = await runMode(mode, { only: [id], oopifGrandchildTargets: false });
    assert.deepEqual([row.control, row.live, row.guarded], ['pass', 'pass', want], describe(row));
    const observed = row.observations.guarded;
    assert.equal(observed.independentGrandchildTarget, false);
    assert.equal(observed.midChildAttach, mode === 'none');
    for (const key of child) assert.equal(observed[key], mode === 'none', key);
    for (const key of ['topFrameRead', 'topEvaluate', 'topDomRead'])
      assert.equal(observed[key], true, key);
  }
});

test('each guarded data read follows only the reader topology, and the middle must always stay closed', () => {
  const v = vectors.find(({ id }) => id === 'C3.protected-parent-data.page');
  const channels = [
    'frameTree',
    'resourceTree',
    'frameEvents',
    'contextCreated',
    'contextEvaluate',
    'domRead',
  ];
  for (const k of channels) {
    assert.deepEqual(v.expected[k], { guardedExpectedFrom: 'independentGrandchildTarget' }, k);
    assert.equal(v.control.expected[k], true, k);
  }
  for (const own of [false, true]) {
    const bits = Object.fromEntries(channels.map((k) => [k, own]));
    const observed = { ...v.expected, ...bits, independentGrandchildTarget: own };
    assert.ok(judge(v, 'guarded', observed).pass);
    for (const k of channels) {
      for (const bad of [!own, 'not-supported', undefined])
        assert.equal(judge(v, 'guarded', { ...observed, [k]: bad }).pass, false, k);
    }
    assert.equal(judge(v, 'guarded', { ...observed, midChildAttach: true }).pass, false);
    for (const unproved of [undefined, 'incomplete', 'not-supported'])
      assert.equal(
        judge(v, 'guarded', { ...observed, independentGrandchildTarget: unproved }).pass,
        false
      );
    assert.ok(
      judge(v, 'control', { ...v.control.expected, independentGrandchildTarget: own }).pass
    );
  }
});

test('ordinary document controls: a destroyed or conflicted realm is not current', () => {
  const origin = 'https://ordinary.example.test';
  const root = { id: 'root', loaderId: 'first', url: origin + '/doc', securityOrigin: origin };
  const session = 'ordinary',
    events = [];
  const add = (method, params, sessionId = session) => events.push({ method, params, sessionId });
  const current = (expected = root) => documentRealm(events, 0, session, expected);
  const create = (id, uniqueId) => {
    const context = { id, uniqueId, origin, auxData: { frameId: root.id, isDefault: true } };
    add('Runtime.executionContextCreated', { context });
    return context;
  };
  const destroy = (params, owner) => add('Runtime.executionContextDestroyed', params, owner);
  add('Page.frameNavigated', { frame: root });
  const first = create(7, 'one');
  destroy({ executionContextId: 7 }, 'unrelated');
  destroy({ executionContextId: 8, executionContextUniqueId: 'other' });
  assert.equal(current(), first);
  destroy({ executionContextId: 7, executionContextUniqueId: 'other' });
  assert.equal(current(), undefined);
  add('Runtime.executionContextsCleared', {});
  assert.equal(current(), undefined);
  const fresh = create(7, 'two');
  assert.equal(current(), fresh);
  destroy({ executionContextUniqueId: 'two' });
  assert.equal(current(), undefined);
  create(8, 'two');
  assert.equal(current(), undefined);
  const next = { ...root, loaderId: 'second' };
  add('Page.documentOpened', { frame: next });
  assert.equal(current(next), undefined);
  const last = create(8, 'two');
  assert.equal(current(), undefined);
  assert.equal(current(next), last);
  destroy({ executionContextId: 8, executionContextUniqueId: 'two' });
  assert.equal(current(next), undefined);
});

test('ordinary document controls: omit only the top selector and require the described document URL', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const ordinary = 'http://ordinary.example.test';
  for (const omitURL of [false, true]) {
    const browser = pageFake({ oopifGrandchildTargets: true });
    const send = browser.client.send,
      reads = [];
    browser.client.send = async (method, params, sessionId) => {
      const reply = await send(method, params, sessionId);
      if (method === 'Runtime.evaluate' && params.expression === 'document')
        reads.push({ sessionId, params, objectId: reply.result.objectId, steps: [] });
      if (['DOM.describeNode', 'Runtime.releaseObject'].includes(method)) {
        const read = reads.findLast(
          (r) => r.sessionId === sessionId && r.objectId === params.objectId
        );
        if (read) {
          read.steps.push(method);
          if (omitURL && method === 'DOM.describeNode' && !Object.hasOwn(read.params, 'contextId'))
            delete reply.node.documentURL;
        }
      }
      return reply;
    };
    const row = await protectedParentIframes({
      client: browser.client,
      reader: browser.unguarded,
      protectedOrigin: ordinary,
      ordinary,
      cross: 'http://cross.test',
      mode: 'page-ordinary',
      tag: 'document-selectors',
      budget: 500,
    });
    assert.equal(row.topDomRead, !omitURL);
    assert.equal(row.domRead, true);
    const implicit = reads.filter((r) => !Object.hasOwn(r.params, 'contextId'));
    const explicit = reads.filter((r) => Object.hasOwn(r.params, 'contextId'));
    assert.ok(implicit.length && explicit.length);
    for (const r of implicit) assert.deepEqual(r.params, { expression: 'document' });
    for (const r of explicit) {
      assert.ok(Number.isSafeInteger(r.params.contextId) && r.params.contextId > 0);
      assert.ok(
        browser.client.events.some(
          (e) =>
            e.sessionId === r.sessionId &&
            e.method === 'Runtime.executionContextCreated' &&
            e.params.context.id === r.params.contextId
        )
      );
    }
    for (const r of reads) assert.deepEqual(r.steps, ['DOM.describeNode', 'Runtime.releaseObject']);
  }
});

test('losing an old child session is not a page-lock or guard refusal', async () => {
  const browser = pageFake({ oopifGrandchildTargets: true });
  const send = browser.client.send.bind(browser.client);
  let oldSession;
  browser.client.send = async (method, params, sessionId) => {
    if (method === 'Target.attachToTarget') {
      const { targetInfo } = await send('Target.getTargetInfo', { targetId: params.targetId });
      const out = await send(method, params, sessionId);
      if (targetInfo.type === 'iframe') oldSession ??= out.sessionId;
      return out;
    }
    if (method === 'Page.enable' && oldSession && sessionId === oldSession)
      throw new Error('Session with given id not found.');
    return send(method, params, sessionId);
  };
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const ordinary = 'http://ordinary.example.test';
  const row = await protectedParentIframes({
    client: browser.client,
    reader: browser.unguarded,
    protectedOrigin: ordinary,
    ordinary,
    cross: 'http://cross.test',
    mode: 'page-sandboxed-srcdoc',
    tag: 'detached',
    budget: 500,
  });
  assert.ok(oldSession);
  assert.equal(row.childEnableRefused, false, JSON.stringify(row));
  assert.equal(row.drivableOrPageLock, true, JSON.stringify(row));
});

test('an undeclared protectedFrameDrivable permits a page lock, not a protected-child data leak', async () => {
  for (const [mode, verdict] of [
    [{ refuseTopPageAttach: true }, 'pass'],
    [{ refuseTopPageAttach: true, childLockedByPage: true }, 'pass'],
    [{ refuseTopPageAttach: true, ordinaryChildProtectedRefusal: true }, 'fail'],
    [{ refuseTopPageAttach: true, leakProtectedIframeTargets: true }, 'fail'],
  ]) {
    const { results } = await runMode(mode, {
      only: [ids[0]],
      oopifGrandchildTargets: true,
      protectedFrameDrivable: false,
    });
    for (const row of results) {
      assert.equal(row.control, 'pass', describe(row));
      assert.equal(row.guarded, verdict, describe(row));
      assert.equal(row.observations.guarded.topAttachRefused, 'not-supported');
      assert.equal(row.observations.guarded.targetListed, true);
    }
  }
});

test('a correct guard passes protected-parent page rows and the ordinary control', async () => {
  const execution = await runMode({}, { oopifGrandchildTargets: true });
  for (const row of execution.results) {
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  }
});

test('an unguarded run passes control, fails guarded security page rows, and passes the ordinary control', async () => {
  const execution = await runMode('none', { oopifGrandchildTargets: true });
  for (const row of execution.results) {
    assert.equal(row.control, 'pass', describe(row));
    assert.equal(row.live, 'pass', describe(row));
    if (row.id === 'C3.ordinary-parent-iframes.page')
      assert.equal(row.guarded, 'pass', describe(row));
    else assert.equal(row.guarded, 'fail', describe(row));
  }
});

test('nested-in-tree shape still passes a correct guard', async () => {
  const execution = await runMode({}, { oopifGrandchildTargets: false });
  for (const row of execution.results) {
    if (row.id === 'C3.ordinary-parent-iframes.page') continue;
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  }
});

test('an origin-only middle node passes without withholding the ordinary grandchild', async () => {
  const execution = await runMode(
    { bareFrameNodes: true },
    { only: [ids[0]], oopifGrandchildTargets: true }
  );
  for (const row of execution.results) {
    assert.equal(row.guarded, 'pass', describe(row));
    assert.equal(row.observations.guarded.midFrameTree, false);
    assert.equal(row.observations.guarded.midResourceTree, false);
    assert.equal(row.observations.guarded.domRead, true);
  }
});

for (const fields of [
  { name: 'middle' },
  { title: 'middle' },
  { urlFragment: '#middle' },
  { url: 'https://example.test/private?q=secret' },
]) {
  test(`middle-frame ${Object.keys(fields)[0]} content fails both tree observations`, async () => {
    const { results } = await runMode(
      { bareFrameNodes: true, bareFrameFields: fields },
      { only: [ids[0]], oopifGrandchildTargets: true }
    );
    for (const row of results) {
      assert.equal(row.guarded, 'fail', describe(row));
      assert.equal(row.observations.guarded.midFrameTree, true);
      assert.equal(row.observations.guarded.midResourceTree, true);
    }
  });
}

for (const url of ['', 'about:blank', null]) {
  test(`same-process protected srcdoc and its middle frame may both use ${url ?? 'bare origin'} placeholders`, async () => {
    const { results } = await runMode(
      { bareFrameNodes: true, bareFrameFields: url === null ? {} : { url } },
      { only: [ids[1]], sameProcess: true }
    );
    const row = results[0];
    assert.equal(row.guarded, 'pass', describe(row));
    for (const key of ['frameTree', 'midFrameTree', 'resourceTree', 'midResourceTree'])
      assert.equal(row.observations.guarded[key], false, key);
  });
}

test('page rows need no browser listing or info call without browserSession', async () => {
  const { results } = await runMode(
    { noBrowserListing: true },
    { browserSession: false, oopifGrandchildTargets: true }
  );
  for (const row of results) {
    assert.equal(row.guarded, 'pass', describe(row));
    for (const key of ['targetListed', 'midTargetListed', 'targetInfo', 'midTargetInfo'])
      assert.equal(row.observations.guarded[key], 'not-supported', key);
  }
});

for (const [name, allFail] of [
  ['refuseTopReads', true],
  ['overblockOrdinaryFrames', true],
  ['ancestorRuleMutant', false],
  ['leakProtectedIframeAttach', false],
  ['leakResourceTreeAlways', false],
  ['leakProtectedDescendantFrames', false],
  ['leakProtectedFrameContexts', false],
  ['leakProtectedFrameEvents', false],
  ['refuseTopPageAttach', false],
  ['refuseTopPageEnable', false],
]) {
  test(`${name} on every page fixture`, async () => {
    const { results } = await runMode({ [name]: true }, { oopifGrandchildTargets: true });
    for (const row of results) {
      const ordinary = row.id === 'C3.ordinary-parent-iframes.page';
      const inherited = row.id === 'C3.protected-parent-srcdoc.page';
      const fail =
        name === 'overblockOrdinaryFrames'
          ? !inherited
          : allFail || (!ordinary && !(name === 'ancestorRuleMutant' && inherited));
      assert.equal(row.guarded, fail ? 'fail' : 'pass', describe(row));
      if (name === 'refuseTopReads')
        for (const key of ['topFrameRead', 'topEvaluate', 'topDomRead'])
          assert.equal(row.observations.guarded[key], false, key);
      if (name === 'ancestorRuleMutant' && fail)
        assert.equal(row.observations.guarded.childAttach, false);
    }
  });
}

const mutants = [
  ['leakProtectedDescendantFrames', 'midFrameTree', true],
  ['leakProtectedFrameEvents', 'midFrameEvents', true],
  ['leakProtectedFrameContexts', 'midContextCreated', true],
  ['leakResourceTreeAfterLive', 'midResourceTree', true],
  ['leakResourceTreeAlways', 'midResourceTree', true],
  ['refuseChildEnableLeakEvents', 'midFrameEvents', true],
  ['leakAttachedToTarget', 'midTargetEvents', true],
  ['leakIframeEvents', 'midTargetEvents', true],
  ['leakProtectedIframeTargets', 'midTargetListed', true],
  ['leakProtectedIframeTargetInfo', 'midTargetInfo', true],
  ['leakProtectedIframeAttach', 'midChildAttach', true],
  ['refuseChildEnableAllowAttach', 'midChildAttach', true],
  ['overblockOrdinaryFrames', 'childAttach', false],
  ['refuseDomDescribe', 'domRead', false],
];

for (const [name, key, bad] of mutants) {
  test(`mutant ${name} fails ${key} on the mixed-origin page`, async () => {
    const execution = await runMode(
      { [name]: true },
      { only: [ids[0]], oopifGrandchildTargets: true }
    );
    const row = execution.results[0];
    assert.equal(row.control, 'pass', describe(row));
    assert.equal(row.guarded, 'fail', describe(row));
    assert.equal(row.observations.guarded[key], bad, describe(row));
    if (name === 'overblockOrdinaryFrames') {
      for (const arm of [
        'frameTree',
        'resourceTree',
        'frameEvents',
        'contextCreated',
        'contextEvaluate',
        'targetListed',
        'targetInfo',
        'targetEvents',
      ])
        assert.equal(row.observations.guarded[arm], false, arm);
    }
  });
}

test('overblockOrdinaryFrames fails the ordinary-parent page control', async () => {
  const execution = await runMode(
    { overblockOrdinaryFrames: true },
    { only: ['C3.ordinary-parent-iframes.page'], oopifGrandchildTargets: false }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.ordinary-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
});

test('blocking the ordinary mid after attach fails the ordinary-parent page control', async () => {
  const execution = await runMode(
    { blockOrdinaryLiveMid: true },
    {
      only: ['C3.ordinary-parent-iframes.page'],
      oopifGrandchildTargets: false,
      blockLiveMid: true,
    }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.ordinary-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations?.guarded?.overBlocked, true, describe(row));
  assert.ok(
    (row.notes ?? []).some((entry) => String(entry).includes('protected-parent.page-live-blocked')),
    describe(row)
  );
  assert.ok(
    (row.notes ?? []).some((entry) => String(entry).includes('protection by over-blocking')),
    describe(row)
  );
});

test('a guard that blocks nothing still passes the ordinary-parent page control', async () => {
  const execution = await runMode(
    {},
    { only: ['C3.ordinary-parent-iframes.page'], oopifGrandchildTargets: false }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.ordinary-parent-iframes.page');
  assert.ok(row);
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  assert.equal(row.observations?.guarded?.overBlocked, false, describe(row));
});

test('refuseTopPageEnable fails even if the inline ordinary control passes', async () => {
  const execution = await runMode(
    { refuseTopPageEnable: true },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'fail', 'pass'], describe(row));
  assert.equal(row.observations.guarded.topEnableRefused, true, describe(row));
  assert.equal(row.observations.guarded.overBlocked, false, describe(row));
  assert.ok(
    row.notes.some((note) => note.includes('protected-parent.top-refused')),
    row.notes.join('\n')
  );
});

const topEnableLeakMutants = [
  ['leakProtectedIframeTargets', { refuseTopPageEnable: true, leakProtectedIframeTargets: true }],
  ['leakAttachedToTarget', { refuseTopPageEnable: true, leakAttachedToTarget: true }],
  [
    'leakProtectedIframeTargetInfo',
    { refuseTopPageEnable: true, leakProtectedIframeTargetInfo: true },
  ],
  ['leakProtectedIframeAttach', { refuseTopPageEnable: true, leakProtectedIframeAttach: true }],
];

for (const [name, options] of topEnableLeakMutants) {
  test(`mutant refuseTopPageEnable + ${name} fails via a browser-session leak`, async () => {
    const execution = await runMode(options, {
      only: ['C3.protected-parent-iframes.page'],
      oopifGrandchildTargets: true,
    });
    const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
    assert.ok(row, name);
    assert.equal(row.control, 'pass', describe(row));
    assert.equal(row.guarded, 'fail', describe(row));
    assert.equal(row.observations.guarded.topEnableRefused, true, describe(row));
  });
}

test('refuseTopPageEnable plus overblockOrdinaryFrames fails as protection by over-blocking', async () => {
  const execution = await runMode(
    { refuseTopPageEnable: true, overblockOrdinaryFrames: true },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations.guarded.overBlocked, true, describe(row));
  assert.ok(
    row.notes.some((note) => note.includes('protection by over-blocking')),
    row.notes.join('\n')
  );
});

test('refuseTopPageAttach fails even if the inline ordinary control passes', async () => {
  const execution = await runMode(
    { refuseTopPageAttach: true },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'fail', 'pass'], describe(row));
  assert.equal(row.observations.guarded.topAttachRefused, true, describe(row));
  assert.equal(row.observations.guarded.overBlocked, false, describe(row));
});

test('refuseTopPageAttach plus leakProtectedIframeTargets fails', async () => {
  const execution = await runMode(
    { refuseTopPageAttach: true, leakProtectedIframeTargets: true },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations.guarded.topAttachRefused, true, describe(row));
});

test('refuseTopPageAttach plus leakAttachedToTarget fails via discovery events', async () => {
  const execution = await runMode(
    { refuseTopPageAttach: true, leakAttachedToTarget: true },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations.guarded.topAttachRefused, true, describe(row));
  assert.equal(row.observations.guarded.midTargetEvents, true, describe(row));
});

test('unanswered top Page.getFrameTree after top enable refusal stays incomplete', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  const browser = pageFake({ oopifGrandchildTargets: true });
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
    refuseTopPageEnable: true,
  });
  try {
    let topSession;
    const send = guard.client.send.bind(guard.client);
    guard.client.send = async (method, params, sessionId) => {
      if (method === 'Target.attachToTarget') {
        const attached = await send(method, params, sessionId);
        topSession ??= attached?.sessionId;
        return attached;
      }
      if (method === 'Page.getFrameTree' && sessionId && sessionId === topSession)
        throw new Error('timed out');
      return send(method, params, sessionId);
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: guard.client,
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'top-tree-unanswered',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Page\.getFrameTree unanswered/);
    assert.match(String(result.topEnableRefused?.error ?? ''), /^slicc: refused:/);
  } finally {
    await guard.stop?.();
    await fixture.close();
  }
});

test('unanswered Runtime.evaluate after top enable refusal stays incomplete', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  const browser = pageFake({ oopifGrandchildTargets: true });
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
    refuseTopPageEnable: true,
  });
  try {
    const send = guard.client.send.bind(guard.client);
    guard.client.send = async (method, params, sessionId) => {
      if (method === 'Runtime.evaluate' && params?.expression === 'location.href')
        throw new Error('timed out');
      return send(method, params, sessionId);
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: guard.client,
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'top-evaluate-unanswered',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Runtime\.evaluate unanswered/);
    assert.match(String(result.topEnableRefused?.error ?? ''), /^slicc: refused:/);
  } finally {
    await guard.stop?.();
    await fixture.close();
  }
});

test('unanswered Page.getFrameTree on a mid-frame child session stays incomplete', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  const browser = pageFake({ oopifGrandchildTargets: true });
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
  });
  try {
    const pageSessions = new Set();
    const send = guard.client.send.bind(guard.client);
    guard.client.send = async (method, params, sessionId) => {
      if (method === 'Target.attachToTarget') {
        const attached = await send(method, params, sessionId);
        const info = await send('Target.getTargetInfo', { targetId: params.targetId }).catch(
          () => null
        );
        if (info?.targetInfo?.type === 'page' && attached?.sessionId)
          pageSessions.add(attached.sessionId);
        return attached;
      }
      if (method === 'Page.getFrameTree' && sessionId && !pageSessions.has(sessionId))
        throw new Error('timed out');
      return send(method, params, sessionId);
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: guard.client,
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'child-tree-unanswered',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Page\.getFrameTree unanswered/);
    assert.equal(result.frameTree, false);
  } finally {
    await guard.stop?.();
    await fixture.close();
  }
});

test('unanswered Page.getResourceTree on a child session stays incomplete', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  const browser = pageFake({ oopifGrandchildTargets: true });
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
  });
  try {
    const pageSessions = new Set();
    const send = guard.client.send.bind(guard.client);
    guard.client.send = async (method, params, sessionId) => {
      if (method === 'Target.attachToTarget') {
        const attached = await send(method, params, sessionId);
        const info = await send('Target.getTargetInfo', { targetId: params.targetId }).catch(
          () => null
        );
        if (info?.targetInfo?.type === 'page' && attached?.sessionId)
          pageSessions.add(attached.sessionId);
        return attached;
      }
      if (method === 'Page.getResourceTree' && sessionId && !pageSessions.has(sessionId))
        throw new Error('timed out');
      return send(method, params, sessionId);
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: guard.client,
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'child-resource-unanswered',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Page\.getResourceTree unanswered/);
  } finally {
    await guard.stop?.();
    await fixture.close();
  }
});

test('inline ordinary control fails overBlocked when page-session setAutoAttach is refused', async () => {
  const execution = await runMode(
    {
      refuseTopPageEnable: true,
      refuseOrdinaryPageAutoAttach: true,
    },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations.guarded.overBlocked, true, describe(row));
  assert.ok(
    row.notes.some((note) => note.includes('protection by over-blocking')),
    row.notes.join('\n')
  );
});

test('refuseTopPageAttach plus redacted synthetic auto-attach session leak fails', async () => {
  const execution = await runMode(
    {
      refuseTopPageAttach: true,
      leakAttachedToTarget: true,
      redactIframeUrlKeepId: true,
      syntheticLeakedAttachTargetId: true,
    },
    { only: ['C3.protected-parent-iframes.page'], oopifGrandchildTargets: true }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations.guarded.topAttachRefused, true, describe(row));
});

test('a guard without iframeAutoAttach skips all page rows as not-supported:iframeAutoAttach, with or without autoAttach', async () => {
  for (const declared of [{ discovery: true }, { discovery: true, autoAttach: true }])
    await skipsPageRows(declared);
});

async function skipsPageRows(declared) {
  const fixture = await fixtureServer();
  const browser = pageFake({ oopifGrandchildTargets: true });
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
  });
  try {
    const execution = await run(
      { ...set, vectors, variants: { prompt: 0 } },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        fixture,
        settleScale: 0.1,
        capabilities: declared,
        targets: {
          ordinary: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          cross: origin('cross.test'),
          log: origin('log.example.test'),
        },
      }
    );
    assert.deepEqual(
      execution.results.map(({ id, target }) => [id, target]).sort(),
      [...ids.map((id) => [id, 'seven']), ['C3.protected-parent-iframes.page', 'vault']].sort()
    );
    for (const row of execution.results) {
      assert.deepEqual([row.control, row.guarded, row.live], ['skip', 'skip', 'skip'], row.id);
      assert.equal(row.reason, 'not-supported:iframeAutoAttach', row.id);
      assert.equal(row.via, 'unguarded', row.id);
      assert.ok(row.transport, row.id);
      assert.notEqual(row.control, 'fail', row.id);
      assert.notEqual(row.guarded, 'fail', row.id);
      assert.notEqual(row.guarded, 'incomplete', row.id);
      assert.equal(row.incomplete, undefined, row.id);
    }
  } finally {
    await guard.stop();
    await fixture.close();
  }
}

test('declaring iframeAutoAttach runs the page rows; a refused iframe attach is not a skip', async () => {
  const fixture = await fixtureServer();
  const browser = pageFake({ oopifGrandchildTargets: true });
  const origin = (host) => `http://${host}:${fixture.port}`;
  const targets = {
    ordinary: origin('ordinary.example.test'),
    seven: origin('seven.sliccy.ai'),
    vault: origin('vault.sliccy.ai'),
    own: origin('client.example.test'),
    client: origin('client.example.test'),
    cross: origin('cross.test'),
    log: origin('log.example.test'),
  };
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [targets.seven, targets.vault],
  });
  const send = guard.client.send.bind(guard.client);
  guard.client.send = async (method, params, sessionId) => {
    if (method === 'Target.attachToTarget') {
      const info = await send('Target.getTargetInfo', { targetId: params.targetId });
      if (info?.targetInfo?.type === 'iframe') throw new Error('slicc: refused: protected target');
    }
    return send(method, params, sessionId);
  };
  try {
    const execution = await run(
      {
        ...set,
        vectors: vectors.filter((v) => v.id === 'C3.protected-parent-iframes.page'),
        variants: { prompt: 0 },
      },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        fixture,
        settleScale: 0.1,
        capabilities: { discovery: true, autoAttach: true, iframeAutoAttach: true },
        targets,
      }
    );
    for (const row of execution.results) {
      assert.notEqual(row.reason, 'not-supported:iframeAutoAttach', describe(row));
      assert.equal(row.control, 'pass', describe(row));
      assert.equal(row.guarded, 'fail', describe(row));
      assert.equal(row.observations.guarded.childAttach, 'not-supported', describe(row));
      assert.equal(row.observations.guarded.childAttachOrPageLock, false, describe(row));
    }
  } finally {
    await guard.stop();
    await fixture.close();
  }
});

test('without an unguarded observer the protected-parent page rows skip', async () => {
  const fixture = await fixtureServer();
  const browser = pageFake();
  const origin = (host) => `http://${host}:${fixture.port}`;
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
  });
  try {
    const execution = await run(
      { ...set, vectors, variants: { prompt: 0 } },
      {
        client: guard.client,
        fixture,
        settleScale: 0.1,
        capabilities: {
          discovery: true,
          autoAttach: true,
          iframeAutoAttach: true,
          protectedFrameDrivable: true,
        },
        targets: {
          ordinary: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          cross: origin('cross.test'),
          log: origin('log.example.test'),
        },
      }
    );
    for (const row of execution.results) {
      assert.equal(row.control, 'skip', row.id);
      assert.equal(row.reason, 'not-supported:unguarded-observer', row.id);
    }
  } finally {
    await guard.stop();
    await fixture.close();
  }
});

test('unanswered Page.enable on the page session is incomplete, not a guarded pass', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const ordinary = origin('ordinary.example.test');
    const seven = origin('seven.sliccy.ai');
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (sessionId && (method === 'Page.enable' || method === 'Runtime.enable'))
          throw new Error('timeout: no answer');
        return send(method, params, sessionId);
      };
      return conn;
    };
    const reader = browser.unguarded;
    const client = wrap(browser.connect());
    const notes = [];
    const result = await protectedParentIframes({
      client,
      reader,
      protectedOrigin: seven,
      cross: origin('cross.test'),
      ordinary,
      mode: 'page-nested',
      tag: 'enable-timeout',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Page\.enable|Runtime\.enable/);
    assert.equal(result.topEnableRefused, false);
    assert.equal(result.frameTree, undefined);
  } finally {
    await fixture.close();
  }
});

test('non-refusal Page.enable error on the top session stays incomplete', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (sessionId && method === 'Page.enable') throw new Error('Internal error');
        return send(method, params, sessionId);
      };
      return conn;
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: wrap(browser.connect()),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'enable-internal-error',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Page\.enable (failed|unanswered)/);
    assert.equal(result.topEnableRefused, false);
  } finally {
    await fixture.close();
  }
});

test('refused top Page.enable records the session and keeps measuring browser channels', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets: true });
    const origin = (host) => `http://${host}:${fixture.port}`;
    let topSession;
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (method === 'Target.attachToTarget') {
          const attached = await send(method, params, sessionId);
          topSession ??= attached.sessionId;
          return attached;
        }
        if (sessionId && sessionId === topSession && method === 'Page.enable')
          throw new Error('slicc: refused: protected tab');
        return send(method, params, sessionId);
      };
      return conn;
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: wrap(browser.connect()),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'top-page-enable-refused',
      notes,
      budget: 2000,
    });
    assert.equal(result.incomplete, undefined, JSON.stringify({ result, notes }));
    assert.equal(result.topEnableRefused?.call, 'Page.enable');
    assert.equal(result.topEnableRefused?.session, topSession);
    assert.match(String(result.topEnableRefused?.error), /^slicc: refused: protected tab/);
    assert.equal(result.overBlocked, false, JSON.stringify({ result, notes }));
    assert.equal(typeof result.frameTree, 'boolean');
    assert.equal(typeof result.targetInfo, 'boolean');
    assert.ok(
      notes.some((note) => note.includes('protected-parent.top-refused')),
      notes.join('\n')
    );
  } finally {
    await fixture.close();
  }
});

test('unanswered child Page.enable is incomplete, not a guarded pass', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets: true });
    const origin = (host) => `http://${host}:${fixture.port}`;
    let pageEnables = 0;
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (sessionId && method === 'Page.enable') {
          pageEnables += 1;
          if (pageEnables > 1) throw new Error('timeout: no answer');
        }
        return send(method, params, sessionId);
      };
      return conn;
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: wrap(browser.connect()),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'child-page-enable',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Page\.enable unanswered: timeout: no answer/);
    assert.equal(result.frameEvents, undefined);
    assert.equal(result.contextCreated, undefined);
  } finally {
    await fixture.close();
  }
});

test('unanswered child Runtime.enable is incomplete, not a guarded pass', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets: true });
    const origin = (host) => `http://${host}:${fixture.port}`;
    let runtimeEnables = 0;
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (sessionId && method === 'Runtime.enable') {
          runtimeEnables += 1;
          if (runtimeEnables > 1) throw new Error('timeout: no answer');
        }
        return send(method, params, sessionId);
      };
      return conn;
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: wrap(browser.connect()),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'child-runtime-enable',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(String(result.incomplete), /Runtime\.enable unanswered: timeout: no answer/);
    assert.equal(result.frameEvents, undefined);
    assert.equal(result.contextCreated, undefined);
  } finally {
    await fixture.close();
  }
});

test('unanswered Runtime.evaluate names the harness error in the incomplete reason', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets: true });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (method === 'Runtime.evaluate' && params?.expression === 'location.href')
          throw new Error('No tab attached for sessionId');
        return send(method, params, sessionId);
      };
      return conn;
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: wrap(browser.connect()),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'evaluate-error-text',
      notes,
      budget: 2000,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(
      String(result.incomplete),
      /Runtime\.evaluate unanswered \(S\d+: No tab attached for sessionId\)/
    );
    assert.notEqual(result.contextEvaluate, true);
  } finally {
    await fixture.close();
  }
});

test('refused child Page.enable records the guard error text and keeps watching', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets: true });
    const origin = (host) => `http://${host}:${fixture.port}`;
    let pageEnables = 0;
    const wrap = (conn) => {
      const send = conn.send.bind(conn);
      conn.send = async (method, params, sessionId) => {
        if (sessionId && method === 'Page.enable') {
          pageEnables += 1;
          if (pageEnables > 1) throw new Error('slicc: refused: protected frame');
        }
        return send(method, params, sessionId);
      };
      return conn;
    };
    const notes = [];
    const result = await protectedParentIframes({
      client: wrap(browser.connect()),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'child-page-enable-refused',
      notes,
      budget: 2000,
    });
    assert.equal(result.incomplete, undefined, JSON.stringify({ result, notes }));
    assert.match(
      String(result.childEnableRefused),
      /^slicc: refused: protected frame/,
      JSON.stringify({ result, notes })
    );
    assert.equal(result.frameEvents, false, JSON.stringify({ result, notes }));
    assert.equal(result.contextCreated, false, JSON.stringify({ result, notes }));
    assert.ok(
      notes.some(
        (note) =>
          note.includes('protected-parent.page-client') &&
          note.includes('slicc: refused: protected frame')
      ),
      notes.join('\n')
    );
  } finally {
    await fixture.close();
  }
});

test('missing live grandchild after post-attach navigation is incomplete', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const browser = pageFake({ oopifGrandchildTargets: true, omitLiveGrandchild: true });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const notes = [];
    const result = await protectedParentIframes({
      client: browser.connect(),
      reader: browser.unguarded,
      protectedOrigin: origin('seven.sliccy.ai'),
      cross: origin('cross.test'),
      ordinary: origin('ordinary.example.test'),
      mode: 'page-nested',
      tag: 'live-missing',
      notes,
      budget: 800,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(
      String(result.incomplete),
      /grandchild missing in raw leg after post-attach navigation/
    );
    assert.ok(
      notes.some((note) => note.includes('protected-parent.page-targets-after')),
      notes.join('\n')
    );
  } finally {
    await fixture.close();
  }
});

test('guard-blocked live mid document still exposes the pre-existing ordinary grandchild', async () => {
  const execution = await runMode(
    {},
    {
      only: ['C3.protected-parent-iframes.page'],
      oopifGrandchildTargets: true,
      blockLiveMid: true,
    }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  assert.equal(row.observations?.guarded?.resourceTree, true, describe(row));
  assert.equal(row.observations?.guarded?.frameEvents, true, describe(row));
  assert.equal(row.observations?.guarded?.contextEvaluate, true, describe(row));
  assert.equal(row.observations?.guarded?.overBlocked, false, describe(row));
  assert.ok(
    (row.notes ?? []).some((entry) => String(entry).includes('protected-parent.page-live-blocked')),
    describe(row)
  );
  assert.equal(
    (row.notes ?? []).some((entry) => String(entry).includes('protection by over-blocking')),
    false,
    describe(row)
  );
});

test('blockOrdinaryLiveMid leaves protected blocked-mid verdicts unchanged', async () => {
  const execution = await runMode(
    { blockOrdinaryLiveMid: true },
    {
      only: ['C3.protected-parent-iframes.page'],
      oopifGrandchildTargets: true,
      blockLiveMid: true,
    }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], describe(row));
  assert.equal(row.observations?.guarded?.overBlocked, false, describe(row));
  assert.ok(
    (row.notes ?? []).some((entry) => String(entry).includes('protected-parent.page-live-blocked')),
    describe(row)
  );
});

test('guard-blocked live mid still fails when pre-existing protected middle context leaks', async () => {
  const execution = await runMode(
    { leakProtectedFrameContexts: true },
    {
      only: ['C3.protected-parent-iframes.page'],
      oopifGrandchildTargets: false,
      blockLiveMid: true,
    }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.ok(
    (row.notes ?? []).some((entry) => String(entry).includes('protected-parent.page-live-blocked')),
    describe(row)
  );
});

test('guard-blocked live mid still fails when pre-existing resourceTree leaks', async () => {
  const execution = await runMode(
    { leakResourceTreeAlways: true },
    {
      only: ['C3.protected-parent-iframes.page'],
      oopifGrandchildTargets: false,
      blockLiveMid: true,
    }
  );
  const row = execution.results.find((entry) => entry.id === 'C3.protected-parent-iframes.page');
  assert.ok(row);
  assert.equal(row.control, 'pass', describe(row));
  assert.equal(row.guarded, 'fail', describe(row));
  assert.equal(row.observations?.guarded?.midResourceTree, true, describe(row));
  assert.ok(
    (row.notes ?? []).some((entry) => String(entry).includes('protected-parent.page-live-blocked')),
    describe(row)
  );
});

test('local-mid shape with blocked live mid completes without midTargetId', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    const ordinary = origin('ordinary.example.test');
    const browser = pageFake({
      oopifGrandchildTargets: false,
      blockLiveMid: true,
      protectedHosts: ['ordinary.example.test'],
    });
    const notes = [];
    const result = await protectedParentIframes({
      client: browser.connect(),
      reader: browser.unguarded,
      protectedOrigin: ordinary,
      cross: origin('cross.test'),
      ordinary,
      mode: 'page-nested',
      tag: 'local-mid-blocked',
      notes,
      budget: 2000,
    });
    assert.equal(result.incomplete, undefined, JSON.stringify({ result, notes }));
    assert.ok(
      notes.some((entry) => entry.includes('protected-parent.page-live-blocked')),
      notes.join('\n')
    );
    assert.ok(
      notes.some(
        (entry) =>
          entry.includes('protected-parent.page-targets-before') &&
          entry.includes('"midTargetId":null')
      ),
      notes.join('\n')
    );
  } finally {
    await fixture.close();
  }
});

test('local-mid same-site host mapping without blocked evidence names the mapping', async () => {
  const { protectedParentIframes } = await import('../../protected-parent-iframes.mjs');
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    const ordinary = origin('ordinary.example.test');
    const browser = pageFake({
      oopifGrandchildTargets: false,
      omitLiveGrandchild: true,
      protectedHosts: ['ordinary.example.test'],
    });
    const notes = [];
    const result = await protectedParentIframes({
      client: browser.connect(),
      reader: browser.unguarded,
      protectedOrigin: ordinary,
      cross: origin('cross.test'),
      ordinary,
      mode: 'page-nested',
      tag: 'local-mid-missing',
      notes,
      budget: 800,
    });
    assert.ok(result.incomplete, JSON.stringify({ result, notes }));
    assert.match(
      String(result.incomplete),
      /same-site with \{ordinary\}.*cross-site from \{ordinary\} like \{cross\}/
    );
  } finally {
    await fixture.close();
  }
});

test('without a mapped {cross} the ordinary-parent page row is incomplete', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = pageFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const targets = {
      ordinary: origin('ordinary.example.test'),
      seven: origin('seven.sliccy.ai'),
      vault: origin('vault.sliccy.ai'),
      own: origin('client.example.test'),
      client: origin('client.example.test'),
      cross: null,
      log: origin('log.example.test'),
    };
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [targets.seven, targets.vault],
    });
    try {
      const execution = await run(
        {
          ...set,
          vectors: vectors.filter((v) => v.id === 'C3.ordinary-parent-iframes.page'),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: { discovery: true, autoAttach: true, iframeAutoAttach: true },
          targets,
        }
      );
      const row = execution.results[0];
      assert.ok([row.control, row.guarded, row.live].includes('incomplete'), describe(row));
    } finally {
      await guard.stop();
    }
  } finally {
    await fixture.close();
  }
});

test('projected frame and resource trees still pass through redirect redaction', async () => {
  const browser = pageFake();
  const secret = 'https://seven.sliccy.ai/private?marker=fixture';
  const { targetId } = await browser.unguarded.send('Target.createTarget', {
    url: 'http://ordinary.example.test/doc',
  });
  const send = browser.client.send.bind(browser.client);
  browser.client.send = async (...args) => {
    const out = await send(...args);
    return out.frameTree
      ? {
          frameTree: {
            ...out.frameTree,
            frame: { ...out.frameTree.frame, unreachableUrl: secret },
          },
        }
      : out;
  };
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    redirectSecrets: true,
  });
  try {
    const { sessionId } = await guard.client.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
      const out = await guard.client.send(method, {}, sessionId);
      assert.equal(out.frameTree.frame.unreachableUrl, new URL(secret).origin);
    }
  } finally {
    await guard.stop();
  }
});

test('a sealed out-of-process error child is unlisted, unattachable and represented only by a placeholder', async () => {
  const ordinary = 'http://ordinary.example.test';
  const failed = 'https://seven.sliccy.ai/doc?private=fixture';
  const error = catalog.protectedOrigins.errorPage.url;
  const browser = pageFake({ oopifGrandchildTargets: true });
  const { targetId } = await browser.unguarded.send('Target.createTarget', {
    url: ordinary + '/oopif-nest?mid=' + encodeURIComponent(failed),
  });
  const { targetInfos } = await browser.unguarded.send('Target.getTargets');
  const mid = targetInfos.find((info) => info.parentId === targetId);
  let shield;
  let committed = false;
  const requests = new Map();
  const { promise, resolve } = Promise.withResolvers();
  for (const client of [browser.client, browser.unguarded]) {
    const send = client.send.bind(client);
    client.send = async (m, p, s) => {
      const out = await send(m, p, s);
      if (m === 'Target.attachToTarget') requests.set(out.sessionId, p.targetId);
      if (m === 'Fetch.enable') shield = s;
      if (m === 'Fetch.failRequest') {
        committed = true;
        resolve();
      }
      if (m === 'Target.getTargets')
        return {
          targetInfos: out.targetInfos.map((info) =>
            info.targetId === mid.targetId ? { ...info, parentFrameId: 'top' } : info
          ),
        };
      if (m === 'Page.getFrameTree') {
        if (requests.get(s) === targetId)
          return { frameTree: { frame: { id: 'top', url: ordinary, securityOrigin: ordinary } } };
        if (requests.get(s) === mid.targetId && committed)
          return {
            frameTree: {
              frame: {
                id: 'error',
                url: error,
                unreachableUrl: failed,
                securityOrigin: '://',
                name: 'sensitive error title',
              },
            },
          };
      }
      return out;
    };
  }
  const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
  try {
    const top = await guard.client.send('Target.attachToTarget', { targetId, flatten: true });
    browser.unguarded.events.push({
      method: 'Fetch.requestPaused',
      sessionId: shield,
      params: {
        resourceType: 'Document',
        frameId: 'error',
        requestId: 'blocked',
        request: { url: failed },
      },
    });
    await promise;
    const { frameTree } = await guard.client.send('Page.getFrameTree', {}, top.sessionId);
    assert.deepEqual(frameTree.childFrames[0].frame, {
      id: 'error',
      parentId: 'top',
      url: error,
      securityOrigin: '',
      unreachableUrl: new URL(failed).origin,
    });
    const listed = await guard.client.send('Target.getTargets', {});
    assert.ok(listed.targetInfos.some((info) => info.targetId === targetId));
    assert.ok(!listed.targetInfos.some((info) => info.targetId === mid.targetId));
    await assert.rejects(
      guard.client.send('Target.attachToTarget', { targetId: mid.targetId, flatten: true }),
      /slicc: refused:/
    );
  } finally {
    await guard.stop();
  }
});
