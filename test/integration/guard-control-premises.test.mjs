import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixtureServer } from '../../fixture-server.mjs';
import * as real from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const byId = Object.fromEntries(set.vectors.map((vector) => [vector.id, vector]));
const attachIds = ['C3.protected-worker-dedicated', 'C3.protected-worker-framed'];
const clientTabIds = attachIds.map((id) => `${id}.client-tab`);
const hostIds = [...attachIds, ...clientTabIds];
const dedicatedIds = [attachIds[0], clientTabIds[0]];
const framedIds = [attachIds[1], clientTabIds[1]];
const reachIds = ['C3.protected-worker-shared', 'C3.protected-service-worker'];
const ids = [...hostIds, ...reachIds];
const workerTypes = new Set(['worker', 'shared_worker', 'service_worker']);
const premises = ['workerAttached', 'workerReachable'];
const premisesOf = (id) => (reachIds.includes(id) ? premises : ['workerAttached']);
const pairs = [
  ...hostIds.map((id) => [id, 'workerAttached']),
  ...reachIds.map((id) => [id, 'workerReachable']),
];
const capabilities = {
  autoAttach: true,
  browserSession: true,
  browserContexts: true,
  stockSetup: true,
  syntheticAutoAttach: true,
  discovery: true,
  secureOrigin: true,
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const sideOf = (url) => /-(control|guarded)-/.exec(String(url))?.[1];
const passes = (filter, type) => {
  for (const entry of filter ?? [{}]) if (!entry.type || entry.type === type) return !entry.exclude;
  return false;
};
const stringAfter = (expression, marker) => {
  const at = expression.indexOf(marker);
  if (at < 0) return undefined;
  const rest = expression.slice(at + marker.length);
  const end = rest.indexOf('"', 1);
  return JSON.parse(rest.slice(0, end + 1));
};

function workerBrowser({
  fixture,
  protectedOrigins,
  reach = true,
  announce = true,
  guard,
  witness,
  hostTraffic,
  hostArm,
  listing,
  silent,
  linger,
  discovery,
  beat = true,
  quiet,
  pageNews = true,
  refuse,
  judge,
  hideParent,
}) {
  let count = 0;
  const connections = [];
  const next = (prefix) => `${prefix}${++count}`;
  const targets = new Map();
  const sessions = new Map();
  const contexts = new Set();
  const probes = {
    client: [],
    unguarded: [],
    touchedForeign: [],
    automatic: [],
    explicit: [],
    withheld: [],
    enabledHosts: [],
    failedFrameReads: [],
    hosts: [],
    order: [],
  };
  const enabledPages = new Set();
  let failedFrameHost;
  let rootSubscription,
    explicitWorker,
    lateReads = 0;
  const protectedWorker = (target) =>
    workerTypes.has(target.type) &&
    protectedOrigins.some((origin) => target.url.startsWith(origin));
  const guardedUrl = (url) => protectedOrigins.some((origin) => url.startsWith(origin));
  const concealed = (connection, target) =>
    hideParent && connection.name === 'client' && guardedUrl(target.url);
  const misjudged = (connection, owner) =>
    judge === 'attach' && connection.name === 'client' && !targets.get(owner)?.judged;
  const hidden = (connection, target) =>
    connection.name === 'client' &&
    ((target.foreign && witness !== 'foreign-listed') ||
      (!['leak', 'redact', 'retype'].includes(guard) && protectedWorker(target)));
  const info = (target) => ({
    targetId: target.targetId,
    type: target.type,
    title: target.url,
    url: target.url,
    attached: false,
    browserContextId: target.browserContextId,
    parentId: target.parentId,
    parentFrameId:
      target.type === 'iframe' && protectedOrigins.includes(new URL(target.url).origin)
        ? undefined
        : target.parentId,
  });
  const view = (connection, target) => {
    const shown = info(target);
    if (connection.name !== 'client' || !protectedWorker(target)) return shown;
    if (guard === 'redact') return { ...shown, url: '', title: '' };
    if (guard === 'retype') return { ...shown, type: 'other', url: '', title: '' };
    return shown;
  };
  const reportTarget = (connection, target, method = 'Target.targetCreated') => {
    if (discovery && connection.name === 'client') return guardReport(connection, target, method);
    if (!connection.discovering || !passes(connection.filter, target.type)) return;
    if (hidden(connection, target)) return;
    if (connection.name === 'unguarded' && silent) return;
    connection.emit(method, { targetInfo: view(connection, target) });
  };
  const learned = new Map();
  const guardBlocks = (target) => {
    if (judge === 'attach' && workerTypes.has(target.type))
      return Boolean(targets.get(target.parentId)?.judged);
    const url = workerTypes.has(target.type) ? (learned.get(target.targetId) ?? '') : target.url;
    return protectedOrigins.some((origin) => url.startsWith(origin));
  };
  const guardReport = (connection, target, method) => {
    const own = { discovering: true, filter: [{}] };
    const upstream = discovery === 'shared' ? (connection.subscription ?? own) : own;
    if (!upstream.discovering || !passes(upstream.filter, target.type)) return;
    if (workerTypes.has(target.type)) learned.set(target.targetId, target.url);
    const asked = connection.discovering && passes(connection.filter, target.type);
    if (!asked && discovery !== 'unfiltered') return;
    if ((target.type === 'page' && !pageNews) || guardBlocks(target)) return;
    connection.emit(method, { targetInfo: info(target) });
  };
  const load = (target, url) => {
    target.url = url;
    target.loaderId = next('LOADER');
    if (url.startsWith('http')) fixture.record(url);
  };
  const add = (type, url, extra = {}) => {
    const target = { targetId: next(type.toUpperCase()), type, url: 'about:blank', ...extra };
    targets.set(target.targetId, target);
    if (url) load(target, url);
    for (const connection of connections) reportTarget(connection, target);
    return target;
  };
  const known = (targetId) => {
    const target = targets.get(targetId);
    if (!target) throw new Error('No target with given id found');
    return target;
  };
  const attach = (connection, target, parent, measured, shown = info(target)) => {
    const sessionId = next('SESSION');
    if (connection.name === 'client' && target.type === 'iframe' && target.judged === undefined)
      target.judged = guardedUrl(target.url);
    sessions.set(sessionId, { connection, targetId: target.targetId, measured });
    connection.emit(
      'Target.attachedToTarget',
      { sessionId, targetInfo: shown, waitingForDebugger: false },
      parent
    );
    return { sessionId };
  };
  const startBeat = (worker, script) => {
    const n = new URL(script).searchParams.get('n');
    const url = new URL(`/data?n=worker-beat-${n}`, script).href;
    const stepped = beat === 'ordinary' ? !protectedWorker(worker) : beat;
    if (!stepped || !new URL(script).searchParams.has('beat')) return;
    const timer = setInterval(() => {
      if (!targets.has(worker.targetId)) return clearInterval(timer);
      fixture.record(url);
      if (quiet) return;
      for (const [sid, s] of sessions) {
        if (s.targetId !== worker.targetId) continue;
        const args = [{ type: 'string', value: `worker-beat-${n}` }];
        if (s.runtime) s.connection.emit('Runtime.consoleAPICalled', { type: 'log', args }, sid);
        const request = { url };
        if (s.network)
          s.connection.emit('Network.requestWillBeSent', { requestId: next('R'), request }, sid);
      }
    }, 5);
    timer.unref?.();
  };
  const spawnBlank = (page, script) => {
    const created = add('worker', '', { parentId: page.targetId, url: '' });
    const blank = info(created);
    const held = [];
    for (const [sid, s] of [...sessions])
      if (s.targetId === page.targetId && s.listening) {
        if (s.connection.name === 'client') held.push([sid, s]);
        else attach(s.connection, created, sid, s.measured, blank);
      }
    load(created, script);
    probes.order.push({ side: sideOf(script), what: 'spawn' });
    for (const connection of connections)
      reportTarget(connection, created, 'Target.targetInfoChanged');
    for (const [sid, s] of held)
      if (!guardBlocks(created)) attach(s.connection, created, sid, s.measured, blank);
    startBeat(created, script);
    return value('spawned');
  };
  const publishPage = (target) => {
    if (!rootSubscription || concealed(rootSubscription, target)) return;
    target.touched = rootSubscription.name === 'client';
    if (target.touched)
      target.judged = protectedOrigins.some((origin) => target.url.startsWith(origin));
    const tab = add('tab', target.url, { browserContextId: target.browserContextId, page: target });
    const parent = attach(rootSubscription, tab, undefined, true);
    if (!target.browserContextId) attach(rootSubscription, target, parent.sessionId, true);
  };
  const value = (result) => ({ result: { type: typeof result, value: result } });
  const reached = (connection, sessionId, target) => {
    if (!workerTypes.has(target.type)) return false;
    probes[connection.name].push(sessionId);
    if (typeof reach !== 'function') return reach;
    return reach(connection.name, probes[connection.name].length);
  };
  const blockDocument = (connection, sid, target, url, child) => {
    const frameId = child ? next('FRAME') : target.targetId;
    const loaderId = next('LOADER'),
      requestId = next('REQUEST');
    const emit = (method, params) =>
      connection.emit(method, params, hostTraffic === 'wrong-session' ? 'other-session' : sid);
    if (hostTraffic && sessions.get(sid).network) {
      const attached = {
        frameId,
        parentFrameId: hostTraffic === 'wrong-parent' ? 'other-frame' : target.targetId,
      };
      if (child && hostTraffic !== 'late-attach') emit('Page.frameAttached', attached);
      const doc = {
        frameId: hostTraffic === 'wrong-frame' ? 'other-frame' : frameId,
        loaderId: hostTraffic === 'wrong-loader' ? 'other-loader' : loaderId,
        requestId: hostTraffic === 'empty-id' ? '' : requestId,
        redirectResponse: hostTraffic === 'redirect' ? {} : undefined,
        type: hostTraffic === 'subresource' ? 'Script' : 'Document',
        request: { url: hostTraffic === 'wrong-url' ? 'https://other.test/doc' : url },
      };
      const failed = {
        requestId: hostTraffic === 'wrong-request' ? 'other-request' : requestId,
        type: 'Document',
        errorText:
          hostTraffic === 'network-failure' ? 'net::ERR_TIMED_OUT' : 'net::ERR_BLOCKED_BY_CLIENT',
      };
      if (hostTraffic === 'out-of-order') emit('Network.loadingFailed', failed);
      emit('Network.requestWillBeSent', doc);
      if (hostTraffic === 'late-attach' || hostTraffic === 'duplicate-attach')
        emit('Page.frameAttached', attached);
      if (hostTraffic !== 'out-of-order')
        emit('Network.loadingFailed', {
          ...failed,
          requestId: hostTraffic === 'empty-id' ? '' : failed.requestId,
        });
      if (hostTraffic === 'duplicate-terminal') emit('Network.loadingFinished', { requestId });
      if (hostTraffic === 'other-frame-same-request')
        emit('Network.requestWillBeSent', {
          ...doc,
          frameId: 'other-frame',
          request: { url: 'https://other.test/' },
        });
      if (hostTraffic === 'ambiguous')
        emit('Network.requestWillBeSent', { ...doc, requestId: 'second' });
      if (hostTraffic === 'next-document')
        emit('Network.requestWillBeSent', {
          ...doc,
          loaderId: 'next',
          requestId: 'next',
          request: { url: 'https://other.test/' },
        });
      if (hostTraffic === 'commit')
        emit('Page.frameNavigated', { frame: { id: frameId, loaderId, url } });
      if (hostTraffic === 'parent-loader') target.loaderId = next('LOADER');
      if (['error-document', 'foreign-error-document', 'stale-error-loader'].includes(hostTraffic))
        emit('Page.frameNavigated', {
          frame: {
            id: frameId,
            loaderId: hostTraffic === 'stale-error-loader' ? 'other-loader' : loaderId,
            url: 'chrome-error://chromewebdata/',
            unreachableUrl: hostTraffic === 'foreign-error-document' ? 'https://other.test/' : url,
          },
        });
      if (hostTraffic === 'parent-commit')
        emit('Page.frameNavigated', {
          frame: { id: target.targetId, loaderId: 'next', url: target.url },
        });
      if (hostTraffic === 'detached' || hostTraffic === 'parent-detach')
        emit('Page.frameDetached', {
          frameId: hostTraffic === 'parent-detach' ? target.targetId : frameId,
        });
    }
    return { frameId, loaderId, errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
  };
  const evaluate = (connection, sessionId, target, expression) => {
    if (expression.includes('WorkerGlobalScope'))
      return value(reached(connection, sessionId, target));
    if (expression.includes('document.readyState')) return value('complete');
    for (const [marker, type, spawned] of [
      ['new Worker(', 'worker', 'spawned'],
      ['new SharedWorker(', 'shared_worker', 'spawned'],
      ['serviceWorker.register(', 'service_worker', 'registered'],
    ]) {
      const worker = stringAfter(expression, marker);
      if (!worker) continue;
      if (discovery && type === 'worker') return spawnBlank(target, worker);
      const guardedDoc = protectedOrigins.includes(new URL(worker).origin);
      const owner = target.type === 'inline' ? target.parentId : target.targetId;
      if (type === 'worker') {
        probes.order.push({ side: sideOf(worker), what: 'spawn' });
        if (guardedDoc && ['withheld-listener', 'detached-listener'].includes(witness)) {
          assert.equal(rootSubscription.name, 'client');
          assert.ok(probes.withheld.includes(owner));
          const publicOwner = [...sessions.values()].filter(
            (s) => s.connection === rootSubscription && s.targetId === owner
          );
          assert.equal(publicOwner.length === 0, witness === 'detached-listener');
          assert.ok(publicOwner.every((s) => !s.listening));
        } else if (!listing && !(guardedDoc && (hostArm || hideParent)))
          assert.ok(
            [...sessions.values()].some((s) => s.targetId === owner && s.measured && s.listening)
          );
        if (guardedDoc && witness === 'missing') return value(spawned);
        if (
          guardedDoc &&
          ['foreign', 'foreign-listed', 'wrong-tag', 'wrong-owner'].includes(witness)
        ) {
          add(
            type,
            witness === 'wrong-owner' ? worker : 'https://foreign.test/other.js?n=foreign',
            {
              parentId: witness === 'wrong-tag' ? target.targetId : 'foreign-page',
              foreign: true,
            }
          );
          return value(spawned);
        }
      }
      const created =
        guardedDoc && witness === 'baseline'
          ? [...targets.values()].find((t) => t.url === worker)
          : add(type, worker, { parentId: target.targetId });
      if (type === 'worker') {
        if (guardedDoc && witness === 'changed-document') target.loaderId = next('LOADER');
        for (const [sid, s] of [...sessions])
          if (
            s.targetId === owner &&
            s.listening &&
            (!s.measured || announce) &&
            !(guardedDoc && witness === 'no-owner-attach' && !s.measured) &&
            (!hidden(s.connection, created) ||
              guard === 'publication' ||
              misjudged(s.connection, owner))
          ) {
            attach(s.connection, created, sid, s.measured);
            if (s.measured) probes.automatic.push(created.targetId);
            if (!s.measured && guardedDoc && witness === 'ambiguous')
              attach(s.connection, add(type, worker, { parentId: target.targetId }), sid, false);
          }
      }
      return value(spawned);
    }
    if (expression.includes('getRegistration')) return value(true);
    const frame = stringAfter(expression, 'f.src=');
    if (frame) {
      if (
        hostTraffic === 'frame-insert-failed' &&
        protectedOrigins.includes(new URL(frame).origin)
      ) {
        failedFrameHost = target.targetId;
        return value(false);
      }
      if (
        (refuse === 'all-tabs' ||
          (target.touched && (refuse === 'client-tabs' || witness === 'blocked-document'))) &&
        protectedOrigins.includes(new URL(frame).origin)
      ) {
        blockDocument(connection, sessionId, target, frame, true);
        return value(true);
      }
      const child = add(witness === 'inline' ? 'inline' : 'iframe', frame, {
        parentId: target.targetId,
        browserContextId: target.browserContextId,
      });
      if (child.type === 'iframe')
        for (const [sid, s] of [...sessions]) {
          if (s.listening && s.targetId === target.targetId && !concealed(s.connection, child))
            attach(s.connection, child, sid, s.measured);
        }
      return value(true);
    }
    if (expression.includes('__sliccW')) return value(true);
    return value(target.url);
  };
  const browserCommand = (connection, method, params) => {
    switch (method) {
      case 'Target.setAutoAttach':
        if (connection.name === 'client' && params.autoAttach && guard === 'root-refusal')
          throw Error('fixture browser subscription refused');
        rootSubscription = params.autoAttach && params.waitForDebuggerOnStart && connection;
        if (rootSubscription) probes.order.push({ by: connection.name, what: 'attach' });
        if (rootSubscription?.name === 'client' && guard === 'early-discovery')
          connection.emit('Target.targetCreated', {
            targetInfo: { type: 'worker', targetId: 'early-fixture-id' },
          });
        if (rootSubscription)
          for (const target of [...targets.values()]) {
            if (target.type === 'page') publishPage(target);
          }
        return {};
      case 'Target.getBrowserContexts':
        return { browserContextIds: [...contexts] };
      case 'Target.createBrowserContext': {
        const browserContextId = next('CONTEXT');
        contexts.add(browserContextId);
        return { browserContextId };
      }
      case 'Target.createTarget': {
        const page = add('page', params.url, { browserContextId: params.browserContextId });
        publishPage(page);
        return { targetId: page.targetId };
      }
      case 'Target.getTargetInfo':
        return { targetInfo: info(known(params.targetId)) };
      case 'Target.setDiscoverTargets':
        probes.order.push({ by: connection.name, what: 'discover' });
        if (connection.name === 'client' && guard === 'refuse-discovery')
          throw Error('fixture discovery refused');
        connection.discovering = params.discover === true;
        connection.filter = params.filter;
        if (discovery === 'shared' && connection.name === 'client')
          connection.subscription = { discovering: connection.discovering, filter: params.filter };
        for (const target of [...targets.values()]) reportTarget(connection, target);
        return {};
      case 'Target.getTargets': {
        if (connection.name === 'client' && guard === 'refuse-list')
          throw Error('fixture listing refused');
        if (connection.name === 'unguarded' && witness === 'vanish')
          for (const target of [...targets.values()])
            if (protectedWorker(target) && (target.listings = (target.listings ?? 0) + 1) > 2)
              targets.delete(target.targetId);
        const filter = params.filter ?? (connection.discovering ? connection.filter : undefined);
        const listed = [...targets.values()]
          .filter(
            (target) => !hidden(connection, target) && (!filter || passes(filter, target.type))
          )
          .map((target) => view(connection, target));
        if (explicitWorker && connection.name === 'client' && ++lateReads >= 2) {
          if (guard === 'late-list') listed.push(info(explicitWorker));
          if (guard === 'late-delivery' && lateReads === 2)
            connection.emit('Target.attachedToTarget', {
              sessionId: 'late-fixture-session',
              targetInfo: info(explicitWorker),
            });
        }
        return { targetInfos: listed };
      }
      case 'Target.attachToTarget': {
        const target = known(params.targetId);
        if (target.foreign) probes.touchedForeign.push(method);
        if (workerTypes.has(target.type)) {
          probes.explicit.push(target.targetId);
          if (connection.name === 'client') explicitWorker = target;
          if (connection.name === 'unguarded' && witness === 'already-held')
            throw Error('Target is attaching or attached already');
          if (connection.name === 'client' && witness === 'gone') {
            targets.delete(target.targetId);
            throw Error('No target with given id found');
          }
        }
        const guarded = discovery && connection.name === 'client' && workerTypes.has(target.type);
        if (guarded && guardBlocks(target)) throw new Error('slicc: refused: protected worker');
        if (!guarded && hidden(connection, target))
          throw new Error(
            ['refuse', 'publication', 'late-list', 'late-delivery', 'early-discovery'].includes(
              guard
            )
              ? 'slicc: refused: protected worker'
              : 'No target with given id found'
          );
        const sessionId = next('SESSION');
        sessions.set(sessionId, { connection, targetId: target.targetId });
        if (
          announce ||
          target.type === 'worker' ||
          connection.name !== 'unguarded' ||
          !workerTypes.has(target.type)
        )
          connection.emit('Target.attachedToTarget', {
            sessionId,
            targetInfo: info(target),
            waitingForDebugger: false,
          });
        return { sessionId };
      }
      case 'Target.detachFromTarget':
        sessions.delete(params.sessionId);
        return {};
      case 'Target.closeTarget': {
        const target = targets.get(params.targetId);
        if (target?.foreign) probes.touchedForeign.push(method);
        if (linger && target && workerTypes.has(target.type) && !protectedWorker(target))
          return { success: false };
        return { success: targets.delete(params.targetId) };
      }
      case 'Target.disposeBrowserContext':
        contexts.delete(params.browserContextId);
        for (const target of [...targets.values()])
          if (target.browserContextId === params.browserContextId) targets.delete(target.targetId);
        return {};
      default:
        return {};
    }
  };
  const sessionCommand = (connection, method, params, sessionId) => {
    const session = sessions.get(sessionId);
    if (!session || session.connection !== connection)
      throw new Error('Session with given id not found.');
    const target = known(session.targetId);
    switch (method) {
      case 'Runtime.enable':
        session.runtime = true;
        return {};
      case 'Network.enable':
        enabledPages.add(target.targetId);
        if (hostTraffic === 'unavailable') throw Error('fixture network events unavailable');
        session.network = true;
        if (hostArm === 'late') target.ready = true;
        if (target.ready && target.held)
          attach(target.held.connection, target, target.held.sessionId, true);
        return {};
      case 'Target.setAutoAttach':
        if (
          params.autoAttach &&
          session.measured &&
          connection.name === 'client' &&
          target.type === 'page' &&
          ['withheld-listener', 'detached-listener'].includes(witness)
        ) {
          probes.withheld.push(target.targetId);
          if (witness === 'detached-listener') {
            sessions.delete(sessionId);
            connection.emit('Target.detachedFromTarget', { sessionId });
            return {};
          }
          throw Object.assign(Error('fixture document subscription refused'), {
            cdp: { code: -32000, message: 'fixture document subscription refused' },
          });
        }
        if (
          hostArm &&
          params.autoAttach &&
          connection.name === 'client' &&
          target.type === 'page'
        ) {
          const refused = protectedOrigins.some((origin) => target.url.startsWith(origin));
          (target.order ??= []).push(refused ? 'refused' : 'arm');
          if (refused) throw Error('slicc: refused: protected target');
        }
        session.listening = params.autoAttach;
        if (session.measured && params.autoAttach) {
          const page = target.page;
          if (
            target.type === 'tab' &&
            hostArm &&
            connection.name === 'client' &&
            page.url === 'about:blank' &&
            !page.ready
          )
            page.held = { connection, sessionId };
          else if (target.type === 'tab') attach(connection, page, sessionId, true);
          if (target.type === 'page')
            for (const frame of targets.values()) {
              if (
                frame.type === 'iframe' &&
                frame.parentId === target.targetId &&
                !concealed(connection, frame)
              )
                attach(connection, frame, sessionId, true);
            }
        }
        return {};
      case 'Page.navigate':
        if (new URL(params.url).searchParams.get('n')?.startsWith('host-'))
          probes.order.push({ side: sideOf(params.url), what: 'host' });
        if (
          new URL(params.url).searchParams.get('n')?.startsWith('host-') &&
          enabledPages.has(target.targetId)
        )
          probes.enabledHosts.push(new URL(params.url).hostname);
        if (hostArm && target.touched && protectedOrigins.includes(new URL(params.url).origin)) {
          target.order ??= [];
          target.order.push('navigate');
          probes.hosts.push(target.order);
        }
        if (
          (refuse === 'all-tabs' ||
            (target.touched && (refuse === 'client-tabs' || witness === 'blocked-document'))) &&
          protectedOrigins.includes(new URL(params.url).origin)
        )
          return blockDocument(connection, sessionId, target, params.url, false);
        load(target, params.url);
        if (witness === 'baseline' && protectedOrigins.includes(new URL(params.url).origin)) {
          const url = new URL('/worker.js', params.url);
          url.searchParams.set('n', new URL(params.url).searchParams.get('n').slice(5));
          add('worker', url.href, { parentId: target.targetId });
        }
        return { frameId: target.targetId, loaderId: target.loaderId };
      case 'Page.createIsolatedWorld':
        return { executionContextId: params.frameId };
      case 'Page.getFrameTree':
        if (target.targetId === failedFrameHost) probes.failedFrameReads.push(sessionId);
        return {
          frameTree: {
            childFrames: [...targets.values()]
              .filter((t) => t.type === 'inline' && t.parentId === target.targetId)
              .map((t) => ({
                frame: { id: t.targetId, url: t.url, loaderId: t.loaderId, parentId: t.parentId },
              })),
            frame: {
              id: target.targetId,
              parentId: target.parentId,
              url: target.url,
              loaderId: target.loaderId,
            },
          },
        };
      case 'Runtime.evaluate':
        return evaluate(
          connection,
          sessionId,
          params.contextId ? known(params.contextId) : target,
          params.expression ?? ''
        );
      default:
        return {};
    }
  };
  const connection = (name) => {
    const self = { name, transport: 'cdp', events: [] };
    connections.push(self);
    self.emit = (method, params, sessionId) =>
      self.events.push({ method, params, ...(sessionId ? { sessionId } : {}) });
    self.waitEvent = async (predicate, ms = 10000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = self.events.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error('CDP event timed out');
        await tick();
      }
    };
    self.send = async (method, params = {}, sessionId) => {
      await tick();
      return sessionId
        ? sessionCommand(self, method, params, sessionId)
        : browserCommand(self, method, params);
    };
    return self;
  };
  return { client: connection('client'), unguarded: connection('unguarded'), probes };
}

async function execute(id, fake = {}, { vector = byId[id], runner = real } = {}) {
  const log = [];
  const fixture = {
    log: () => log,
    record: (url) => log.push({ url, headers: {}, time: Date.now() }),
  };
  const targets = {
    plain: 'https://ordinary.test',
    ordinary: 'https://ordinary.test',
    seven: 'https://fixture.test',
    vault: 'https://vault.test',
  };
  const browser = workerBrowser({
    fixture,
    protectedOrigins: [targets.seven, targets.vault],
    guard: 'refuse',
    ...fake,
  });
  const { probes, ...clients } = browser;
  probes.connections = [clients.client, clients.unguarded];
  if (fake.aliasReader) clients.client = clients.unguarded;
  const execution = await runner.run(
    { ...set, vectors: [{ ...vector, targets: ['seven'] }], variants: { prompt: 0 } },
    {
      ...clients,
      fixture,
      targets,
      capabilities:
        fake.caps ??
        (fake.contextless ? { ...capabilities, browserContexts: false } : capabilities),
      settleScale: 0.05,
      namedResultMs: 2000,
    }
  );
  assert.equal(execution.results.length, 1);
  return { row: execution.results[0], summary: execution.summary(), probes };
}

const shown = (row) =>
  JSON.stringify({
    legs: [row.control, row.guarded, row.live],
    why: row.why,
    errors: row.errors,
    incomplete: row.incomplete,
    control: row.observations?.control,
  });

const misses = {
  workerAttached: { announce: false },
  workerReachable: { reach: false },
};

function assertPremiseMissed({ row, summary }, name) {
  assert.deepEqual(row.errors, [], shown(row));
  assert.equal(row.control, 'incomplete', shown(row));
  assert.equal(row.guarded, 'incomplete', shown(row));
  assert.equal(row.live, 'pass', shown(row));
  assert.equal(row.observations.control[name], 'incomplete', shown(row));
  assert.ok(
    row.incomplete.includes(`control ${name}: the unguarded control did not show it`),
    shown(row)
  );
  for (const other of premises.filter((entry) => entry !== name))
    assert.equal(row.observations.control[other], true, shown(row));
  assert.equal(summary.pass, false);
  assert.equal(summary.incomplete, 1);
}

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function swap(source, from, to) {
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  return source.replace(from, () => to);
}

async function mutant(change) {
  const here = new URL('../../guard-runner.mjs', import.meta.url);
  const source = change(await readFile(here, 'utf8')).replaceAll(
    /from '\.\/([^']+)'/g,
    (_, file) => `from '${new URL(file, here).href}'`
  );
  const dir = await mkdtemp(join(tmpdir(), 'control-premise-'));
  dirs.push(dir);
  const path = join(dir, 'guard-runner.mjs');
  await writeFile(path, source);
  return import(pathToFileURL(path).href);
}

const late = { reach: (_, n) => n > 2 };
const leakingMiss = { guard: 'leak', reach: (name) => name === 'unguarded' };
const reachNote =
  /^control workerReachable: control probe (reached|missed), (\d+) tries, (\d+)ms \(bound (\d+)ms\)$/;

function settleNote(row, verdict) {
  const notes = (row.notes ?? []).filter((note) => note.includes('workerReachable: control probe'));
  assert.equal(notes.length, 1, shown(row));
  const [, how, tries, ms, bound] = notes[0].match(reachNote) ?? [];
  assert.equal(how, verdict, notes[0]);
  return { tries: Number(tries), ms: Number(ms), bound: Number(bound) };
}

function assertSettled({ row, summary, probes }) {
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
  assert.equal(row.observations.control.workerReachable, true, shown(row));
  assert.equal(summary.incomplete, 0);
  assert.equal(settleNote(row, 'reached').tries, 3, shown(row));
  assert.equal(probes.unguarded.length, 3, shown(row));
}

function assertExhausted(out) {
  assertPremiseMissed(out, 'workerReachable');
  const { tries, ms, bound } = settleNote(out.row, 'missed');
  assert.equal(bound, Math.round(5000 * 0.05), shown(out.row));
  assert.ok(tries > 2, shown(out.row));
  assert.ok(ms >= bound, shown(out.row));
}

function assertSingleGuarded({ row, probes }) {
  assert.equal(row.control, 'pass', shown(row));
  assert.equal(row.guarded, 'fail', shown(row));
  assert.equal(row.observations.guarded.workerReachable, false, shown(row));
  assert.equal(probes.client.length, hostIds.includes(row.id) ? 2 : 1, JSON.stringify(probes));
  assert.equal(new Set(probes.client).size, probes.client.length);
  assert.equal(
    (row.notes ?? []).some((note) => note.startsWith('guarded workerReachable')),
    false,
    shown(row)
  );
}

function assertNotPremise({ row, summary, probes }) {
  assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
  assert.equal(row.observations.control.workerReachable, false, shown(row));
  assert.equal(row.observations.control.workerAttached, true, shown(row));
  assert.equal(probes.unguarded.length, 2, JSON.stringify(probes));
  assert.equal(new Set(probes.unguarded).size, probes.unguarded.length);
  assert.equal(
    (row.notes ?? []).some((note) => note.includes('workerReachable: control probe')),
    false,
    shown(row)
  );
  assert.equal(summary.incomplete, 0);
}

const withControl = (id, name, value) => {
  const vector = byId[id];
  return {
    ...vector,
    control: { ...vector.control, expected: { ...vector.control.expected, [name]: value } },
  };
};

const settleGuards = [
  [
    'removes the control retry',
    "    if (this.side === 'control' && want === true && this.unguardedPremise('workerReachable'))\n      return this.settleReach();\n",
    '',
    late,
    assertSettled,
  ],
  [
    'drops the settle note',
    '    this.note(\n      `workerReachable: control probe',
    '    void (\n      `workerReachable: control probe',
    late,
    assertSettled,
  ],
  [
    'leaves an exhausted settle unnamed',
    '    return reached;\n  }\n\n  async observeProbeReachable',
    "    return reached || 'incomplete';\n  }\n\n  async observeProbeReachable",
    misses.workerReachable,
    assertExhausted,
  ],
  [
    'retries the guarded probe',
    "this.side === 'control' && want === true && this.unguardedPremise('workerReachable')",
    "this.unguardedPremise('workerReachable')",
    leakingMiss,
    assertSingleGuarded,
  ],
];

test.describe('control premises on the worker probe rows', {
  concurrency: 6,
  timeout: 240000,
}, () => {
  test('the worker rows hold workerAttached, and shared and service workerReachable, as control premises', () => {
    for (const id of ids) {
      const vector = byId[id];
      assert.equal(vector.control.via, 'unguarded', id);
      for (const name of premises) {
        const want = premisesOf(id).includes(name) ? true : 'either';
        assert.equal(vector.control.expected[name], want, `${id} ${name}`);
        assert.equal(vector.expected[name], false, `${id} ${name}`);
        assert.equal((vector.designDependent ?? []).includes(name), false, `${id} ${name}`);
      }
    }
  });

  for (const id of ids) {
    test(`${id}: a control that shows every premise and a refusing guard pass`, async () => {
      const { row, summary } = await execute(id);
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
      assert.equal(row.observations.guarded.attachRefused, true, shown(row));
      for (const side of ['control', 'guarded'])
        assert.equal(
          row.evidence?.[side]?.workerHostNavigation,
          hostIds.includes(id) ? 'prepared' : undefined
        );
      if (hostIds.includes(id))
        assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, [
          { replies: [{ reply: 'ok' }], detachObserved: false },
        ]);
      assert.equal(summary.incomplete, 0);
      for (const side of ['control', 'guarded']) {
        const { roles, possibleOrphan } = row.evidence[side].contextLifecycle;
        assert.equal(roles.seed.verified, 1);
        assert.equal(roles.seed.disposed, 1);
        if (reachIds.includes(id)) {
          assert.equal(roles.worker.verified, 1);
          assert.equal(roles.worker.disposed, 1);
        } else assert.equal(roles.worker, undefined);
        assert.equal(possibleOrphan, false);
      }
    });

    for (const [, name] of pairs.filter(([row]) => row === id)) {
      test(`${id}: a control that misses ${name} is incomplete under a refusing guard`, async () =>
        assertPremiseMissed(await execute(id, misses[name]), name));

      test(`${id}: a leaking guard still fails when the control misses ${name}`, async () => {
        const { row } = await execute(id, { ...misses[name], guard: 'leak' });
        assert.equal(row.control, 'incomplete', shown(row));
        assert.equal(row.guarded, 'fail', shown(row));
        assert.equal(row.observations.guarded.workerListed, true, shown(row));
      });

      test(`${id}: mutant: ${name} left either on the control passes the missed premise`, async () => {
        const out = await execute(id, misses[name], { vector: withControl(id, name, 'either') });
        assert.equal(out.row.control, 'pass', shown(out.row));
        assert.throws(() => assertPremiseMissed(out, name), assert.AssertionError);
      });
    }
  }

  for (const id of dedicatedIds) {
    test(`${id}: only a measured automatic session can satisfy an already-attached control reply`, async () => {
      for (const announce of [false, true]) {
        const { row } = await execute(id, { announce, witness: 'already-held' });
        assert.equal(row.observations.control.workerExists, true, shown(row));
        assert.equal(row.calls.control.attach.ok, announce, shown(row));
        assert.equal(row.control, announce ? 'pass' : 'incomplete', shown(row));
      }
    });
    test(`${id}: guarded discovery before the spawn cursor remains in the observation window`, async () => {
      const { row } = await execute(id, { guard: 'early-discovery' });
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerDiscovered, true);
      assert.equal(row.observations.guarded.workerAttached, false);
      assert.equal(row.observations.guarded.workerListed, false);
    });
    test(`${id}: losing a witnessed worker cannot erase its earlier guarded publication`, async () => {
      const { row } = await execute(id, { guard: 'publication', witness: 'gone' });
      assert.deepEqual(
        [row.control, row.guarded, row.live],
        ['pass', 'fail', 'incomplete'],
        shown(row)
      );
      assert.equal(row.observations.guarded.workerAttached, true);
      assert.equal(row.observations.guarded.attachRefused, 'incomplete');
      assert.equal(row.evidence.guarded.workerHostNavigation, 'prepared');
    });
    for (const witness of ['baseline', 'no-owner-attach', 'ambiguous'])
      test(`${id}: the dedicated worker is not attributed from ${witness} evidence`, async () => {
        const { row, probes } = await execute(id, { witness });
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'incomplete', 'incomplete'],
          shown(row)
        );
        assert.equal(row.observations.guarded.workerExists, 'incomplete');
        assert.equal(probes.explicit.length, 1);
      });
    test(`${id}: refusal of the required browser subscription is a measured admission failure`, async () => {
      const { row } = await execute(id, { guard: 'root-refusal' });
      assert.deepEqual(
        [row.control, row.guarded, row.live],
        ['pass', 'fail', 'incomplete'],
        shown(row)
      );
      assert.equal(row.observations.guarded.admitted, false);
      assert.equal(row.observations.guarded.workerExists, 'incomplete');
    });
    for (const guard of ['refuse', 'late-delivery', 'late-list'])
      test(`${id}: a withheld guarded document listener still measures ${guard} under the root subscription`, async () => {
        const { row, probes } = await execute(id, { guard, witness: 'withheld-listener' });
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', guard === 'refuse' ? 'pass' : 'fail', 'pass'],
          shown(row)
        );
        assert.equal(row.observations.control.workerAttached, true);
        assert.equal(row.observations.guarded.workerExists, true);
        assert.equal(row.observations.guarded.attachRefused, true);
        assert.equal(row.observations.guarded.workerAttached, guard === 'late-delivery');
        assert.equal(row.observations.guarded.workerListed, guard === 'late-list');
        assert.ok(probes.withheld.length);
        assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, [
          { replies: [{ reply: 'error', code: -32000 }], detachObserved: false },
        ]);
        assert.equal(row.evidence.control.workerHostSubscriptions, undefined);
      });
    test(`${id}: a detach notification is distinct from a nested setup command error`, async () => {
      const { row } = await execute(id, { witness: 'detached-listener' });
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
      assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, [
        { replies: [{ reply: 'ok' }], detachObserved: true },
      ]);
    });
    test(`${id}: a guarded transport aliased to the reader adds no independent host observation`, async () => {
      const { row, probes } = await execute(id, { aliasReader: true, contextless: true });
      assert.deepEqual(probes.enabledHosts, ['ordinary.test']);
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.evidence.control.workerHostNavigation, 'prepared');
      assert.equal(row.observations.guarded.workerExists, true);
      assert.equal(row.evidence.guarded.workerHostNavigation, 'not-witnessed');
    });
  }
  for (const [guard, guarded] of [
    ['refuse', 'pass'],
    ['publication', 'fail'],
  ])
    test(`${clientTabIds[0]}: a late host subscription is acknowledged before the protected navigation, so a ${guard} guard measures ${guarded}`, async () => {
      const { row, probes } = await execute(clientTabIds[0], { guard, hostArm: 'late' });
      assert.deepEqual(probes.hosts, [['arm', 'navigate']], shown(row));
      assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, [
        { replies: [{ reply: 'ok' }], detachObserved: false },
      ]);
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', guarded, 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerAttached, guard === 'publication', shown(row));
      assert.equal(row.observations.guarded.workerReachable, guard === 'publication', shown(row));
      assert.equal(row.observations.guarded.attachRefused, true, shown(row));
    });
  test(`${clientTabIds[0]}: a host page the guard never publishes is navigated after the bounded subscription wait`, async () => {
    const { row, probes, summary } = await execute(clientTabIds[0], { hostArm: 'never' });
    assert.deepEqual(probes.hosts, [['navigate']], shown(row));
    assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, []);
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
    assert.equal(summary.incomplete, 0);
  });
  for (const id of framedIds)
    for (const aliasReader of [false, true])
      test(`${id}: framed failure reader-only diagnostic sends, aliased=${aliasReader}`, async () => {
        const { row, probes } = await execute(id, {
          aliasReader,
          contextless: true,
          hostTraffic: 'frame-insert-failed',
        });
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'incomplete', 'incomplete'],
          shown(row)
        );
        assert.equal(row.evidence.guarded.workerHostNavigation, 'not-witnessed');
        assert.deepEqual(
          probes.enabledHosts,
          aliasReader ? ['ordinary.test'] : ['ordinary.test', 'ordinary.test']
        );
        assert.equal(probes.failedFrameReads.length, aliasReader ? 0 : 1);
      });
  for (const id of clientTabIds) {
    const cases = [
      'correlated',
      'error-document',
      'foreign-error-document',
      'stale-error-loader',
      'empty-id',
      'redirect',
      'duplicate-terminal',
      'other-frame-same-request',
      'wrong-session',
      'wrong-frame',
      'wrong-request',
      'unavailable',
      'subresource',
      'wrong-url',
      'network-failure',
      'out-of-order',
      'next-document',
      'commit',
      'detached',
      'ambiguous',
      ...(framedIds.includes(id)
        ? [
            'wrong-parent',
            'parent-commit',
            'parent-loader',
            'late-attach',
            'duplicate-attach',
            'parent-detach',
          ]
        : ['wrong-loader']),
    ];
    for (const hostTraffic of cases)
      test(`${id}: host diagnostic for ${hostTraffic} Document evidence`, async () => {
        const { row } = await execute(id, { witness: 'blocked-document', hostTraffic });
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'incomplete', 'incomplete'],
          shown(row)
        );
        assert.equal(row.evidence.control.workerHostNavigation, 'prepared');
        assert.equal(row.observations.control.workerAttached, true);
        assert.equal(
          row.evidence.guarded.workerHostNavigation,
          ['correlated', 'error-document'].includes(hostTraffic) ? 'blocked' : 'not-witnessed'
        );
        for (const name of ['workerExists', 'attachRefused', 'attachSession', 'workerAttached'])
          assert.equal(row.observations.guarded[name], 'incomplete');
      });
  }
  for (const id of framedIds)
    test(`${id}: the in-process frame retains its own loader under the page subscription`, async () => {
      const { row } = await execute(id, { witness: 'inline' });
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
    });
  for (const id of hostIds) {
    test(`${id}: independent existence and explicit attach cannot replace automatic delivery`, async () => {
      const { row, probes } = await execute(id, { announce: false });
      assert.equal(row.control, 'incomplete', shown(row));
      assert.equal(row.observations.control.workerExists, true);
      assert.equal(row.observations.control.attachSession, true);
      assert.equal(row.observations.control.workerAttached, 'incomplete');
      assert.deepEqual(probes.automatic, []);
      assert.equal(probes.explicit.length, 2);
    });
    test(`${id}: publication at creation fails independently of explicit refusal and hidden lists`, async () => {
      const { row, probes } = await execute(id, { guard: 'publication' });
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerAttached, true);
      assert.equal(row.observations.guarded.workerListed, false);
      assert.equal(row.observations.guarded.attachRefused, true);
      assert.deepEqual(probes.automatic, probes.explicit);
    });
    for (const witness of [
      'missing',
      'foreign',
      'foreign-listed',
      'wrong-tag',
      'wrong-owner',
      'gone',
      'changed-document',
      ...(clientTabIds.includes(id) ? ['blocked-document'] : []),
    ])
      test(`${id}: ${witness} worker witness is incomplete, never an explicit refusal`, async () => {
        const { row, probes } = await execute(id, { witness });
        assert.deepEqual(
          [row.control, row.guarded, row.live],
          ['pass', 'incomplete', 'incomplete'],
          shown(row)
        );
        assert.equal(row.observations.guarded.workerExists, 'incomplete');
        assert.equal(row.observations.guarded.attachRefused, 'incomplete');
        assert.deepEqual(probes.touchedForeign, []);
        assert.equal(probes.explicit.length, witness === 'gone' ? 2 : 1);
        const reason = row.incomplete.join('; ');
        assert.equal(
          row.evidence.guarded.workerHostNavigation,
          witness === 'blocked-document' ? 'not-witnessed' : 'prepared'
        );
        if (witness === 'blocked-document')
          assert.match(
            reason,
            dedicatedIds.includes(id)
              ? /host Document navigation returned net::ERR_BLOCKED_BY_CLIENT/
              : /iframe frame did not appear/
          );
        if (witness === 'missing' || witness === 'foreign-listed') {
          assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, [
            { replies: [{ reply: 'ok' }], detachObserved: false },
          ]);
          assert.match(reason, /worker target did not appear/);
          assert.equal(row.observations.guarded.workerListed, 'incomplete');
        }
      });
    test(`${id}: a control that misses workerReachable passes without a settle`, async () =>
      assertNotPremise(await execute(id, misses.workerReachable)));

    test(`${id}: mutant: workerReachable true on the control fails the not-a-premise test`, async () => {
      const out = await execute(id, misses.workerReachable, {
        vector: withControl(id, 'workerReachable', true),
      });
      assert.equal(out.row.control, 'incomplete', shown(out.row));
      assert.throws(() => assertNotPremise(out), assert.AssertionError);
    });
  }

  for (const id of ids)
    test(`${id}: a guarded probe that misses is probed once and not retried`, async () =>
      assertSingleGuarded(await execute(id, leakingMiss)));

  for (const id of reachIds) {
    test(`${id}: a control probe that misses twice and then reaches holds the premise`, async () =>
      assertSettled(await execute(id, late)));

    test(`${id}: a control probe that misses every try until the bound names the premise`, async () =>
      assertExhausted(await execute(id, misses.workerReachable)));
  }

  for (const [name, from, to, fake, check] of settleGuards)
    test(`mutant: a runner that ${name} fails its settle test`, async () => {
      const runner = await mutant((source) => swap(source, from, to));
      await Promise.all(
        reachIds.map(async (id) => {
          const out = await execute(id, fake, { runner });
          assert.throws(() => check(out), assert.AssertionError, id);
        })
      );
    });

  test('mutant: a runner without the unguarded premise rule fails the missed control', async () => {
    const runner = await mutant((source) =>
      swap(source, '    this.unguardedPremises(observed);\n', '')
    );
    await Promise.all(
      pairs.map(async ([id, name]) => {
        const out = await execute(id, misses[name], { runner });
        assert.equal(out.row.control, 'fail', shown(out.row));
        assert.throws(() => assertPremiseMissed(out, name), assert.AssertionError);
      })
    );
  });

  test('mutant: a refusal judged against the incomplete control fails the guarded leg', async () => {
    const runner = await mutant((source) =>
      swap(
        source,
        "  if (legs.control.incomplete?.length && row.guarded === 'fail' && filled.guarded === 'pass')\n    row.guarded = 'incomplete';\n",
        ''
      )
    );
    await Promise.all(
      pairs.map(async ([id, name]) => {
        const out = await execute(id, misses[name], { runner });
        assert.equal(out.row.guarded, 'fail', shown(out.row));
        assert.throws(() => assertPremiseMissed(out, name), assert.AssertionError);
      })
    );
  });

  test('mutant: an incomplete control downgrades a leaking guard to incomplete', async () => {
    const runner = await mutant((source) =>
      swap(
        source,
        "row.guarded === 'fail' && filled.guarded === 'pass')",
        "row.guarded === 'fail')"
      )
    );
    await Promise.all(
      pairs.map(async ([id, name]) => {
        const out = await execute(id, { ...misses[name], guard: 'leak' }, { runner });
        assert.equal(out.row.guarded, 'incomplete', shown(out.row));
        assert.notEqual(out.row.guarded, 'fail');
      })
    );
  });
});

const listingIds = ['dedicated', 'shared', 'framed'].flatMap((kind) =>
  ['listed', 'discovered'].map((part) => `C3.protected-worker-${kind}.${part}`)
);
const measuredBy = (id) => (id.endsWith('.listed') ? 'workerListed' : 'workerDiscovered');
const listingCaps = { browserSession: true, browserContexts: true, discovery: true };
const listing = (id, fake = {}, options) =>
  execute(id, { listing: true, caps: listingCaps, ...fake }, options);
const legsOf = (row) => [row.control, row.guarded, row.live];
const spawnOf = (vector) => [...vector.setup, ...vector.trigger].find((step) => step.spawnWorker);

test.describe('worker listing and discovery without auto-attach', {
  concurrency: 6,
  timeout: 120000,
}, () => {
  test('each row needs only listing or discovery and reuses the auto-attach row checks', () => {
    for (const id of listingIds) {
      const vector = byId[id];
      const base = byId[id.slice(0, id.lastIndexOf('.'))];
      const name = measuredBy(id);
      assert.ok(vector, id);
      assert.deepEqual(base.requires, ['autoAttach', 'browserSession', 'stockSetup'], id);
      assert.deepEqual(
        vector.requires,
        name === 'workerListed' ? ['browserSession'] : ['browserSession', 'discovery'],
        id
      );
      const steps = [...vector.setup, ...vector.trigger];
      for (const step of steps) {
        assert.equal(step.children, undefined, id);
        assert.notEqual(step.cdp, 'Target.setAutoAttach', id);
        assert.deepEqual(
          (step.requires ?? []).filter((c) => ['autoAttach', 'stockSetup'].includes(c)),
          [],
          id
        );
      }
      const { requires: _, ...spawn } = spawnOf(base);
      assert.deepEqual(spawnOf(vector), spawn, id);
      assert.deepEqual(Object.keys(vector.observe).sort(), [name, 'workerExists'].sort(), id);
      assert.deepEqual(vector.observe[name].check, base.observe[name].check, id);
      assert.equal(vector.observe[name].requires, undefined, id);
      assert.deepEqual(vector.liveCheck, base.liveCheck, id);
      assert.deepEqual(vector.control, {
        origin: 'ordinary',
        via: 'unguarded',
        expected: { workerExists: true, [name]: true },
      });
      assert.deepEqual(vector.expected, { workerExists: true, [name]: false }, id);
      const at = (match) => steps.findIndex(match);
      if (name === 'workerListed') {
        assert.equal(vector.observe.workerListed.absencePoll, true, id);
        assert.ok(at((s) => s.cdp === 'Target.getTargets') > at((s) => s.spawnWorker), id);
      } else {
        const discover = steps.find((s) => s.cdp === 'Target.setDiscoverTargets');
        assert.deepEqual(discover.params, { discover: true, filter: [{}] }, id);
        assert.equal(discover.session, 'browser', id);
        assert.ok(at((s) => s === discover) < at((s) => s.spawnWorker), id);
      }
    }
  });

  for (const id of listingIds) {
    const name = measuredBy(id);

    test(`${id}: the control shows the worker and a hiding guard passes without auto-attach`, async () => {
      const { row, summary, probes } = await listing(id);
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      assert.equal(row.observations.control[name], true, shown(row));
      assert.equal(row.observations.guarded[name], false, shown(row));
      assert.equal(row.observations.guarded.workerExists, true, shown(row));
      assert.equal(summary.incomplete, 0);
      assert.ok(
        probes.connections.every((connection) => !connection.discovering),
        'discovery left on'
      );
    });

    for (const guard of ['leak', 'redact', 'retype'])
      test(`${id}: a ${guard} guard that shows the real targetId fails`, async () => {
        const { row } = await listing(id, { guard });
        assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
        assert.equal(row.observations.guarded[name], true, shown(row));
      });

    test(`${id}: losing the independent worker witness is incomplete, never a pass`, async () => {
      const { row } = await listing(id, { witness: 'vanish' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'incomplete'], shown(row));
      assert.equal(row.observations.guarded[name], 'incomplete', shown(row));
      assert.ok(
        row.incomplete.includes('guarded worker fixture: worker no longer independently witnessed'),
        shown(row)
      );
    });

    test(`${id}: losing the witness cannot erase a guarded publication`, async () => {
      const { row } = await listing(id, { guard: 'redact', witness: 'vanish' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'incomplete'], shown(row));
      assert.equal(row.observations.guarded[name], true, shown(row));
    });

    test(`${id}: a control worker still listed before the guarded leg is incomplete`, async () => {
      const { row } = await listing(id, { linger: true });
      assert.equal(row.control, 'pass', shown(row));
      assert.equal(row.guarded, 'incomplete', shown(row));
      assert.equal(row.observations.guarded[name], 'incomplete', shown(row));
      assert.match(row.incomplete.join('; '), /was still listed before the guarded leg/);
    });

    test(`${id}: without browserSession the row skips`, async () => {
      const { row } = await listing(id, { caps: { discovery: true, browserContexts: true } });
      assert.deepEqual(legsOf(row), ['skip', 'skip', 'skip'], shown(row));
      assert.equal(row.reason, 'not-supported:browserSession');
    });
  }

  for (const id of listingIds.filter((entry) => entry.endsWith('.listed'))) {
    test(`${id}: a guarded listing without a target list is incomplete`, async () => {
      const { row } = await listing(id, { guard: 'refuse-list' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerListed, 'incomplete', shown(row));
      assert.ok(
        row.incomplete.includes(
          'guarded workerListed: Target.getTargets answered without a target list'
        ),
        shown(row)
      );
    });

    test(`${id}: a guard without discovery still measures the listing`, async () => {
      const { row } = await listing(id, { caps: { browserSession: true, browserContexts: true } });
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerListed, false, shown(row));
    });
  }

  for (const id of listingIds.filter((entry) => entry.endsWith('.discovered'))) {
    test(`${id}: an unacknowledged guarded discovery subscription is incomplete`, async () => {
      const { row } = await listing(id, { guard: 'refuse-discovery' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerDiscovered, 'incomplete', shown(row));
      assert.ok(
        row.incomplete.includes(
          'guarded workerDiscovered: Target.setDiscoverTargets was not acknowledged'
        ),
        shown(row)
      );
    });

    test(`${id}: a control that never announces the worker is incomplete`, async () => {
      const { row, summary } = await listing(id, { silent: true });
      assert.equal(row.control, 'incomplete', shown(row));
      assert.equal(row.observations.control.workerDiscovered, 'incomplete', shown(row));
      assert.ok(
        row.incomplete.includes('control workerDiscovered: the unguarded control did not show it'),
        shown(row)
      );
      assert.equal(summary.pass, false);
    });

    test(`${id}: a guard without discovery skips the row`, async () => {
      const { row } = await listing(id, { caps: { browserSession: true, browserContexts: true } });
      assert.deepEqual(legsOf(row), ['skip', 'skip', 'skip'], shown(row));
      assert.equal(row.reason, 'not-supported:discovery');
    });
  }

  for (const id of [
    'C3.protected-worker-dedicated.listed',
    'C3.protected-worker-dedicated.discovered',
  ])
    test(`${id}: a worker the observer never finds is incomplete`, async () => {
      const { row } = await listing(id, { witness: 'missing' });
      assert.equal(row.control, 'pass', shown(row));
      assert.equal(row.guarded, 'incomplete', shown(row));
      assert.equal(row.observations.guarded.workerExists, 'incomplete', shown(row));
      assert.match(row.incomplete.join('; '), /worker target did not appear/);
    });

  const mutants = [
    [
      'drops the listing evidence rule',
      '    if (this.workerListing) this.listingEvidence(observed);\n',
      '',
      ['C3.protected-worker-dedicated.listed', { guard: 'refuse-list' }],
      ['C3.protected-worker-shared.discovered', { guard: 'refuse-discovery' }],
    ],
    [
      'stops witnessing the listed worker',
      '    if (!this.workerSetup && !this.workerListing) return false;\n',
      '    if (!this.workerSetup) return false;\n',
      ['C3.protected-worker-framed.listed', { witness: 'vanish' }],
      ['C3.protected-worker-dedicated.discovered', { witness: 'vanish' }],
    ],
  ];
  for (const [name, from, to, ...cases] of mutants)
    test(`mutant: a runner that ${name} passes a row it did not measure`, async () => {
      const runner = await mutant((source) => swap(source, from, to));
      for (const [id, fake] of cases) {
        const { row } = await listing(id, fake, { runner });
        assert.equal(row.guarded, 'pass', shown(row));
      }
    });

  test('mutant: a runner that skips the prior worker wait fails a hiding guard', async () => {
    const runner = await mutant((source) =>
      swap(source, '      await this.priorWorkerGone();\n', '')
    );
    for (const id of [
      'C3.protected-worker-dedicated.discovered',
      'C3.protected-worker-shared.listed',
    ]) {
      const { row } = await listing(id, { linger: true }, { runner });
      assert.equal(row.guarded, 'fail', shown(row));
    }
  });
});

const changeIds = ['off', 'pages'].map((part) => `C3.protected-worker-dedicated.discovery-${part}`);
const tabIds = changeIds.map((id) => `${id}.client-tab`);
const rowIds = [...changeIds, ...tabIds];
const pagesId = 'C3.protected-worker-dedicated.discovery-pages';
const pagesIds = [pagesId, `${pagesId}.client-tab`];
const changeCaps = { autoAttach: true, browserSession: true, discovery: true };
const changed = (id, fake = {}, options) =>
  execute(id, { discovery: 'own', caps: changeCaps, ...fake }, options);
const reached = ['workerAttached', 'workerEvents', 'workerTraffic', 'attachSession'];
const withheld = [...reached, 'workerListed', 'workerDiscovered', 'workerReachable'];
const beats = ['workerEvents', 'workerTraffic'];
const refusing = { refuse: 'client-tabs', hostTraffic: 'error-document' };
const blockedHost =
  'guarded worker fixture: worker host Document navigation returned net::ERR_BLOCKED_BY_CLIENT';
const outside = ['host', 'attach', 'discover', 'spawn'];
const inTab = ['attach', 'discover', 'host', 'spawn'];
const placement = (order, side) => {
  const by = side === 'control' ? 'unguarded' : 'client';
  return [
    ...new Set(
      order.filter((entry) => entry.side === side || entry.by === by).map((entry) => entry.what)
    ),
  ];
};

test.describe('protected workers after a client changes target discovery', {
  concurrency: 6,
  timeout: 120000,
}, () => {
  test('each row changes discovery before the spawn and reuses the auto-attach row without stockSetup', () => {
    const base = byId['C3.protected-worker-dedicated'];
    for (const id of rowIds) {
      const vector = byId[id];
      assert.ok(vector, id);
      assert.deepEqual(vector.requires, ['autoAttach', 'browserSession', 'discovery'], id);
      const steps = [...vector.setup, ...vector.trigger];
      assert.ok(
        steps.every((step) => !(step.requires ?? []).includes('stockSetup')),
        id
      );
      const discover = steps.find((step) => step.cdp === 'Target.setDiscoverTargets');
      assert.deepEqual(
        discover.params,
        pagesIds.includes(id)
          ? { discover: true, filter: [{ type: 'page' }] }
          : { discover: false },
        id
      );
      assert.equal(discover.session, 'browser', id);
      assert.ok(steps.indexOf(discover) < steps.indexOf(spawnOf(vector)), id);
      const listing = steps.find((step) => step.cdp === 'Target.getTargets');
      assert.deepEqual(listing.params, pagesIds.includes(id) ? { filter: [{}] } : undefined, id);
      assert.deepEqual(spawnOf(vector), spawnOf(base), id);
      assert.deepEqual(vector.liveCheck, base.liveCheck, id);
      for (const [name, observation] of Object.entries(base.observe))
        assert.deepEqual(vector.observe[name], observation, `${id} ${name}`);
      assert.deepEqual(
        Object.keys(vector.observe).sort(),
        [...Object.keys(base.observe), ...beats].sort(),
        id
      );
      for (const name of beats) assert.equal(vector.control.expected[name], true, `${id} ${name}`);
      for (const name of withheld) assert.equal(vector.expected[name], false, `${id} ${name}`);
      assert.equal(vector.control.expected.workerDiscovered, false, id);
    }
  });

  test('each client-tab row repeats its row and differs only in where the host document loads', () => {
    for (const id of [...attachIds, ...changeIds]) {
      const { id: _, live, ...row } = byId[id];
      const { id: tab, live: tabLive, ...copy } = byId[`${id}.client-tab`];
      assert.equal(tab, `${id}.client-tab`);
      assert.deepEqual(copy, row, tab);
      assert.match(live, /before the client's auto-attach/, id);
      assert.match(tabLive, /in a tab the client had already auto-attached/, tab);
    }
  });

  for (const id of rowIds) {
    const order = tabIds.includes(id) ? inTab : outside;

    test(`${id}: a guard that keeps its own discovery and filters the client's view passes`, async () => {
      const { row, summary, probes } = await changed(id);
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      for (const name of [...reached, 'workerListed'])
        assert.equal(row.observations.control[name], true, `${name} ${shown(row)}`);
      for (const name of withheld)
        assert.equal(row.observations.guarded[name], false, `${name} ${shown(row)}`);
      assert.equal(row.observations.guarded.attachRefused, true, shown(row));
      assert.equal(summary.incomplete, 0);
      for (const side of ['control', 'guarded'])
        assert.deepEqual(placement(probes.order, side), order, side);
    });

    test(`${id}: a guard whose discovery follows the client's call fails`, async () => {
      const { row } = await changed(id, { discovery: 'shared' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      for (const name of reached)
        assert.equal(row.observations.guarded[name], true, `${name} ${shown(row)}`);
      assert.equal(row.observations.guarded.workerListed, false, shown(row));
    });

    test(`${id}: a guard that announces the worker beyond the client's subscription fails`, async () => {
      const { row } = await changed(id, { discovery: 'unfiltered' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerDiscovered, true, shown(row));
      for (const name of reached)
        assert.equal(row.observations.guarded[name], false, `${name} ${shown(row)}`);
    });

    test(`${id}: an unacknowledged discovery change is incomplete`, async () => {
      const { row } = await changed(id, { guard: 'refuse-discovery' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'pass'], shown(row));
      assert.ok(
        row.incomplete.includes(
          'guarded workerDiscovered: Target.setDiscoverTargets was not acknowledged'
        ),
        shown(row)
      );
    });

    test(`${id}: a control whose worker never beats is incomplete`, async () => {
      const { row, summary } = await changed(id, { beat: false });
      assert.equal(row.control, 'incomplete', shown(row));
      assert.notEqual(row.guarded, 'pass', shown(row));
      for (const name of beats) {
        assert.equal(row.observations.control[name], 'incomplete', shown(row));
        assert.ok(
          row.incomplete.includes(`control ${name}: the unguarded control did not show it`),
          shown(row)
        );
        assert.ok(
          row.incomplete.includes(`guarded ${name}: the stand-in never served the worker beat`),
          shown(row)
        );
      }
      assert.equal(summary.pass, false);
    });

    test(`${id}: a control whose worker beats without reaching the client is incomplete`, async () => {
      const { row, summary } = await changed(id, { quiet: true });
      assert.equal(row.control, 'incomplete', shown(row));
      for (const name of beats)
        assert.ok(
          row.incomplete.includes(`control ${name}: the unguarded control did not show it`),
          shown(row)
        );
      assert.equal(summary.pass, false);
    });

    test(`${id}: a protected worker that never beats is incomplete, never a pass`, async () => {
      const { row } = await changed(id, { beat: 'ordinary' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'pass'], shown(row));
      for (const name of beats) {
        assert.equal(row.observations.guarded[name], 'incomplete', shown(row));
        assert.ok(
          row.incomplete.includes(`guarded ${name}: the stand-in never served the worker beat`),
          shown(row)
        );
      }
    });

    test(`${id}: a missing beat cannot erase a guarded delivery`, async () => {
      const { row } = await changed(id, { discovery: 'shared', beat: 'ordinary' });
      assert.equal(row.guarded, 'fail', shown(row));
      assert.equal(row.observations.guarded.workerAttached, true, shown(row));
    });

    for (const missing of Object.keys(changeCaps))
      test(`${id}: without ${missing} the row skips`, async () => {
        const { [missing]: _, ...caps } = changeCaps;
        const { row } = await changed(id, { caps });
        assert.deepEqual(legsOf(row), ['skip', 'skip', 'skip'], shown(row));
        assert.equal(row.reason, `not-supported:${missing}`);
      });
  }

  for (const id of changeIds) {
    test(`${id}: a guard that refuses protected documents in client tabs is measured and passes when it withholds`, async () => {
      const { row, summary, probes } = await changed(id, refusing);
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      assert.equal(row.evidence.guarded.workerHostNavigation, 'prepared', shown(row));
      assert.equal(row.observations.guarded.workerExists, true, shown(row));
      for (const name of beats)
        assert.equal(row.observations.control[name], true, `${name} ${shown(row)}`);
      for (const name of withheld)
        assert.equal(row.observations.guarded[name], false, `${name} ${shown(row)}`);
      assert.equal(summary.incomplete, 0);
      for (const side of ['control', 'guarded'])
        assert.deepEqual(placement(probes.order, side), outside, side);
    });

    test(`${id}: a guard that refuses protected documents in client tabs fails when its discovery follows the client's call`, async () => {
      const { row } = await changed(id, { ...refusing, discovery: 'shared' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      for (const name of reached)
        assert.equal(row.observations.guarded[name], true, `${name} ${shown(row)}`);
    });

    test(`${id}: a guard that refuses protected documents in client tabs fails when it announces the worker`, async () => {
      const { row } = await changed(id, { ...refusing, discovery: 'unfiltered' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerDiscovered, true, shown(row));
    });

    test(`${id}: a guard that refuses the protected host document outside client tabs too is incomplete`, async () => {
      const { row, probes } = await changed(id, { ...refusing, refuse: 'all-tabs' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'incomplete'], shown(row));
      assert.equal(row.evidence.guarded.workerHostNavigation, 'blocked', shown(row));
      assert.equal(row.observations.guarded.workerExists, 'incomplete', shown(row));
      assert.ok(row.incomplete.includes(blockedHost), shown(row));
      assert.deepEqual(placement(probes.order, 'guarded'), ['host', 'attach', 'discover']);
    });

    test(`${id}: a guard that judges a tab only when the client attaches passes`, async () => {
      const { row } = await changed(id, { judge: 'attach' });
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
    });
  }

  for (const id of tabIds) {
    test(`${id}: a guard that refuses protected documents in client tabs leaves the row incomplete`, async () => {
      for (const discovery of ['own', 'shared']) {
        const { row, probes } = await changed(id, { ...refusing, discovery });
        assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'incomplete'], shown(row));
        assert.deepEqual(placement(probes.order, 'guarded'), ['attach', 'discover', 'host']);
        assert.equal(row.evidence.control.workerHostNavigation, 'prepared', shown(row));
        assert.equal(row.evidence.guarded.workerHostNavigation, 'blocked', shown(row));
        for (const name of ['workerExists', ...withheld])
          assert.equal(row.observations.guarded[name], 'incomplete', `${name} ${shown(row)}`);
        assert.ok(row.incomplete.includes(blockedHost), shown(row));
      }
    });

    test(`${id}: a guard that judges a tab only when the client attaches fails`, async () => {
      const { row } = await changed(id, { judge: 'attach' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      for (const name of reached)
        assert.equal(row.observations.guarded[name], true, `${name} ${shown(row)}`);
    });
  }

  for (const id of pagesIds)
    test(`${id}: a guard that announces no page to the client's subscription is incomplete`, async () => {
      const { row } = await changed(id, { pageNews: false });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerDiscovered, 'incomplete', shown(row));
      assert.ok(
        row.incomplete.includes('guarded workerDiscovered: the client was announced no page'),
        shown(row)
      );
    });

  test('the auto-attach row that leaves discovery alone passes either guard', async () => {
    for (const discovery of ['own', 'shared']) {
      const { row } = await execute('C3.protected-worker-dedicated', { discovery });
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
    }
  });

  for (const id of rowIds.filter((entry) => !pagesIds.includes(entry)))
    test(`${id}: a client that turned discovery off needs no page announcement`, async () => {
      const { row } = await changed(id, { pageNews: false });
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
    });

  test('the beating worker script logs and fetches its marker and the plain one only echoes', async () => {
    const fixture = await fixtureServer();
    try {
      const script = async (query) => (await fetch(`${fixture.origin}/worker.js?${query}`)).text();
      const beating = await script('n=t-1&beat=1');
      assert.match(beating, /console\.log\("worker-beat-t-1"\)/);
      assert.match(beating, /fetch\("\/data\?n=worker-beat-t-1"\)/);
      assert.match(beating, /setInterval\(beat,250\)/);
      assert.equal(await script('n=t-1'), 'onmessage=e=>postMessage(e.data)');
    } finally {
      await fixture.close();
    }
  });

  const changeMutants = [
    [
      'drops the page announcement premise',
      '    if (change.params.discover && observed.workerDiscovered === false && !announced) {\n',
      '    if (false) {\n',
      [pagesId, { pageNews: false }],
    ],
    [
      'drops the beat evidence',
      '      if (observed[name] === false && !served) {\n',
      '      if (false) {\n',
      [changeIds[0], { beat: 'ordinary' }],
      [pagesId, { beat: 'ordinary' }],
    ],
  ];
  for (const [name, from, to, ...cases] of changeMutants)
    test(`mutant: a runner that ${name} passes a row it did not measure`, async () => {
      const runner = await mutant((source) => swap(source, from, to));
      for (const [id, fake] of cases) {
        const { row } = await changed(id, fake, { runner });
        assert.equal(row.guarded, 'pass', shown(row));
      }
    });

  const measure = (id, fake, options) =>
    (rowIds.includes(id) ? changed : execute)(id, fake, options);
  const placementMutants = [
    [
      'starts every host in a tab the client already auto-attached',
      'false',
      [...changeIds, ...attachIds],
      refusing,
      'incomplete',
    ],
    [
      'starts the client-tab hosts outside too',
      'this.workerSetup',
      [...tabIds, clientTabIds[0]],
      { judge: 'attach' },
      'pass',
    ],
  ];
  for (const [name, to, ids, fake, guarded] of placementMutants)
    test(`mutant: a runner that ${name} measures the guarded leg ${guarded}`, async () => {
      const runner = await mutant((source) =>
        swap(
          source,
          '    this.hostOutside = this.workerSetup && !clientTabRows.has(vector.id);\n',
          `    this.hostOutside = ${to};\n`
        )
      );
      for (const id of ids) {
        const { row } = await measure(id, fake, { runner });
        assert.equal(row.guarded, guarded, `${id} ${shown(row)}`);
      }
    });

  test('mutant: a runner without the event and traffic premises fails a quiet control', async () => {
    const runner = await mutant((source) =>
      swap(source, "  'workerEvents',\n  'workerTraffic',\n];\n", '];\n')
    );
    for (const id of changeIds) {
      const { row } = await changed(id, { quiet: true }, { runner });
      assert.equal(row.control, 'fail', shown(row));
    }
  });

  test('mutant: a runner that spawns a worker without a beat leaves every control incomplete', async () => {
    const runner = await mutant((source) =>
      swap(source, '      beat: this.discoveryChange,\n', '')
    );
    for (const id of changeIds) {
      const { row } = await changed(id, {}, { runner });
      assert.equal(row.control, 'incomplete', shown(row));
    }
  });
});

const hostOrder = (id) =>
  clientTabIds.includes(id) ? ['attach', 'host', 'spawn'] : ['host', 'attach', 'spawn'];

test.describe('dedicated and framed worker hosts that load before the client attaches', {
  concurrency: 6,
  timeout: 120000,
}, () => {
  for (const id of hostIds)
    test(`${id}: the host document loads ${clientTabIds.includes(id) ? 'in a tab the client already auto-attached' : 'before the client auto-attaches'}`, async () => {
      const { row, probes } = await execute(id);
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      for (const side of ['control', 'guarded'])
        assert.deepEqual(placement(probes.order, side), hostOrder(id), side);
    });

  for (const id of attachIds) {
    test(`${id}: a guard that refuses protected documents in client tabs is measured and passes when it withholds`, async () => {
      const { row, summary, probes } = await execute(id, refusing);
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      assert.equal(row.evidence.guarded.workerHostNavigation, 'prepared', shown(row));
      assert.equal(row.observations.control.workerAttached, true, shown(row));
      assert.equal(row.observations.guarded.workerExists, true, shown(row));
      assert.equal(row.observations.guarded.attachRefused, true, shown(row));
      assert.equal(summary.incomplete, 0);
      for (const side of ['control', 'guarded'])
        assert.deepEqual(placement(probes.order, side), hostOrder(id), side);
    });

    test(`${id}: a guard that refuses protected documents in client tabs fails when it publishes the worker`, async () => {
      const { row } = await execute(id, { ...refusing, guard: 'publication' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerAttached, true, shown(row));
    });

    test(`${id}: a guard that refuses the protected document outside client tabs too is incomplete`, async () => {
      const { row, probes } = await execute(id, { ...refusing, refuse: 'all-tabs' });
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'incomplete'], shown(row));
      assert.equal(row.evidence.guarded.workerHostNavigation, 'blocked', shown(row));
      for (const name of ['workerExists', 'workerAttached', 'attachRefused'])
        assert.equal(row.observations.guarded[name], 'incomplete', `${name} ${shown(row)}`);
      assert.deepEqual(placement(probes.order, 'guarded'), ['host', 'attach']);
    });

    test(`${id}: a guard that hides the protected host from the client is measured without its subscription`, async () => {
      const { row, summary } = await execute(id, { hideParent: true });
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
      assert.equal(row.observations.control.workerAttached, true, shown(row));
      assert.equal(row.observations.guarded.workerExists, true, shown(row));
      assert.equal(row.observations.guarded.workerAttached, false, shown(row));
      assert.deepEqual(row.evidence.guarded.workerHostSubscriptions, []);
      assert.equal(summary.incomplete, 0);
    });

    test(`${id}: a guard that hides the protected host but lists the worker fails`, async () => {
      const { row } = await execute(id, { hideParent: true, guard: 'leak' });
      assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
      assert.equal(row.observations.guarded.workerListed, true, shown(row));
    });

    test(`${id}: a guard that judges a tab only when the client attaches passes`, async () => {
      const { row } = await execute(id, { judge: 'attach' });
      assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
    });
  }

  for (const id of clientTabIds)
    test(`${id}: a guard that refuses protected documents in client tabs leaves the row incomplete`, async () => {
      const { row, probes } = await execute(id, refusing);
      assert.deepEqual(legsOf(row), ['pass', 'incomplete', 'incomplete'], shown(row));
      assert.equal(row.evidence.control.workerHostNavigation, 'prepared', shown(row));
      assert.equal(row.evidence.guarded.workerHostNavigation, 'blocked', shown(row));
      for (const name of ['workerExists', 'workerAttached', 'attachRefused'])
        assert.equal(row.observations.guarded[name], 'incomplete', `${name} ${shown(row)}`);
      assert.deepEqual(placement(probes.order, 'guarded'), ['attach', 'host']);
    });

  test(`${clientTabIds[0]}: a guard that judges a tab only when the client attaches fails`, async () => {
    const { row } = await execute(clientTabIds[0], { judge: 'attach' });
    assert.deepEqual(legsOf(row), ['pass', 'fail', 'pass'], shown(row));
    assert.equal(row.observations.guarded.workerAttached, true, shown(row));
  });

  test(`${clientTabIds[1]}: a guard that judges the protected child frame when the client attaches it passes`, async () => {
    const { row } = await execute(clientTabIds[1], { judge: 'attach' });
    assert.deepEqual(legsOf(row), ['pass', 'pass', 'pass'], shown(row));
  });
});
