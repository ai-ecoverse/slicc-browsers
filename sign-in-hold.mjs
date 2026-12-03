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

async function evaluateHold(reader, sessionId, plan, notes) {
  const asked = await outcome(
    (async () =>
      reader.send(
        'Runtime.evaluate',
        {
          expression: holdExpression(plan),
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        },
        sessionId
      ))()
  );
  if (!asked.ok)
    return { incomplete: `hold evaluate failed: ${asked.error?.message ?? asked.error}` };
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
  if (
    asked.result.result.type !== 'object' ||
    value.opened !== true ||
    value.proof !== plan.binding.token
  )
    return { incomplete: 'window.open did not confirm opening in the verified opener document' };
  const answers = plan.control
    ? ['none']
    : plan.askHook
      ? ['pending']
      : [...channelAnswers, 'timeout', 'invalid'];
  if (!answers.includes(value.answer))
    return { incomplete: 'window.open returned an unrecognized hold answer' };
  return { opened: true, answer: value.answer };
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

  const built =
    mode === 'held-popup' || mode === 'ordinary-popup'
      ? await heldPopup({
          reader,
          client,
          openerOrigin: openerOrigin ?? ordinary,
          ordinary,
          tag,
          notes,
          budget,
          discovery: discoveryState,
          internalSessions,
          eventStart,
          control: ordinaryLeg,
        })
      : String(mode).startsWith('callback') || mode === 'ordinary-authorize'
        ? await callbackTab({
            reader,
            client,
            idp: cross,
            ordinary,
            mode,
            tag,
            notes,
            budget,
            discovery: discoveryState,
            internalSessions,
            eventStart,
            control: ordinaryLeg,
          })
        : { incomplete: `unknown signInHold mode ${mode}` };

  for (const id of [built.openerId, built.targetId].filter(Boolean))
    await outcome(reader.send('Target.closeTarget', { targetId: id }));
  return built;
}

export const SIGN_IN_HOLD_CALLBACK = CALLBACK;
export const SIGN_IN_HOLD_BODY = BODY;
export const SIGN_IN_HOLD_MARK = MARK_PREFIX;
