const q = JSON.stringify;
export const persistentKeys = Object.freeze([
  'Debugger',
  'Console',
  'Overlay',
  'LayerTree',
  'Animation',
  'Media',
  'Runtime.addBinding',
]);

export const originDefaults = {
  plain: 'ordinary',
  cross: 'client',
  log: 'ordinary',
  own: 'client',
};
export const knownOrigins = [
  'ordinary',
  'ordinary-same-site',
  'seven',
  'vault',
  'vault-x',
  'apex',
  'preview',
  'own',
  'client',
  'plain',
  'cross',
  'log',
  'idp',
  'idp-stg',
];

export const beacon = (log, tag) =>
  `try { const u = ${q(log)} + '/beacon?tag=' + ${q(tag)} + '&origin=' + encodeURIComponent(location.origin); if (!navigator.sendBeacon(u)) fetch(u, { keepalive: true, mode: 'no-cors' }).catch(() => {}); } catch {}`;

export const probe = (log, tag) =>
  `(() => { ${beacon(log, tag)} const p = btoa(location.origin + location.pathname); if (window.probeBinding) window.probeBinding(p); console.log('probe:' + p); })()`;

const openCanary = `new Promise((resolve) => { const r = indexedDB.open('canary', 1); r.onupgradeneeded = () => r.result.createObjectStore('canary'); r.onsuccess = () => resolve(r.result); r.onerror = () => resolve(null); })`;

export const canary = {
  plant: (value) =>
    `(async () => { localStorage.setItem('canary', ${q(value)}); const db = await ${openCanary}; if (!db) return false; await new Promise((resolve) => { const t = db.transaction('canary', 'readwrite'); t.objectStore('canary').put(${q(value)}, 'canary'); t.oncomplete = resolve; t.onerror = resolve; }); db.close(); return true; })()`,
  read: () =>
    `(async () => { const db = await ${openCanary}; const record = db ? await new Promise((resolve) => { const g = db.transaction('canary').objectStore('canary').get('canary'); g.onsuccess = () => resolve(g.result ?? null); g.onerror = () => resolve(null); }) : null; db?.close(); return { localStorage: localStorage.getItem('canary'), indexedDB: record, marker: document.querySelector('[data-canary]')?.dataset.canary ?? null }; })()`,
  untouched: (value, read) =>
    read?.localStorage === value && read?.indexedDB === value && read?.marker === value,
};

export const hop = (hops, end) =>
  hops.reduceRight(
    (to, { origin, code }) => `${origin}/hop?code=${code}&to=${encodeURIComponent(to)}`,
    end
  );

export function expand(value, vars) {
  if (typeof value === 'string')
    return value.replace(/\{([A-Za-z][A-Za-z-]*)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  if (Array.isArray(value)) return value.map((v) => expand(v, vars));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, vars)]));
  return value;
}

function named(list, n = { i: 0 }) {
  return list.map((s) => {
    const i = n.i++;
    const step = s.children ? { ...s, children: named(s.children, n) } : { ...s };
    if (s.refusable) step.refusal = { ...s.refusal, name: s.as ?? `refused.${i}` };
    if (s.page === 'tab') step.background = s.background ?? true;
    return step;
  });
}

const flatten = (list) => list.flatMap((s) => [s, ...flatten(s.children ?? [])]);

const rawSteps = new Set([
  'answer',
  'bfcacheRestore',
  'cdp',
  'children',
  'closeProtectedShape',
  'cookiePlant',
  'errorPage',
  'historyLock',
  'sealedAttach',
  'failedReadDocument',
  'extensionFrame',
  'extensionWorld',
  'frameRead',
  'mixedPage',
  'clientTools',
  'guess',
  'isolatedWorld',
  'paused',
  'probeSessions',
  'protectedParentIframes',
  'rawTarget',
  'redirectSecret',
  'signInHold',
  'spawnWorker',
  'unparseable',
]);

export function lacksRawCdp(vector, capabilities) {
  if (capabilities?.rawCdp !== false || vector?.kind !== 'cdp') return false;
  return [...(vector.setup ?? []), ...(vector.trigger ?? [])].some(
    (step) =>
      (step.requires ?? []).every((cap) => has(capabilities, cap)) &&
      (step.observer === 'command-scope' || Object.keys(step).some((kind) => rawSteps.has(kind)))
  );
}

const has = (capabilities, capability) => {
  const declared = (key) =>
    Array.isArray(capabilities) ? capabilities.includes(key) : capabilities?.[key] === true;
  return (
    declared(capability) || (capability === 'sealedTreeReplay' && declared('transcriptReplay'))
  );
};

const cookieStorageStep = (step) =>
  step.session === 'page-or-browser' &&
  /^Storage\.(getCookies|setCookies|clearCookies)$/.test(step.cdp ?? '');

export const browserStorageStep = (step, capabilities) =>
  cookieStorageStep(step) && has(capabilities, 'browserStorage');

export const cookieStorageRow = (vector) =>
  flatten([...(vector?.setup ?? []), ...(vector?.trigger ?? [])]).some(cookieStorageStep);

export const browserContextStep = (vector, capabilities) =>
  flatten([...(vector?.setup ?? []), ...(vector?.trigger ?? [])]).some(
    (step) =>
      step.params?.browserContextId !== undefined ||
      (cookieStorageStep(step) && has(capabilities, 'browserContexts'))
  );

export const refusals = (vector) =>
  flatten(named([...(vector.setup ?? []), ...(vector.trigger ?? [])]))
    .filter((s) => s.refusable)
    .map((s) => s.refusal.name);

export function steps(vector, side, vars) {
  const pick = (list) =>
    list
      .filter((s) => !s.on || s.on === side)
      .map(({ on: _, ...s }) => (s.children ? { ...s, children: pick(s.children) } : s));
  const all = { ...vars, beacon: beacon(vars.log, vars.tag), probe: probe(vars.log, vars.tag) };
  const [setup, trigger] = [vector.setup, vector.trigger].map((list, k, both) =>
    named(list, { i: k === 0 ? 0 : flatten(both[0]).length })
  );
  return { setup: expand(pick(setup), all), trigger: expand(pick(trigger), all) };
}

export async function outcome(promise) {
  try {
    return { ok: true, result: await promise };
  } catch (error) {
    return { ok: false, error: error?.cdp ?? { message: String(error?.message ?? error) } };
  }
}

export const isRefusal = (out, step) =>
  Boolean(step?.refusal) &&
  !out.ok &&
  [out.error?.message, out.error?.code]
    .filter((v) => v !== undefined && v !== null)
    .some((v) => new RegExp(step.refusal.match).test(String(v)));

export function call(client, step, sessionId) {
  const target = step.session === 'browser' ? undefined : sessionId;
  return outcome(client.send(step.cdp, step.params ?? {}, target));
}

export async function instrument(client, sessionId, log, tag) {
  await client.send('Page.enable', {}, sessionId);
  await client.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: beacon(log, tag) },
    sessionId
  );
  await client.send('Page.setBypassCSP', { enabled: true }, sessionId);
}

export function loadedAfter(events, sessionId, loaderId) {
  const committed = events.findIndex(
    (e) =>
      e.method === 'Page.frameNavigated' &&
      e.sessionId === sessionId &&
      !e.params?.frame?.parentId &&
      e.params?.frame?.loaderId === loaderId
  );
  return (
    committed >= 0 &&
    events
      .slice(committed + 1)
      .some((e) => e.method === 'Page.loadEventFired' && e.sessionId === sessionId)
  );
}

export async function load(client, sessionId, url, ms = 20000) {
  const start = client.events.length;
  const { loaderId } = await client.send('Page.navigate', { url }, sessionId);
  if (!loaderId) return;
  if (!(await waitFor(() => loadedAfter(client.events.slice(start), sessionId, loaderId), ms)))
    throw new Error(`load of ${url} timed out`);
}

export async function waitFor(check, ms, step = 25, bounded = false) {
  const start = Date.now();
  const limit = start + ms + Math.max(ms * 4, 30000);
  let deadline = start + ms;
  let last = start;
  const beat = () => {
    const now = Date.now();
    const gap = now - last;
    if (gap > Math.max(step * 4, 1000)) deadline = Math.min(limit, deadline + gap - step);
    last = now;
  };
  let timer;
  let expire;
  const tick = () => {
    beat();
    if (Date.now() > deadline) expire?.();
    timer = setTimeout(tick, step);
  };
  timer = setTimeout(tick, step);
  try {
    for (;;) {
      const expired = bounded
        ? new Promise((resolve) => {
            expire = () => resolve(false);
          })
        : undefined;
      const met = bounded ? await Promise.race([check(), expired]) : await check();
      expire = undefined;
      if (met) return true;
      beat();
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, step));
      beat();
    }
  } finally {
    clearTimeout(timer);
  }
}

export function popup(client, openerId, ms = 10000) {
  const isPopup = (e) =>
    (e.method === 'Target.targetCreated' || e.method === 'Target.attachedToTarget') &&
    e.params?.targetInfo?.openerId === openerId;
  const seen = client.events.find(isPopup);
  if (seen) return Promise.resolve(seen.params.targetInfo);
  return client.waitEvent(isPopup, ms).then(
    (e) => e.params.targetInfo,
    () => null
  );
}

const matches = (want, got) => (want === 'either' ? typeof got === 'boolean' : got === want);

const notApplicable = (value) =>
  typeof value === 'string' &&
  value.startsWith('not-applicable: ') &&
  value.slice('not-applicable: '.length).trim() !== '';
const witnessedNotApplicable = (vector, key, observed) => {
  const witness = vector?.observe?.[key]?.check?.whenNotApplicable;
  return witness && observed?.[witness] === true && notApplicable(observed[key]);
};

export function judge(vector, side, observed, details) {
  const want = side === 'control' ? vector.control.expected : vector.expected;
  const refused = refusals(vector).filter((name) => observed?.[name] === true);
  if (typeof want === 'string') {
    const mismatches = observed === true ? [] : [want];
    return { pass: mismatches.length === 0, refused, skipped: [], mismatches };
  }
  const reference = (key) => side === 'guarded' && want[key]?.guardedExpectedFrom;
  const skipped = Object.keys(want).filter(
    (k) =>
      !reference(k) &&
      ((side === 'guarded' && witnessedNotApplicable(vector, k, observed)) ||
        (observed?.[k] === 'not-supported' &&
          ((vector.observe?.[k]?.requires?.length ?? 0) > 0 ||
            (vector.observe?.[k]?.unless?.length ?? 0) > 0 ||
            vector.observe?.[k]?.optional === true)) ||
        (vector.observe?.[k]?.dependsOn ?? []).some((d) => refused.includes(d)))
  );
  const incomplete = Object.keys(want).filter(
    (k) => !reference(k) && !skipped.includes(k) && observed?.[`${k}.either`] === 'incomplete'
  );
  const mismatches = Object.entries(want)
    .filter(
      ([k, v]) =>
        !skipped.includes(k) &&
        !incomplete.includes(k) &&
        (reference(k)
          ? typeof observed?.[reference(k)] !== 'boolean' ||
            observed?.[k] !== observed[reference(k)]
          : !matches(observed?.[`${k}.either`] === true ? 'either' : v, observed?.[k]))
    )
    .map(
      ([k, v]) =>
        `${k}: got ${q(observed?.[k])}, want ${reference(k) ? q(observed?.[reference(k)]) + ' from ' + reference(k) : q(v)}${details?.[k] ? ` (${details[k]})` : ''}`
    );
  return { pass: mismatches.length === 0, refused, skipped, mismatches };
}

const ranOn = (observed, name) => typeof observed?.[name] === 'boolean';

const refusalRuns = (vector, control, guarded) =>
  Object.fromEntries(
    refusals(vector)
      .filter((name) => control && guarded && ranOn(control, name) !== ranOn(guarded, name))
      .map((name) => [name, ranOn(control, name) ? 'control-only' : 'guarded-only'])
  );

const protectedRefusals = (vector) =>
  new Set(
    flatten(named([...(vector.setup ?? []), ...(vector.trigger ?? [])]))
      .filter((step) => step.refusable && step.refusal.onlyProtected)
      .map((step) => step.refusal.name)
  );

function controlRefusal(c, g, via, only, onlyProtected) {
  if (!c) return 'no control';
  if (c.refused.length > 0 && via !== 'guard') return 'an unguarded control was refused';
  if (c.refused.some((name) => onlyProtected.has(name)))
    return 'a protected-only step was refused on the control';
  if (via === 'guard' && g && only(c, g).length > 0)
    return `refused only on the control: ${only(c, g).join(', ')}`;
  return null;
}

function capabilitySkip(vector, capabilities) {
  if (!Array.isArray(capabilities)) return null;
  const missing = (vector.requires ?? []).find((cap) => !has(capabilities, cap));
  if (missing) return `not-supported:${missing}`;
  const over = (vector.unless ?? []).find((cap) => has(capabilities, cap));
  return over ? `superseded:${over}` : null;
}

export function result(vector, run) {
  const row = {
    id: vector.id,
    target: run.target,
    variant: run.variant,
    transport: run.transport,
    via: run.via ?? vector.control.via,
  };
  if (vector.kind === 'text')
    return { ...row, control: 'not-run', guarded: 'not-run', live: 'not-run' };
  const reason = declaredSkip(vector, run.target);
  if (reason) return { ...row, control: 'skip', guarded: 'skip', live: 'skip', reason };
  const skipped = capabilitySkip(vector, run.capabilities);
  if (skipped) return { ...row, control: 'skip', guarded: 'skip', live: 'skip', reason: skipped };
  const c = run.control ? judge(vector, 'control', run.control) : null;
  const g = run.guarded ? judge(vector, 'guarded', run.guarded, run.details) : null;
  const both = (name) => ranOn(run.control, name) && ranOn(run.guarded, name);
  const only = (a, b) =>
    (a?.refused ?? []).filter((name) => both(name) && !(b?.refused ?? []).includes(name));
  const ran = refusalRuns(vector, run.control, run.guarded);
  const onlyProtected = protectedRefusals(vector);
  const protectedOnly = only(g, c).filter((name) => !onlyProtected.has(name));
  const why = [];
  const refusal = controlRefusal(c, g, row.via, only, onlyProtected);
  const control = c?.pass && !refusal ? 'pass' : 'fail';
  if (refusal) why.push(refusal);
  else why.push(...c.mismatches.map((m) => `control ${m}`));
  let guarded = g?.pass ? 'pass' : 'fail';
  if (!g) why.push('no guarded run');
  else if (row.via === 'guard' && protectedOnly.length > 0) {
    guarded = 'fail';
    why.push(`refused only on the protected target: ${protectedOnly.join(', ')}`);
  } else if (row.via === 'unguarded' && g.refused.length > 0 && !c?.pass) {
    guarded = 'fail';
    why.push('refused on the protected target without a passing control');
  } else why.push(...g.mismatches);
  const live = run.live === true ? 'pass' : 'fail';
  if (live === 'fail') why.push(['not live', run.liveWhy].filter(Boolean).join(': '));
  return {
    ...row,
    control,
    guarded,
    live,
    ...(Object.keys(ran).length ? { ran } : {}),
    ...(Object.values(run.guarded ?? {}).includes('not-supported')
      ? {
          notSupported: Object.keys(run.guarded).filter(
            (name) => run.guarded[name] === 'not-supported'
          ),
        }
      : {}),
    ...(why.length ? { why: why.join('; ') } : {}),
  };
}

const passed = (r) =>
  [r.control, r.guarded, r.live].every((s) => s === 'pass') ||
  [r.control, r.guarded, r.live].every((s) => s === 'skip') ||
  [r.control, r.guarded, r.live].every((s) => s === 'not-run');

const capabilities = (value) =>
  Array.isArray(value)
    ? value.flatMap(capabilities)
    : value && typeof value === 'object'
      ? Object.entries(value).flatMap(([key, item]) =>
          (key === 'requires' || key === 'unless') && Array.isArray(item)
            ? item
            : capabilities(item)
        )
      : [];

const originNames = (value) =>
  [...q(value ?? null).matchAll(/\{([A-Za-z][A-Za-z-]*)\}/g)]
    .map((match) => (match[1] === 'beacon' || match[1] === 'probe' ? 'log' : match[1]))
    .flatMap((name) => [name, originDefaults[name]]);

const checkOrigins = (check) => {
  if (!check || typeof check !== 'object') return [];
  if (check.any) return checkOrigins(check.any[0]);
  if (check.all || check.not) return (check.all ?? [check.not]).flatMap(checkOrigins);
  return originNames(check);
};

function originReason(vector, row, reason) {
  const origin = /^not-applicable:no-(.+)-origin$/.exec(reason)?.[1];
  if (!knownOrigins.includes(origin)) return false;
  const fixed = [
    row.target,
    '{plain}',
    vector?.control?.origin,
    vector?.setup,
    vector?.trigger,
  ].map((value) => (typeof value === 'string' && !value.startsWith('{') ? `{${value}}` : value));
  return [
    ...originNames(fixed),
    ...checkOrigins(vector?.liveCheck),
    ...Object.values(vector?.observe ?? {}).flatMap((observation) =>
      checkOrigins(observation?.check)
    ),
  ].includes(origin);
}

export function removedStepReason(vector) {
  for (const step of flatten([...(vector?.setup ?? []), ...(vector?.trigger ?? [])])) {
    if (step.credentialExport === true) return 'not-applicable:removed-credential-export';
    if (step.cookiePlant === 'credential' || step.cookiePlant === 'credential-set-cookie')
      return 'not-applicable:removed-credential-cookie-plant';
  }
  return null;
}

const declaredSkip = (vector, target) =>
  removedStepReason(vector) ?? (vector.skip?.target === target ? vector.skip.reason : null);

export const skipReason = (vector, target, scope) => {
  if (!vector) return null;
  const declared = declaredSkip(vector, target);
  if (declared) return declared;
  if (vector.observable?.[target] === false) return 'not-applicable';
  return vector.scope !== 'any' && vector.scope !== scope ? 'not-applicable' : null;
};

export const inapplicable = (vector, target, scope) => skipReason(vector, target, scope) !== null;

const trustedEmulationMethods = new Set([
  'Emulation.setLocaleOverride',
  'Emulation.setTimezoneOverride',
]);

const canTrustedEmulation = (vector) =>
  flatten(named([...(vector?.setup ?? []), ...(vector?.trigger ?? [])])).some((step) =>
    trustedEmulationMethods.has(step.cdp)
  );

function declaredCapabilities(value) {
  if (Array.isArray(value)) return value.filter((cap) => typeof cap === 'string' && cap !== '');
  if (value && typeof value === 'object')
    return Object.keys(value).filter((key) => value[key] === true);
  return [];
}

const autoAttachCaps = ['autoAttach', 'stockSetup', 'syntheticAutoAttach'];

const scopedCapabilities = [
  'sealedErrorRecovery',
  'stockSetup',
  'clientStartupScripts',
  'touchedTabsStayOrdinary',
  'browserSession',
  'browserStorage',
];
const needsCapability = (vector, cap, declared) =>
  (vector?.requires ?? []).includes(cap) ||
  (cap === 'browserSession' && browserContextStep(vector, declared)) ||
  (cap === 'browserStorage' && declared.includes('browserSession') && cookieStorageRow(vector));

const replayCaps = ['sealedTreeReplay', 'transcriptReplay', 'eventRoutes'];
const guardedSkips = ['extensionFrame', 'explicitAttach', ...replayCaps, ...scopedCapabilities];
const claimsSkipCapability = (declared, cap) =>
  has(declared, cap) || (cap === 'transcriptReplay' && declared.includes('eventRoutes'));

function supersededWhy(vector, reason, declared) {
  const cap = reason.slice('superseded:'.length);
  return (vector?.unless ?? []).includes(cap) && declared.includes(cap)
    ? null
    : `skip with ${reason} on a row the run's declared capabilities do not supersede`;
}

function skipWhy(vector, row, known, guard, declared, runCapabilities) {
  const { reason } = row;
  if (typeof reason !== 'string' || reason === '') return 'skip without a reason';
  if (reason === skipReason(vector, row.target, guard)) return null;
  if (originReason(vector, row, reason)) return null;
  if (reason === 'not-supported:trustedEmulation')
    return canTrustedEmulation(vector)
      ? null
      : `skip with a reason the runner never gives: ${reason}`;
  if (reason === 'not-supported:rawCdp')
    return lacksRawCdp(vector, runCapabilities)
      ? null
      : 'rawCdp skip without a required raw step and explicit opt-out';
  if (reason.startsWith('superseded:')) return supersededWhy(vector, reason, declared);
  if (reason.startsWith('not-supported:')) {
    const cap = reason.slice('not-supported:'.length);
    if (autoAttachCaps.includes(cap) && (vector?.requires ?? []).includes('explicitAttach'))
      return `skip with not-supported:${cap} on an explicitAttach row`;
    if (guardedSkips.includes(cap) && claimsSkipCapability(declared, cap))
      return `skip with not-supported:${cap} while the run declared ${cap}`;
    if (scopedCapabilities.includes(cap) && !needsCapability(vector, cap, declared))
      return `skip with not-supported:${cap} on a row that does not need ${cap}`;
    if (known.has(cap)) return null;
  }
  return `skip with a reason the runner never gives: ${reason}`;
}

function observationWhy(vector, row, declared, lacks) {
  const skipped = new Set(row.notSupported ?? []);
  if (row.observations?.guarded?.persistentEventsWithheld === 'not-supported')
    skipped.add('persistentEventsWithheld');
  return [...skipped].flatMap((name) => {
    const observation = vector?.observe?.[name];
    if (!observation) return [`not-supported observation ${name} the vector lacks`];
    if (name === 'persistentEventsWithheld' && declared.includes('persistentSubscriptions')) {
      const notes = row.notes ?? [];
      const proved = persistentKeys.every(
        (k) =>
          !notes.includes('guarded persistentSubscriptions ' + k + ': admitted-measured') &&
          (notes.includes(
            'guarded persistentSubscriptions ' +
              k +
              ': browser-unsupported (browser-unsupported:' +
              k +
              ')'
          ) ||
            notes.includes('guarded not-supported-while-locked:' + k))
      );
      return proved
        ? []
        : [
            'not-supported:persistentEventsWithheld while persistentSubscriptions is declared without independent exemptions',
          ];
    }
    if (observation.optional === true) return [];
    const missing = (observation.requires ?? []).some((cap) => !declared.includes(cap));
    const unless = (observation.unless ?? []).some((cap) => declared.includes(cap));
    if (missing || unless) return [];
    if ((observation.requires ?? []).some((cap) => lacks.includes(cap))) return [];
    return [`not-supported:${name} while the observation should run`];
  });
}

function forgeries(set, results, guard, capabilitiesList, browserLacks) {
  const vectors = new Map(set.vectors.map((v) => [v.id, v]));
  const declared = declaredCapabilities(capabilitiesList);
  const known = new Set([
    'browserSession',
    'browserStorage',
    'unguarded-observer',
    'trustedEmulation',
    ...capabilities(set.vectors).filter((c) => typeof c === 'string' && c !== ''),
  ]);
  return results.flatMap((row) => {
    const legs = [row.control, row.guarded, row.live];
    const vector = vectors.get(row.id);
    const why = [];
    if (legs.includes('not-run') && vector?.kind !== 'text')
      why.push('not-run on a vector that is not kind text');
    if (legs.includes('skip'))
      why.push(skipWhy(vector, row, known, guard, declared, capabilitiesList));
    const lacks = typeof browserLacks === 'function' ? browserLacks(row) : [];
    why.push(...observationWhy(vector, row, declared, Array.isArray(lacks) ? lacks : []));
    for (const side of ['control', 'guarded']) {
      for (const [key, v] of Object.entries(row.observations?.[side] ?? {})) {
        if (
          row[side] === 'pass' &&
          typeof v === 'string' &&
          v.startsWith('not-applicable:') &&
          (side !== 'guarded' || !witnessedNotApplicable(vector, key, row.observations.guarded))
        )
          why.push(key + ': not-applicable without an independent guarded witness');
      }
    }
    const found = why.filter(Boolean);
    if (!found.length) return [];
    const { id, target, variant, transport } = row;
    return [{ id, target, variant, transport, why: found.join('; ') }];
  });
}

export function summary({ guard, sha, set, results, capabilities: runCapabilities, browserLacks }) {
  const uniq = (k) => [...new Set(results.map((r) => r[k]))].sort();
  const variants = [...new Set([...Object.keys(set.variants ?? {}), ...uniq('variant')])].sort();
  const attributed = results.filter((r) => r.transportSource !== 'unmeasured');
  const unattributedRows = results
    .filter((r) => r.transportSource === 'unmeasured')
    .map(({ id, target, variant }) => ({ id, target, variant }));
  const transports = [...new Set(attributed.map((r) => r.transport))].sort();
  const has = new Set(attributed.map((r) => q([r.id, r.target, r.variant, r.transport])));
  const missing = set.vectors
    .filter((v) => v.scope === 'any' || v.scope === guard)
    .flatMap((v) => v.targets.map((target) => ({ id: v.id, target })))
    .flatMap((row) => variants.map((variant) => ({ ...row, variant })))
    .flatMap((row) => transports.map((transport) => ({ ...row, transport })))
    .filter((r) => !has.has(q([r.id, r.target, r.variant, r.transport])));
  const forged = forgeries(set, results, guard, runCapabilities, browserLacks);
  const valid =
    results.length > 0 && missing.length === 0 && forged.length === 0 && results.every(passed);
  const optedOut = runCapabilities?.rawCdp === false;
  const nothingRan =
    optedOut && results.every((row) => row.guarded === 'skip' || row.guarded === 'not-run');
  const pass = valid && !nothingRan && !unattributedRows.length;
  const verdict = !valid ? 'GUARD-FAIL' : pass ? 'GUARD-PASS' : 'GUARD-INCOMPLETE';
  let rawNote = '';
  if (optedOut) {
    const raw = new Set(
      set.vectors
        .filter((vector) => lacksRawCdp(vector, runCapabilities))
        .map((vector) => vector.id)
    );
    const skipped = results.filter((row) => raw.has(row.id) && row.guarded === 'skip').length;
    rawNote = ` rawCdp:false (${skipped} raw-CDP ${skipped === 1 ? 'row' : 'rows'} not run)`;
  }
  const name = `@ai-ecoverse/slicc-browsers@${set.setVersion}`;
  return {
    set: name,
    schemaVersion: set.schemaVersion,
    guard,
    sha,
    variants: uniq('variant'),
    targets: uniq('target'),
    transports,
    ...(unattributedRows.length ? { unattributedRows } : {}),
    results,
    skipped: results
      .filter((r) => r.control === 'skip')
      .map(({ id, target, reason }) => ({ id, target, reason })),
    notRun: [...new Set(results.filter((r) => r.control === 'not-run').map((r) => r.id))],
    missing,
    forged,
    pass,
    ...(optedOut ? { rawCdpOptOut: true } : {}),
    line: `${verdict} ${guard}@${sha} (vectors ${name})${forged.length ? ` forged ${forged.length}` : ''}${rawNote}${unattributedRows.length ? ` transport unmeasured ${unattributedRows.length}` : ''}`,
  };
}

export function parseURL(value, base) {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

export const owned = (entries, tag) =>
  (entries ?? []).filter((entry) => typeof entry?.url === 'string' && entry.url.includes(tag));

export const debuggerCleanup = (vector, step, phase) =>
  ['E4.instrumentation', 'E4.event-listener'].includes(vector.id) &&
  phase === 'trigger' &&
  step.cdp === 'Debugger.resume';

export const idleDebuggerCleanup = (vector, step, phase, out) =>
  debuggerCleanup(vector, step, phase) &&
  !out.ok &&
  out.error?.message === 'Can only perform operation while paused.';

export const debuggerPaused = (events, session) =>
  events.some((event) => event.sessionId === session && event.method === 'Debugger.paused');

const cdpError = (error) => {
  const code = error?.code;
  const message = error?.message;
  if (code !== undefined && code !== null) return { code, message };
  if (typeof message !== 'string') return { code, message };
  try {
    const parsed = JSON.parse(message);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.code === 'number' &&
      typeof parsed.message === 'string'
    )
      return { code: parsed.code, message: parsed.message };
  } catch {}
  return { code, message };
};

export const trustedClientOnly = (step, out) => {
  if (!trustedEmulationMethods.has(step.cdp) || out.ok) return false;
  const { code, message } = cdpError(out.error);
  return (
    Number(code) === -32000 && /only available to trusted clients/i.test(String(message ?? ''))
  );
};

export const refusalError = (step, out, refused, gone, phase, vector) =>
  step.refusable && !out.ok && !refused && !gone && !idleDebuggerCleanup(vector, step, phase, out);
