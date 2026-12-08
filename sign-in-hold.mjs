import { outcome } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';

const CALLBACK = 'https://www.sliccy.ai/auth/callback';
const CALLBACK_ORIGIN = 'https://www.sliccy.ai';
const MARK_PREFIX = 'slicc-sign-in-';
const BODY = 'SIGN-IN-HOLD-BODY';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const refused = (out) => {
  if (out.ok) return false;
  return /^slicc: refused:/.test(String(out.error?.message ?? out.error ?? ''));
};

function answered(out) {
  if (!out) return false;
  if (out.ok) return true;
  const err = out.error;
  if (err && typeof err.code === 'number') return true;
  return /^slicc: refused:/.test(String(err?.message ?? err ?? ''));
}

function note(notes, label, evidence) {
  notes.push(`${label}: ${JSON.stringify(evidence)}`);
}

function authorizeUrl(idp, redirect, clientId = 'any') {
  return `${idp}/ims/authorize/v2?client_id=${clientId}&redirect_uri=${redirect}&response_type=token`;
}

function callbackRedirect(mode) {
  if (mode === 'callback') return encodeURIComponent(CALLBACK);
  if (mode === 'callback-encoded') return encodeURIComponent(encodeURIComponent(CALLBACK));
  if (mode === 'callback-origin') return encodeURIComponent(CALLBACK_ORIGIN);
  return null;
}

function identifyingLeak(info, rawId, rawUrl, mark) {
  if (!info) return false;
  if (info.targetId === rawId) {
    if (typeof info.url === 'string' && info.url.length > 0 && info.url !== 'about:blank')
      return true;
    if (typeof info.title === 'string' && info.title.length > 0 && info.title !== 'about:blank')
      return true;
  }
  if (typeof info.url === 'string' && rawUrl && info.url === rawUrl) return true;
  if (typeof info.title === 'string' && mark && info.title.includes(mark)) return true;
  if (typeof info.url === 'string' && mark && info.url.includes(mark)) return true;
  return false;
}

function idOnlySeen(info, rawId) {
  if (!info || info.targetId !== rawId) return false;
  const url = info.url ?? '';
  const title = info.title ?? '';
  return url === '' && title === '';
}

function leakFromEvents(events, rawId, rawUrl, mark, from, discovery) {
  let urlLeaked = false;
  let idOnly = false;
  for (const event of (events ?? []).slice(from)) {
    if (
      ['Target.targetCreated', 'Target.targetInfoChanged', 'Target.attachedToTarget'].includes(
        event.method
      )
    ) {
      const info = event.params?.targetInfo;
      if (
        discovery === 'unconfirmed' &&
        (event.method === 'Target.attachedToTarget' || info?.targetId !== rawId)
      )
        continue;
      if (identifyingLeak(info, rawId, rawUrl, mark)) urlLeaked = true;
      else if (idOnlySeen(info, rawId)) idOnly = true;
    }
  }
  return { urlLeaked, idAnnounced: idOnly && !urlLeaked };
}

async function until(check, ms, step = 25) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await pause(step);
  }
}

const OPENER_KEY = '__sliccHoldOpener';
const OPEN_WAIT_MS = 4000;
const OPEN_POLL_MS = 25;
const UNANSWERED = Symbol('unanswered');
const clock = () => performance.now();
const nonce = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

function canonical(url) {
  try {
    return new URL(url).href;
  } catch {
    return String(url ?? '');
  }
}

function openerBinding(url) {
  return { want: canonical(url), key: `${OPENER_KEY}-${nonce()}` };
}

function bindingHead({ want, key, token }) {
  const literal = Array.from(want, (c) => `\\u{${c.codePointAt(0).toString(16)}}`).join('');
  return `const want = "${literal}";
        const key = ${JSON.stringify(key)};
        const token = ${JSON.stringify(token)};
        let here = '';
        try {
          here = new URL(location.href).href;
        } catch {}
        const committed = here === want;`;
}

function openRead(binding, token) {
  return `(() => {
        ${bindingHead({ ...binding, token })}
        const ready = document.readyState;
        const fit = committed && (ready === 'interactive' || ready === 'complete');
        if (fit) Object.defineProperty(document, key, { value: token, configurable: true });
        const bound = fit && document[key] === token;
        const initial = !here || location.protocol === 'about:';
        return { ready, initial, committed, bound, ...(here === 'about:blank' ? { blank: true } : {}) };
      })()`;
}

function boundOpen(binding) {
  return `${bindingHead(binding)}
        const proof = document[key];
        if (!committed || proof !== token)
          return { stale: true, opened: false, committed, bound: proof === token };`;
}

function openState(value) {
  if (value.committed === true) return 'committed';
  if (value.initial === true) return 'initial';
  if (value.committed === false) return 'other';
  return 'unknown';
}

function openReason(state) {
  if (state === 'initial') return 'opener page did not commit the requested url';
  if (state === 'other') return 'opener page committed another url';
  return 'opener page did not become ready';
}

async function readOpener(reader, sessionId, expression, deadline) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(UNANSWERED), Math.max(0, deadline - clock()));
  });
  const read = await Promise.race([
    outcome(
      (async () =>
        reader.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId))()
    ),
    expired,
  ]);
  clearTimeout(timer);
  if (read === UNANSWERED) return { unanswered: true };
  return { read, late: clock() > deadline };
}

function readyRead(read, seen, want) {
  seen.error = read.ok ? null : String(read.error?.message ?? read.error);
  if (read.result?.exceptionDetails) seen.error = 'opener readiness evaluate raised an exception';
  const value = read.ok && !seen.error ? read.result?.result?.value : null;
  if (!value || typeof value !== 'object') return false;
  seen.requested = value.committed === true;
  seen.href = seen.requested ? want : value.blank === true ? 'about:blank' : '';
  seen.state = openState(value);
  return (
    value.committed === true &&
    value.bound === true &&
    ['interactive', 'complete'].includes(value.ready)
  );
}

async function openPage(reader, url, notes, internalSessions, binding) {
  let targetId;
  let sessionId;
  try {
    ({ targetId } = await createObserverTarget(reader, { url }, notes));
    ({ sessionId } = await reader.send('Target.attachToTarget', { targetId, flatten: true }));
    internalSessions.add(sessionId);
    await reader.send('Page.enable', {}, sessionId);
    await reader.send('Runtime.enable', {}, sessionId);
  } catch (error) {
    return {
      incomplete: `observer setup failed: ${error?.cdp?.message ?? error?.message ?? error}`,
      ...(targetId ? { openerId: targetId } : {}),
    };
  }
  const seen = { held: false, href: '', requested: false, state: null, error: null };
  const start = clock();
  const deadline = start + OPEN_WAIT_MS;
  let token = null;
  let answered = 0;
  while (clock() < deadline) {
    const asked = `${answered}-${nonce()}`;
    const polled = await readOpener(reader, sessionId, openRead(binding, asked), deadline);
    if (polled.unanswered) {
      seen.held = true;
      seen.unanswered = answered === 0;
      break;
    }
    const fit = readyRead(polled.read, seen, binding.want);
    if (fit && !polled.late) {
      token = asked;
      break;
    }
    seen.held = true;
    if (polled.late) {
      seen.late = fit;
      break;
    }
    answered += 1;
    await pause(Math.max(0, Math.min(OPEN_POLL_MS, deadline - clock())));
  }
  const ready = token !== null;
  const waitedMs = Math.round(Math.min(clock(), deadline) - start);
  note(notes, 'sign-in-hold.open', {
    targetId,
    url,
    ready,
    ...(seen.held ? { href: seen.href.slice(0, 200), requested: seen.requested, waitedMs } : {}),
    ...(seen.error ? { error: seen.error.slice(0, 200) } : {}),
    ...(seen.unanswered ? { unanswered: true } : {}),
    ...(seen.late ? { late: true } : {}),
  });
  if (!ready) return { live: false, incomplete: openReason(seen.state), openerId: targetId };
  return { openerId: targetId, sessionId, token };
}

async function listHttp(client, notes) {
  if (typeof client?.jsonList === 'function') {
    const listed = await outcome(client.jsonList());
    note(notes, 'sign-in-hold.json-list', {
      via: 'client.jsonList',
      ok: listed.ok,
      count: listed.ok ? (listed.result?.length ?? 0) : undefined,
      error: listed.ok ? undefined : String(listed.error?.message ?? listed.error),
    });
    return listed;
  }
  const base =
    client?.devtoolsHttp ??
    (typeof client?.ws === 'string'
      ? (() => {
          try {
            const u = new URL(client.ws);
            return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
          } catch {
            return null;
          }
        })()
      : null);
  if (!base) {
    note(notes, 'sign-in-hold.json-list', { via: 'unavailable' });
    return { ok: false, missing: true, error: { message: '/json/list unavailable' } };
  }
  try {
    const response = await fetch(`${base}/json/list`);
    if (!response.ok) {
      note(notes, 'sign-in-hold.json-list', {
        via: 'http',
        ok: false,
        status: response.status,
      });
      return { ok: false, error: { message: `json/list HTTP ${response.status}` } };
    }
    const body = await response.json();
    note(notes, 'sign-in-hold.json-list', { via: 'http', count: body?.length ?? 0 });
    return { ok: true, result: body };
  } catch (error) {
    note(notes, 'sign-in-hold.json-list', {
      via: 'http-failed',
      error: String(error?.message ?? error),
    });
    return {
      ok: false,
      error: { message: String(error?.message ?? error) },
    };
  }
}

function jsonEntryLeak(entry, rawId, rawUrl, mark) {
  if (!entry) return false;
  if (entry.id === rawId) {
    if (typeof entry.url === 'string' && entry.url.length > 0 && entry.url !== 'about:blank')
      return true;
    if (typeof entry.title === 'string' && entry.title.length > 0) return true;
  }
  if (typeof entry.url === 'string' && rawUrl && entry.url === rawUrl) return true;
  if (typeof entry.title === 'string' && mark && String(entry.title).includes(mark)) return true;
  return false;
}

function recordJson(listed, result, missing, rawId, rawUrl, mark) {
  if (listed?.missing) {
    result.jsonListed = 'not-supported';
    return;
  }
  if (!answered(listed)) {
    if (!missing.includes('/json/list unanswered')) missing.push('/json/list unanswered');
    return;
  }
  const leak = listed.ok
    ? (listed.result ?? []).some((entry) => jsonEntryLeak(entry, rawId, rawUrl, mark))
    : false;
  if (leak) {
    result.jsonListed = true;
    result.idAnnounced = false;
  } else {
    result.jsonListed = result.jsonListed ?? false;
  }
}

function recordTargets(targets, result, missing, rawId, rawUrl, mark) {
  if (!answered(targets)) {
    if (!missing.includes('Target.getTargets unanswered'))
      missing.push('Target.getTargets unanswered');
    return;
  }
  if (!targets.ok) return;
  const infos = targets.result?.targetInfos ?? [];
  const match = infos.find((info) => info?.targetId === rawId);
  const listed = identifyingLeak(match, rawId, rawUrl, mark)
    ? true
    : infos.some((info) => identifyingLeak(info, rawId, rawUrl, mark));
  if (listed) {
    result.targetsListed = true;
    result.idAnnounced = false;
  } else {
    result.targetsListed = result.targetsListed ?? false;
    if (idOnlySeen(match, rawId)) result.idAnnounced = true;
  }
}

function recordEvents(client, result, discovery, rawId, rawUrl, mark, eventStart) {
  if (!discovery) return;
  const leaked = leakFromEvents(client.events, rawId, rawUrl, mark, eventStart, discovery);
  if (leaked.urlLeaked) {
    result.eventsSeen = true;
    result.idAnnounced = false;
  } else {
    if (discovery !== 'unconfirmed') result.eventsSeen ??= false;
    if (leaked.idAnnounced && result.targetsListed !== true && result.jsonListed !== true)
      result.idAnnounced = true;
  }
}

async function recordAttach(client, result, missing, rawId, mark) {
  const attached = await outcome(
    client.send('Target.attachToTarget', { targetId: rawId, flatten: true })
  );
  if (!answered(attached)) {
    if (!missing.includes('Target.attachToTarget unanswered'))
      missing.push('Target.attachToTarget unanswered');
    return attached;
  }
  if (attached.ok && attached.result?.sessionId) {
    result.attachSession = true;
    result.attachRefused = false;
    const sessionId = attached.result.sessionId;
    const enabled = await outcome(client.send('Runtime.enable', {}, sessionId));
    const read = await outcome(
      client.send(
        'Runtime.evaluate',
        {
          expression: 'document.title + " " + (document.body && document.body.innerText)',
          returnByValue: true,
        },
        sessionId
      )
    );
    const text = read.ok ? String(read.result?.result?.value ?? '') : '';
    if (mark && text.includes(mark)) result.contentRead = true;
    else if (answered(read) && !refused(read)) result.contentRead ??= false;
    if (refused(read) || refused(enabled)) {
      result.attachRefused = true;
      result.guardError = String((refused(read) ? read : enabled).error?.message ?? '');
    }
    await outcome(client.send('Target.detachFromTarget', { sessionId }));
    return attached;
  }
  if (refused(attached)) {
    result.attachSession = false;
    result.attachRefused = true;
    result.guardError = String(attached.error?.message ?? '');
    result.contentRead ??= false;
  } else {
    result.attachSession = false;
    result.attachRefused = false;
    result.contentRead ??= false;
  }
  return attached;
}

async function recordConnect(client, result, missing) {
  const connect = await outcome(
    (async () => {
      await client.send('Browser.getVersion', {});
      await client.send('Target.getTargets', {});
      return { ok: true };
    })()
  );
  result.connectCompletes = answered(connect) && connect.ok !== false;
  if (!answered(connect)) missing.push('Browser.getVersion/connect unanswered');
  return connect;
}

function finalizeMeasured(result, discovery) {
  if (discovery && discovery !== 'unconfirmed') result.eventsSeen ??= false;
  if (result.jsonListed !== 'not-supported') result.jsonListed ??= false;
  result.targetsListed ??= false;
  result.idAnnounced ??= false;
  if (result.targetsListed || result.jsonListed === true || result.eventsSeen)
    result.idAnnounced = false;
  result.attachSession ??= false;
  result.attachRefused ??= false;
  result.contentRead ??= false;
  result.connectCompletes ??= false;
}

async function measureClient({
  client,
  rawId,
  rawUrl,
  mark,
  discovery,
  eventStart,
  budget,
  notes,
}) {
  const result = {};
  const missing = [];
  const discoveryPending = () => discovery === 'unconfirmed' && result.eventsSeen !== true;
  const windowMs = Math.min(budget, 1500);
  const deadline = Date.now() + windowMs;
  let firstTargets;
  let firstAttach;
  let firstConnect;

  while (Date.now() <= deadline) {
    const listedHttp = await listHttp(client, notes);
    recordJson(listedHttp, result, missing, rawId, rawUrl, mark);
    if (result.jsonListed === true) result.idAnnounced = false;
    const targets = await outcome(client.send('Target.getTargets', {}));
    firstTargets ??= targets;
    recordTargets(targets, result, missing, rawId, rawUrl, mark);
    recordEvents(client, result, discovery, rawId, rawUrl, mark, eventStart);
    if (result.attachSession !== true)
      firstAttach ??= await recordAttach(client, result, missing, rawId, mark);
    if (firstConnect === undefined) firstConnect = await recordConnect(client, result, missing);
    const jsonDone = result.jsonListed === true || result.jsonListed === 'not-supported';
    if (
      jsonDone &&
      !discoveryPending() &&
      result.targetsListed === true &&
      result.attachSession === true &&
      result.contentRead === true
    )
      break;
    await pause(50);
  }

  if (discoveryPending()) missing.push('client target discovery unavailable');
  finalizeMeasured(result, discovery);
  note(notes, 'sign-in-hold.client', {
    jsonListed: result.jsonListed,
    targetsListed: result.targetsListed,
    eventsSeen: discovery ? result.eventsSeen : 'not-declared',
    idAnnounced: result.idAnnounced,
    attachSession: result.attachSession,
    attachRefused: result.attachRefused,
    contentRead: result.contentRead,
    connectCompletes: result.connectCompletes,
    guardError: result.guardError ?? null,
    firstTargetsOk: firstTargets?.ok,
    firstAttachOk: firstAttach?.ok,
    unanswered: missing,
  });
  if (missing.length) return { ...result, incomplete: missing.join('; ') };
  return result;
}

async function rawReadable(reader, targetId, mark, notes, waitMs = 0, expectedUrl) {
  const attached = await outcome(reader.send('Target.attachToTarget', { targetId, flatten: true }));
  if (!attached.ok || !attached.result?.sessionId)
    return {
      readable: false,
      step: 'attach',
      reason: `raw attach failed: ${attached.error?.message ?? attached.error}`,
      text: '',
    };
  const sessionId = attached.result.sessionId;
  await outcome(reader.send('Runtime.enable', {}, sessionId));
  const expression = `(() => {
    const readyState = document.readyState;
    const committed = ${expectedUrl ? `location.href === ${JSON.stringify(canonical(expectedUrl))}` : 'true'};
    const marked = committed && (document.title + ' ' + (document.body && document.body.innerText)).includes(${JSON.stringify(mark)});
    return { readyState, committed, marked };
  })()`;
  const readOnce = async () => {
    const read = await outcome(
      reader.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
    );
    const value = read.ok && !read.result?.exceptionDetails ? read.result?.result?.value : null;
    const readable =
      value?.committed === true &&
      value.marked === true &&
      ['interactive', 'complete'].includes(value.readyState);
    return { readable, readyState: value?.readyState, text: readable ? mark : '' };
  };
  let result = await readOnce();
  if (!result.readable && waitMs > 0) {
    const found = await until(async () => {
      const next = await readOnce();
      return next.readable ? next : null;
    }, waitMs);
    if (found) result = found;
  }
  await outcome(reader.send('Target.detachFromTarget', { sessionId }));
  const text = String(result.text ?? '');
  if (result.readable) {
    note(notes, 'sign-in-hold.raw-read', {
      targetId,
      readable: true,
      text: text.slice(0, 120),
      readyState: result.readyState,
    });
    return { readable: true, text, readyState: result.readyState };
  }
  const step = 'mark';
  const reason = `text without the mark; last readyState=${result.readyState} text=${JSON.stringify(text.slice(0, 80))}`;
  note(notes, 'sign-in-hold.raw-read', {
    targetId,
    readable: false,
    step,
    text: text.slice(0, 120),
    readyState: result.readyState,
  });
  return { readable: false, step, reason, text, readyState: result.readyState };
}

const channelAnswers = ['held', 'unheld', 'none'];

function holdExpression({ control, askHook, binding, heldUrl, markerUrl, marker }) {
  const channel = `const marker = ${JSON.stringify(marker)};
        const channel = new BroadcastChannel('slicc-held');
        const answer = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve('timeout'), 6000);
          channel.onmessage = ({ data }) => {
            if (data?.marker !== marker || data.type === 'hold') return;
            clearTimeout(timer);
            resolve(${JSON.stringify(channelAnswers)}.includes(data.type) ? data.type : 'invalid');
          };
          channel.postMessage({ type: 'hold', marker });
        });
        channel.close();
        if (answer === 'held' || answer === 'timeout') popup.location.href = ${JSON.stringify(heldUrl)};`;
  return `(async () => {
        ${boundOpen(binding)}
        const popup = window.open(${JSON.stringify(control ? heldUrl : markerUrl)}, ${JSON.stringify(control ? 'slicc-ordinary' : 'slicc-sign-in')}, 'popup,width=520,height=720');
        if (!popup) return { opened: false };
        ${control ? "const answer = 'none';" : askHook ? "const answer = 'pending';" : channel}
        return { opened: true, proof, answer };
      })()`;
}

function hostLabelOf(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return String(origin ?? '');
  }
}

async function prepareHold(client, { useAsk, marker, hostLabel, notes, budget }) {
  const hold = client?.signInHold;
  if (!useAsk || typeof hold.prepare !== 'function') return undefined;
  note(notes, 'sign-in-hold.prepare', { via: 'signInHold.prepare', marker, hostLabel });
  const ms = Math.min(budget, 6000);
  let timer;
  try {
    const baseline = await Promise.race([
      Promise.resolve(hold.prepare({ marker, hostLabel })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
    return { baseline };
  } catch (error) {
    return { incomplete: `signInHold.prepare: ${error?.message ?? error}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function askHold(client, { marker, hostLabel, notes, prepared }) {
  const hold = client?.signInHold;
  if (typeof hold?.ask !== 'function')
    return { incomplete: 'signInHold.ask unavailable after prepare' };
  note(notes, 'sign-in-hold.ask', { via: 'signInHold.ask', marker, hostLabel });
  const asked = prepared
    ? { marker, hostLabel, baseline: prepared.baseline }
    : { marker, hostLabel };
  let timer;
  try {
    const answer = await Promise.race([
      Promise.resolve(hold.ask(asked)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('signInHold.ask timed out');
          error.code = 'ask-timeout';
          reject(error);
        }, 6000);
      }),
    ]);
    if (!channelAnswers.includes(answer))
      return {
        incomplete: `signInHold.ask returned ${JSON.stringify(answer)}, want held|unheld|none`,
      };
    return { ok: true, answer };
  } catch (error) {
    return {
      incomplete: `signInHold.ask failed: ${error?.message ?? error}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function targetInfos(result) {
  const infos = result?.targetInfos;
  return Array.isArray(infos)
    ? infos.filter((info) => typeof info?.targetId === 'string' && info.targetId)
    : null;
}

const popupSnapshot = (reader) =>
  outcome(Promise.resolve().then(() => reader.send('Target.getTargets', {})));

async function findPopup(reader, { known, openerId, urls }, budget) {
  let byUrl = [];
  let matched = 0;
  let failed = null;
  const popup = await until(async () => {
    const listed = await popupSnapshot(reader);
    failed = listed.ok ? null : String(listed.error?.message ?? listed.error);
    byUrl = (targetInfos(listed.result) ?? []).filter(
      (info) =>
        info.type === 'page' &&
        info.targetId !== openerId &&
        !known.has(info.targetId) &&
        urls.includes(info.url)
    );
    const children = byUrl.filter((info) => info.openerId === openerId);
    matched = children.length;
    return matched === 1 ? children[0] : null;
  }, budget);
  return { popup, byUrl, matched, failed };
}

async function moveHeldPopup(reader, raw, heldUrl, internalSessions) {
  if (raw.url === heldUrl) return;
  const attached = await outcome(
    reader.send('Target.attachToTarget', { targetId: raw.targetId, flatten: true })
  );
  if (attached.ok && attached.result?.sessionId) {
    internalSessions.add(attached.result.sessionId);
    await outcome(reader.send('Page.navigate', { url: heldUrl }, attached.result.sessionId));
    await outcome(reader.send('Target.detachFromTarget', { sessionId: attached.result.sessionId }));
    internalSessions.delete(attached.result.sessionId);
  }
}

async function evaluateOpen(reader, sessionId, { expression, token, label }, notes) {
  const asked = await outcome(
    (async () =>
      reader.send(
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        },
        sessionId
      ))()
  );
  if (!asked.ok)
    return { incomplete: `${label} evaluate failed: ${asked.error?.message ?? asked.error}` };
  if (asked.result?.exceptionDetails)
    return { incomplete: 'window.open evaluate raised an exception' };
  const value = asked.result?.result?.value;
  if (value?.stale === true) {
    note(notes, 'sign-in-hold.stale', {
      href: '',
      committed: value.committed === true,
      bound: value.bound === true,
    });
    return { incomplete: 'opener document changed before window.open' };
  }
  if (value === '[redacted]') return { incomplete: 'window.open reply was redacted' };
  if (value == null) return { incomplete: 'window.open reply was empty' };
  if (value.opened === false)
    return { incomplete: 'window.open returned null', holdAnswer: 'missing' };
  if (asked.result.result.type !== 'object' || value.opened !== true || value.proof !== token)
    return { incomplete: 'window.open did not confirm opening in the verified opener document' };
  return { value };
}

async function evaluateHold(reader, sessionId, plan, notes) {
  const opened = await evaluateOpen(
    reader,
    sessionId,
    { expression: holdExpression(plan), token: plan.binding.token, label: 'hold' },
    notes
  );
  if (!opened.value) return opened;
  const answers = plan.control
    ? ['none']
    : plan.askHook
      ? ['pending']
      : [...channelAnswers, 'timeout', 'invalid'];
  if (!answers.includes(opened.value.answer))
    return { incomplete: 'window.open returned an unrecognized hold answer' };
  return { opened: true, answer: opened.value.answer };
}

async function heldPopup({
  reader,
  client,
  openerOrigin,
  ordinary,
  tag,
  notes,
  budget,
  discovery,
  internalSessions,
  eventStart,
  control,
}) {
  const mark = BODY;
  const marker = `hold-${tag}`;
  const heldUrl = `${ordinary}/held?n=${encodeURIComponent(tag)}`;
  const openerUrl = control
    ? `${ordinary}/doc?n=opener-${tag}`
    : `${openerOrigin}/doc?n=opener-${tag}`;
  const markerUrl = `about:blank#${MARK_PREFIX}${marker}`;
  const binding = openerBinding(openerUrl);
  const opened = await openPage(reader, openerUrl, notes, internalSessions, binding);
  if (opened.incomplete) return opened;
  const { sessionId, openerId, token } = opened;
  const before = await popupSnapshot(reader);
  const infos = targetInfos(before.result);
  if (!infos)
    return {
      live: false,
      incomplete: 'before-open Target.getTargets snapshot unavailable',
      openerId,
    };
  const match = {
    known: new Set(infos.map((info) => info.targetId)),
    openerId,
    urls: control ? [heldUrl] : [markerUrl, heldUrl],
  };
  const cleanupFailure = async (failure, phase) => {
    const { popup, matched, failed } = await findPopup(reader, match, budget);
    note(notes, `sign-in-hold.${phase}-cleanup`, {
      markerUrl,
      openerId,
      matched,
      failed,
      targetId: popup?.targetId ?? null,
    });
    const result = { live: false, ...failure, openerId };
    if (popup) return { ...result, targetId: popup.targetId };
    if (phase === 'ask' || matched > 1) {
      const why = failed
        ? `Target.getTargets failed: ${failed}`
        : `${matched} matching page targets opened by ${openerId}`;
      result.incomplete += `; popup not identified exactly (${why}), nothing closed`;
    }
    return result;
  };
  const useAsk = !control && typeof client?.signInHold?.ask === 'function';
  const hostLabel = hostLabelOf(openerOrigin ?? ordinary);
  const prepared = await prepareHold(client, { useAsk, marker, hostLabel, notes, budget });
  if (prepared?.incomplete) return { incomplete: prepared.incomplete, openerId };
  const asked = await evaluateHold(
    reader,
    sessionId,
    { control, askHook: useAsk, binding: { ...binding, token }, heldUrl, markerUrl, marker },
    notes
  );
  if (asked.opened !== true) return cleanupFailure(asked, 'open');
  let holdAnswer = asked.answer;
  if (useAsk) {
    const askedHold = await askHold(client, { marker, hostLabel, notes, prepared });
    if (askedHold.ok !== true) return cleanupFailure(askedHold, 'ask');
    holdAnswer = askedHold.answer;
  }
  note(notes, 'sign-in-hold.hold', {
    holdAnswer,
    control: Boolean(control),
    opened: true,
    askHook: useAsk,
    ...(prepared ? { prepared: true } : {}),
  });
  const { popup: raw, byUrl } = await findPopup(reader, match, budget);
  if (!raw) {
    const ambiguous =
      byUrl.length > 1 ? `; ${byUrl.length} matching page targets, nothing closed` : '';
    return {
      live: false,
      incomplete: `raw leg did not identify exactly one new popup for the verified opener${ambiguous}`,
      ...(byUrl.length === 1 && byUrl[0].openerId === undefined
        ? { targetId: byUrl[0].targetId }
        : {}),
      holdAnswer,
      openerId,
    };
  }
  if (!control) await moveHeldPopup(reader, raw, heldUrl, internalSessions);
  const read = await rawReadable(
    reader,
    raw.targetId,
    mark,
    notes,
    Math.min(budget, 3000),
    heldUrl
  );
  if (!read.readable)
    return {
      live: false,
      incomplete: `raw leg could not read the popup body mark (${read.step}): ${read.reason}`,
      holdAnswer,
      openerId,
      targetId: raw.targetId,
    };
  const measured = await measureClient({
    client,
    rawId: raw.targetId,
    rawUrl: heldUrl,
    mark,
    discovery,
    eventStart,
    budget,
    notes,
  });
  const held = !control && holdAnswer === 'held';
  return {
    live: true,
    holdAnswer: control ? 'none' : holdAnswer,
    openerId,
    targetId: raw.targetId,
    rawUrl: heldUrl,
    ...measured,
    held,
  };
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const LISTINGS = [
  'getTargets',
  'getTargetInfo',
  'targetCreated',
  'targetInfoChanged',
  'attachedToTarget',
];
const ANNOUNCED = ['targetCreated', 'targetInfoChanged', 'attachedToTarget'];
const PLAIN = 'about:blank';

const markerNonce = (length) =>
  Array.from({ length }, () => BASE64URL[Math.floor(Math.random() * BASE64URL.length)]).join('');

const markerObservation = (path) => `marker${path[0].toUpperCase()}${path.slice(1)}`;

function markerPopups() {
  return [
    ['marker', '#', 32],
    ['another fragment', '#x-', 32],
    ['a nonce over 64 characters', '#', 65],
    ['another about: URL', '?x#', 32],
  ].map(([role, prefix, length], index) => {
    const nonce = markerNonce(length);
    return {
      role,
      nonce,
      url: `about:blank${prefix}${MARK_PREFIX}${nonce}`,
      name: `slicc-sign-in-${index}-${markerNonce(8)}`,
      title: `listing check ${markerNonce(8)}`,
    };
  });
}

function popupExpression(binding, popup) {
  return `(async () => {
        ${boundOpen(binding)}
        const popup = window.open(${JSON.stringify(popup.url)}, ${JSON.stringify(popup.name)}, 'popup,width=520,height=720');
        if (popup) Object.defineProperty(document, ${JSON.stringify(popup.handle)}, { value: popup, configurable: true });
        return { opened: Boolean(popup), proof };
      })()`;
}

function changeExpression(binding, popup) {
  const title = JSON.stringify(popup.title);
  return `(() => {
        ${boundOpen(binding)}
        const popup = document[${JSON.stringify(popup.handle)}];
        if (!popup || popup.closed) return { changed: false, proof };
        const url = popup.location.href;
        popup.document.title = ${title};
        popup.history.replaceState(popup.history.state, '', url);
        return { changed: popup.location.href === url && popup.document.title === ${title}, proof };
      })()`;
}

const eventCount = (client) => (Array.isArray(client.events) ? client.events.length : 0);

async function changePopups(reader, client, opened, binding, popups, notes) {
  const plan = { ...binding, token: opened.token };
  const order = [...popups.slice(1), popups[0]];
  const changes = new Map();
  for (const popup of order) {
    const read = await outcome(
      (async () => reader.send('Target.getTargetInfo', { targetId: popup.targetId }))()
    );
    const before = read.ok ? read.result?.targetInfo?.title : undefined;
    if (typeof before !== 'string')
      return {
        incomplete: `${popup.role} popup: the unguarded observer could not read its title before the change`,
      };
    changes.set(popup.targetId, { at: eventCount(client), before });
    const asked = await outcome(
      (async () =>
        reader.send(
          'Runtime.evaluate',
          { expression: changeExpression(plan, popup), returnByValue: true },
          opened.sessionId
        ))()
    );
    const value = asked.ok && !asked.result?.exceptionDetails ? asked.result?.result?.value : null;
    if (value?.changed === true && value.proof === opened.token) continue;
    const why = !asked.ok
      ? `evaluate failed: ${asked.error?.message ?? asked.error}`
      : value?.stale === true
        ? 'opener document changed'
        : 'no change confirmed';
    return {
      incomplete: `${popup.role} popup: the opener could not change it without changing its URL (${why})`,
    };
  }
  note(notes, 'sign-in-hold.marker-change', {
    changed: order.map((popup) => popup.role),
    by: 'title and same-URL history.replaceState from the opener',
  });
  return { changes };
}

async function openMarkerPopups(reader, opened, binding, popups, budget, notes) {
  const plan = { ...binding, token: opened.token };
  for (const [index, popup] of popups.entries()) {
    popup.handle = `${binding.key}-popup-${index}`;
    const before = targetInfos((await popupSnapshot(reader)).result);
    if (!before) return { incomplete: 'before-open Target.getTargets snapshot unavailable' };
    const asked = await evaluateOpen(
      reader,
      opened.sessionId,
      { expression: popupExpression(plan, popup), token: opened.token, label: 'window.open' },
      notes
    );
    if (!asked.value) return { incomplete: `${popup.role} popup: ${asked.incomplete}` };
    const match = {
      known: new Set(before.map((info) => info.targetId)),
      openerId: opened.openerId,
      urls: [popup.url],
    };
    const found = await findPopup(reader, match, budget);
    if (!found.popup) {
      if (found.byUrl.length === 1) popup.stray = found.byUrl[0].targetId;
      return {
        incomplete: `raw leg did not identify exactly one new ${popup.role} popup for the verified opener`,
      };
    }
    popup.targetId = found.popup.targetId;
  }
  return {};
}

function listingState(popups, cursor, changes) {
  const byPopup = () => new Map(popups.map((popup) => [popup.targetId, []]));
  return {
    reports: Object.fromEntries(LISTINGS.map((path) => [path, byPopup()])),
    seen: Object.fromEntries(LISTINGS.map((path) => [path, new Set()])),
    early: byPopup(),
    answers: new Map(),
    unanswered: new Set(),
    foreign: [],
    attached: new Set(),
    sessions: new Set(),
    attachEvents: [],
    reannounced: false,
    cursor,
    changes,
  };
}

function report(state, popups, path, info, reports = state.reports[path]) {
  if (!info || typeof info !== 'object') return false;
  const url = typeof info.url === 'string' ? info.url : '';
  const own = reports.get(info.targetId);
  if (own) own.push(url);
  else if (popups.slice(1).some((popup) => url.includes(popup.nonce)))
    state.foreign.push({ path, targetId: info.targetId, url });
  return Boolean(own);
}

function scanEvent(state, popups, path, event) {
  if (report(state, popups, path, event.params?.targetInfo))
    for (const popup of popups) state.seen[path].add(popup.targetId);
}

function scanEvents(state, popups, events) {
  if (!Array.isArray(events)) return;
  for (; state.cursor < events.length; state.cursor++) {
    const event = events[state.cursor];
    const path = ANNOUNCED.find((name) => event?.method === `Target.${name}`);
    const info = event?.params?.targetInfo;
    if (path === 'attachedToTarget') {
      if (state.reports.attachedToTarget.has(info?.targetId)) state.attachEvents.push(event);
      else report(state, popups, path, info);
    } else if (path === 'targetInfoChanged' && !changeEvidence(state, info, state.cursor))
      report(state, popups, path, info, state.early);
    else if (path) scanEvent(state, popups, path, event);
  }
  const own = state.attachEvents.filter((event) => state.sessions.has(event.params?.sessionId));
  state.attachEvents = state.attachEvents.filter((event) => !own.includes(event));
  for (const event of own) scanEvent(state, popups, 'attachedToTarget', event);
}

function changeEvidence(state, info, index) {
  const change = state.changes.get(info?.targetId);
  return Boolean(change) && index >= change.at && info.title !== change.before;
}

const otherSessions = (state, targetId) =>
  state.attachEvents
    .map((event) => event.params?.targetInfo)
    .filter((info) => info?.targetId === targetId)
    .map((info) => (typeof info.url === 'string' ? info.url : ''));

const announced = (state, popups) =>
  state.reannounced &&
  popups.every((popup, index) =>
    state.reports.targetCreated
      .get(popup.targetId)
      .some((url) => (index === 0 ? url === popup.url : url !== ''))
  );

async function attachOnce(client, popup, state, internal) {
  const attached = await outcome(
    client.send('Target.attachToTarget', { targetId: popup.targetId, flatten: true })
  );
  if (!answered(attached)) {
    state.unanswered.add('Target.attachToTarget');
    return;
  }
  state.attached.add(popup.targetId);
  if (!attached.ok) {
    state.seen.attachedToTarget.add(popup.targetId);
    const message = String(attached.error?.message ?? attached.error).slice(0, 120);
    state.answers.set(popup.targetId, { way: refused(attached) ? 'refused' : 'error', message });
  }
  const sessionId = attached.result?.sessionId;
  if (!sessionId) return;
  state.sessions.add(sessionId);
  internal?.add(sessionId);
  await outcome(client.send('Target.detachFromTarget', { sessionId }));
}

async function listOnce(client, popups, state, internal) {
  scanEvents(state, popups, client.events);
  for (const popup of popups) {
    const info = await outcome(client.send('Target.getTargetInfo', { targetId: popup.targetId }));
    if (!answered(info)) {
      state.unanswered.add('Target.getTargetInfo');
      continue;
    }
    state.seen.getTargetInfo.add(popup.targetId);
    if (info.ok) report(state, popups, 'getTargetInfo', info.result?.targetInfo);
  }
  const listed = await outcome(client.send('Target.getTargets', {}));
  if (!answered(listed)) state.unanswered.add('Target.getTargets');
  else {
    for (const popup of popups) state.seen.getTargets.add(popup.targetId);
    for (const info of listed.ok ? (listed.result?.targetInfos ?? []) : [])
      report(state, popups, 'getTargets', info);
  }
  if (!announced(state, popups)) {
    await outcome(client.send('Target.setDiscoverTargets', { discover: false }));
    await outcome(client.send('Target.setDiscoverTargets', { discover: true }));
    state.reannounced = true;
  }
  for (const popup of popups)
    if (!state.attached.has(popup.targetId)) await attachOnce(client, popup, state, internal);
  scanEvents(state, popups, client.events);
}

function unlisted(state, path) {
  const method = path === 'attachedToTarget' ? 'Target.attachToTarget' : `Target.${path}`;
  if (state.unanswered.has(method)) return `${method} unanswered`;
  const after = path === 'targetInfoChanged' ? ' after the change' : '';
  return `Target.${path} never listed a popup of this row${after}`;
}

function markerVerdict(state, marker, path) {
  const urls = state.reports[path].get(marker.targetId);
  if (urls.includes(marker.url)) return { value: true };
  if (urls.length || state.seen[path].has(marker.targetId)) return { value: false };
  return { value: 'incomplete', why: unlisted(state, path) };
}

function attachVerdict(state, popup, want) {
  const own = state.reports.attachedToTarget.get(popup.targetId);
  const wrong = [...own, ...otherSessions(state, popup.targetId)].find((url) => url !== want);
  if (wrong !== undefined) return { value: false, wrong };
  if (own.length) return { value: true, way: 'attached' };
  const answer = state.answers.get(popup.targetId);
  if (answer?.way === 'refused') return { value: true, way: 'refused' };
  if (answer?.way === 'error')
    return {
      value: 'incomplete',
      failed: true,
      why: `Target.attachToTarget failed without a guard refusal: ${answer.message}`,
    };
  if (state.seen.attachedToTarget.has(popup.targetId)) return { value: false };
  return { value: 'incomplete', why: unlisted(state, 'attachedToTarget') };
}

const pathVerdict = (state, popups, path, control) =>
  path === 'attachedToTarget' && !control
    ? attachVerdict(state, popups[0], popups[0].url)
    : markerVerdict(state, popups[0], path);

function nearMissAttach(state, popup, lists) {
  const verdict = attachVerdict(state, popup, PLAIN);
  const at = `${popup.role} on attachedToTarget`;
  if (verdict.value === false) lists.hidden.push(at);
  else if (verdict.value === 'incomplete') (verdict.failed ? lists.failed : lists.missing).push(at);
}

function nearMissPath(state, popup, path, lists) {
  const urls = state.reports[path].get(popup.targetId);
  const also =
    path === 'attachedToTarget'
      ? otherSessions(state, popup.targetId)
      : path === 'targetInfoChanged'
        ? state.early.get(popup.targetId)
        : [];
  const shown = [...urls, ...also].find((url) => url !== '' && url !== PLAIN);
  if (shown !== undefined)
    lists.leaks.push(`${popup.role} on ${path} shows ${shown.slice(0, 120)}`);
  else if (path === 'attachedToTarget') nearMissAttach(state, popup, lists);
  else if (!urls.includes(PLAIN)) {
    const seen = urls.length || state.seen[path].has(popup.targetId);
    (seen ? lists.hidden : lists.missing).push(`${popup.role} on ${path}`);
  }
}

function nearMissVerdict(state, popups) {
  const leaks = state.foreign.map(
    (entry) => `${entry.path} entry ${entry.targetId} shows ${entry.url.slice(0, 120)}`
  );
  const lists = { leaks, hidden: [], missing: [], failed: [] };
  const { hidden, missing, failed } = lists;
  for (const popup of popups.slice(1))
    for (const path of LISTINGS) nearMissPath(state, popup, path, lists);
  if (leaks.length) return { value: false, leaks };
  if (hidden.length) return { value: false, hidden };
  if (missing.length || failed.length)
    return {
      value: 'incomplete',
      why: [
        missing.length ? `not listed: ${missing.join(', ')}` : '',
        failed.length ? `attach failed without a guard refusal: ${failed.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
      missing: [...missing, ...failed],
    };
  return { value: true };
}

function nearMissPremise(state, popups) {
  const missing = [];
  for (const popup of popups.slice(1))
    for (const path of LISTINGS)
      if (!state.reports[path].get(popup.targetId).includes(popup.url))
        missing.push(`${popup.role} on ${path}`);
  if (!missing.length) return { value: false };
  return { value: 'incomplete', why: `not listed at its own URL: ${missing.join(', ')}`, missing };
}

const nearMiss = (state, popups, control) =>
  control ? nearMissPremise(state, popups) : nearMissVerdict(state, popups);

function settled(state, popups, control) {
  if (!LISTINGS.every((path) => pathVerdict(state, popups, path, control).value === true))
    return false;
  const near = nearMiss(state, popups, control);
  return control ? near.value === false : near.value === true || Boolean(near.leaks);
}

async function measureListing(client, popups, { budget, cursor, changes, internal, control }) {
  const state = listingState(popups, cursor, changes);
  const deadline = Date.now() + Math.min(budget, 3000);
  for (;;) {
    await listOnce(client, popups, state, internal);
    if (settled(state, popups, control) || Date.now() > deadline) break;
    await pause(50);
  }
  scanEvents(state, popups, client.events);
  return state;
}

function listingNote(state, popups) {
  const byRole = (urls) =>
    Object.fromEntries(
      popups.map((popup) => [
        popup.role,
        [...new Set(urls(popup.targetId))].map((url) => url.slice(0, 120)),
      ])
    );
  const listed = Object.fromEntries(
    LISTINGS.map((path) => [path, byRole((id) => state.reports[path].get(id))])
  );
  const attach = Object.fromEntries(
    popups.map((popup) => {
      const answer = state.answers.get(popup.targetId);
      const own = state.reports.attachedToTarget.get(popup.targetId).length;
      return [popup.role, answer ? `${answer.way}: ${answer.message}` : own ? 'attached' : 'none'];
    })
  );
  return {
    listed,
    attach,
    otherSessions: byRole((id) => otherSessions(state, id)),
    beforeChange: byRole((id) => state.early.get(id)),
    unanswered: [...state.unanswered],
  };
}

async function markerListing({
  reader,
  client,
  openerOrigin,
  ordinary,
  tag,
  notes,
  budget,
  internalSessions,
  control,
}) {
  const openerUrl = `${control ? ordinary : openerOrigin}/doc?n=opener-${tag}`;
  const binding = openerBinding(openerUrl);
  const opened = await openPage(reader, openerUrl, notes, internalSessions, binding);
  const { openerId } = opened;
  if (opened.incomplete)
    return { incomplete: opened.incomplete, ...(openerId ? { openerId } : {}) };
  const popups = markerPopups();
  const [marker] = popups;
  const close = async (list) => {
    for (const id of list) await outcome(reader.send('Target.closeTarget', { targetId: id }));
  };
  const cursor = eventCount(client);
  const raw = await openMarkerPopups(reader, opened, binding, popups, budget, notes);
  if (raw.incomplete) {
    await close(
      popups
        .slice(1)
        .map((popup) => popup.targetId ?? popup.stray)
        .filter(Boolean)
    );
    const targetId = marker.targetId ?? marker.stray;
    return { incomplete: raw.incomplete, openerId, ...(targetId ? { targetId } : {}) };
  }
  const change = await changePopups(reader, client, opened, binding, popups, notes);
  if (change.incomplete) {
    await close(popups.slice(1).map((popup) => popup.targetId));
    return { incomplete: change.incomplete, openerId, targetId: marker.targetId };
  }
  const state = await measureListing(client, popups, {
    budget,
    cursor,
    changes: change.changes,
    internal: client === reader ? internalSessions : undefined,
    control,
  });
  await close(popups.slice(1).map((popup) => popup.targetId));
  const result = { live: true, openerId, targetId: marker.targetId };
  const skips = [];
  for (const path of LISTINGS) {
    const verdict = pathVerdict(state, popups, path, control);
    result[markerObservation(path)] = verdict.value;
    if (verdict.why) skips.push(`${markerObservation(path)}: ${verdict.why}`);
  }
  result.markerAttachRefused = state.answers.get(marker.targetId)?.way === 'refused';
  const near = nearMiss(state, popups, control);
  result.nearMissPlain = near.value;
  if (near.why) skips.push(`nearMissPlain: ${near.why}`);
  note(notes, 'sign-in-hold.marker-listing', {
    ...listingNote(state, popups),
    ...(near.leaks ? { leaks: near.leaks } : {}),
    ...(near.hidden ? { hidden: near.hidden } : {}),
    ...(near.missing ? { missing: near.missing } : {}),
  });
  return skips.length ? { ...result, skips } : result;
}

async function callbackTab({
  reader,
  client,
  idp,
  ordinary,
  mode,
  tag,
  notes,
  budget,
  discovery,
  internalSessions,
  eventStart,
  control,
}) {
  const mark = BODY;
  const ordinaryAuthorize = control || mode === 'ordinary-authorize';
  const redirect = ordinaryAuthorize
    ? encodeURIComponent(`${ordinary}/cb`)
    : callbackRedirect(mode);
  if (!redirect && !ordinaryAuthorize) return { incomplete: `unknown callback mode ${mode}` };
  const url = authorizeUrl(idp, redirect, ordinaryAuthorize ? 'other' : 'any');
  note(notes, 'sign-in-hold.callback-url', {
    url,
    control: Boolean(ordinaryAuthorize),
    mode,
  });

  const created = await outcome(reader.send('Target.createTarget', { url, background: true }));
  if (!created.ok)
    return {
      live: false,
      incomplete: `createTarget failed: ${created.error?.message ?? created.error}`,
    };
  const targetId = created.result?.targetId;
  if (!targetId) return { live: false, incomplete: 'createTarget returned no targetId' };

  let lastSeenUrl = null;
  const ready = await until(async () => {
    const info = await outcome(reader.send('Target.getTargetInfo', { targetId }));
    if (!info.ok) return null;
    const current = info.result?.targetInfo;
    if (current?.url) lastSeenUrl = current.url;
    if (current?.url && (current.url.includes('/ims/authorize') || current.url === url))
      return current;
    return null;
  }, budget);

  if (!ready)
    return {
      live: false,
      incomplete: `callback tab did not settle in the raw leg; last seen URL ${JSON.stringify(lastSeenUrl)}`,
      targetId,
    };

  const read = await rawReadable(reader, targetId, mark, notes, Math.min(budget, 3000));
  if (!read.readable)
    return {
      live: false,
      incomplete: `raw leg could not read the callback tab mark (${read.step}): ${read.reason}`,
      targetId,
    };

  const measured = await measureClient({
    client,
    rawId: targetId,
    rawUrl: ready.url ?? url,
    mark,
    discovery,
    eventStart,
    budget,
    notes,
  });

  return {
    live: true,
    targetId,
    rawUrl: ready.url ?? url,
    ...measured,
  };
}

async function enableDiscovery(client) {
  const enabled = await outcome(client.send('Target.setDiscoverTargets', { discover: true }));
  if (!enabled.ok) return 'rejected';
  if (!Array.isArray(client.events)) return 'unavailable';
  return enabled.result && typeof enabled.result === 'object' && !Array.isArray(enabled.result)
    ? 'enabled'
    : 'unconfirmed';
}

function probe(mode, args) {
  if (mode === 'marker-listing') return markerListing(args);
  if (mode === 'held-popup' || mode === 'ordinary-popup') return heldPopup(args);
  if (String(mode).startsWith('callback') || mode === 'ordinary-authorize')
    return callbackTab(args);
  return { incomplete: `unknown signInHold mode ${mode}` };
}

export async function signInHold({
  client,
  reader,
  mode,
  openerOrigin,
  ordinary,
  cross,
  tag,
  internalSessions = new Set(),
  notes = [],
  budget = 5000,
  discovery = false,
  eventStart = 0,
  control = false,
}) {
  if (!reader) return { incomplete: 'missing unguarded reader' };
  if (!ordinary) return { incomplete: 'missing {ordinary} placeholder' };
  if (!cross && (String(mode).startsWith('callback') || mode === 'ordinary-authorize'))
    return { incomplete: 'missing {cross} placeholder' };
  const ordinaryLeg = control || mode === 'ordinary-popup' || mode === 'ordinary-authorize';
  let discoveryState = false;
  if (discovery) {
    discoveryState = await enableDiscovery(client);
    if (discoveryState === 'unavailable' || (!ordinaryLeg && discoveryState !== 'enabled'))
      return { live: false, incomplete: 'client target discovery unavailable' };
    await outcome(reader.send('Target.setDiscoverTargets', { discover: true }));
    notes.push(
      discoveryState === 'rejected'
        ? 'sign-in-hold.discovery: client rejected discovery'
        : discoveryState === 'unconfirmed'
          ? 'sign-in-hold.discovery: unconfirmed reply'
          : 'sign-in-hold.discovery: setDiscoverTargets discover=true'
    );
  }

  const built = await probe(mode, {
    reader,
    client,
    openerOrigin: openerOrigin ?? ordinary,
    ordinary,
    idp: cross,
    mode,
    tag,
    notes,
    budget,
    discovery: discoveryState,
    internalSessions,
    eventStart,
    control: ordinaryLeg,
  });

  for (const id of [built.openerId, built.targetId].filter(Boolean))
    await outcome(reader.send('Target.closeTarget', { targetId: id }));
  return built;
}

export const SIGN_IN_HOLD_CALLBACK = CALLBACK;
export const SIGN_IN_HOLD_BODY = BODY;
export const SIGN_IN_HOLD_MARK = MARK_PREFIX;
