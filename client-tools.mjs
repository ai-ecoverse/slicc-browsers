import { bindingLifecycle } from './binding-lifecycle.mjs';
import { bindingTools } from './binding-order.mjs';
import { redirectedCoverage } from './coverage-redirect.mjs';
import { outcome, waitFor } from './guard-driver.mjs';
import { touchedTab } from './touched-tab.mjs';

const requireFact = (value, message) => {
  if (!value) throw new Error(message);
  return value;
};
const q = JSON.stringify;
const evaluated = async (raw, expression, contextId) => {
  const r = await raw('Runtime.evaluate', { expression, contextId, returnByValue: true });
  requireFact(!r.exceptionDetails && Object.hasOwn(r.result, 'value'), 'observer read missing');
  return r.result.value;
};
const navigate = async (raw, url, budget, failed = false) => {
  const { loaderId } = await raw('Page.navigate', { url });
  requireFact(loaderId, 'missing navigation loader');
  let frame;
  requireFact(
    await waitFor(async () => {
      ({
        frameTree: { frame },
      } = await raw('Page.getFrameTree'));
      return (
        frame.loaderId === loaderId &&
        (failed
          ? frame.url === 'chrome-error://chromewebdata/' && frame.unreachableUrl === url
          : frame.url === url && frame.securityOrigin === new URL(url).origin)
      );
    }, budget),
    'document not committed'
  );
  return frame;
};

async function startup({
  call,
  raw,
  top,
  destination,
  mode,
  tag,
  budget,
  fixture,
  targetId,
  rawEvents,
}) {
  const bindings = {};
  if (mode === 'sealed' || mode === 'unreleased') {
    await call('Runtime.enable');
    for (const [field, scope] of [
      ['widePresent', {}],
      ['emptyPresent', { executionContextName: '' }],
    ]) {
      const name = field + '_' + tag;
      const reply = await outcome(call('Runtime.addBinding', { name, ...scope }));
      requireFact(
        reply.ok || /^slicc: refused:/.test(reply.error.message),
        'binding registration did not answer or refuse'
      );
      bindings[field] = name;
    }
  }
  const key = '__clientStartup' + tag;
  const read = `Object.hasOwn(globalThis,${q(key)})`;
  const { identifier } = await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(globalThis,${q(key)},{value:true})`,
  });
  requireFact(typeof identifier === 'string' && identifier, 'no script identifier');
  requireFact(!(await evaluated(raw, read)), 'preexisting document ran client code');
  await navigate(raw, `${top}/doc?n=ordinary-${tag}`, budget);
  const ordinary = await waitFor(() => evaluated(raw, read), budget);
  const held = ['unreleased', 'forged', 'unlock'].includes(mode);
  const url = `${destination}/${mode === 'sealed' ? 'startup-error' : 'doc'}?n=next-${tag}`;
  const hold = held ? await fixture.holdStartupDocument({ targetId, url }) : undefined;
  try {
    const frame = await navigate(raw, url, budget, mode === 'sealed');
    let contextId;
    if (mode === 'inherited') {
      requireFact(
        await waitFor(() => evaluated(raw, 'document.readyState === "complete"'), budget),
        'parent not ready'
      );
      await evaluated(raw, `document.body.append(document.createElement('iframe'));true`);
      requireFact(
        await waitFor(async () => {
          const { frameTree } = await raw('Page.getFrameTree');
          const child = frameTree.childFrames?.find((f) => f.frame.url === 'about:blank');
          contextId =
            child &&
            rawEvents().findLast(
              (e) =>
                e.method === 'Runtime.executionContextCreated' &&
                e.params.context.auxData?.isDefault &&
                e.params.context.auxData.frameId === child.frame.id
            )?.params.context.id;
          return contextId;
        }, budget),
        'no inherited default context'
      );
      requireFact(
        (await evaluated(raw, 'self.origin', contextId)) === destination,
        'inherited origin not proved'
      );
    }
    requireFact(
      await waitFor(() => evaluated(raw, 'document.readyState === "complete"', contextId), budget),
      'startup document not loaded'
    );
    if (held) await hold.committed({ frameId: frame.id, loaderId: frame.loaderId });
    if (mode === 'forged')
      await evaluated(
        raw,
        `for (const key of Object.getOwnPropertyNames(globalThis)) if (/^__sliccStartup[0-9a-f]{32}$/.test(key)) globalThis[key]('fixture-not-a-secret');true`
      );
    const marked = await evaluated(raw, read, contextId);
    const presence = {};
    for (const [field, name] of Object.entries(bindings)) {
      const present = await evaluated(raw, `${q(name)} in globalThis`, contextId);
      requireFact(typeof present === 'boolean', 'binding presence not measured');
      presence[field] = present;
    }
    if (held) await hold.unlock({ frameId: frame.id, loaderId: frame.loaderId });
    const recovered = !held || (await waitFor(() => evaluated(raw, read), budget));
    return { live: true, ordinary, marked, recovered, ...presence };
  } finally {
    if (hold) await hold.close();
  }
}

async function pause({ call, raw, events, rawEvents, budget, tag, mode }) {
  await call('Debugger.enable');
  try {
    let trial = 0;
    const exercise = async () => {
      const start = events().length;
      const marker = 'pause-' + tag + '-' + ++trial;
      await evaluated(raw, `setTimeout(()=>{debugger;console.log(${q(marker)})},0);true`);
      let paused = false;
      const settled = await waitFor(
        async () => {
          if (
            events()
              .slice(start)
              .some((e) => e.method === 'Debugger.paused')
          ) {
            if (!paused) await call('Debugger.resume');
            paused = true;
          }
          return rawEvents().some(
            (e) => e.method === 'Runtime.consoleAPICalled' && e.params.args?.[0]?.value === marker
          );
        },
        budget,
        25,
        true
      );
      requireFact(settled, 'pause exercise never completed');
      return paused;
    };
    const baseline = await exercise();
    if (mode === 'breakpoints') await call('Debugger.setBreakpointsActive', { active: false });
    else await call('Debugger.setSkipAllPauses', { skip: true });
    const skipped = !(await exercise());
    return { live: baseline, suppressed: skipped };
  } finally {
    await outcome(call('Debugger.disable'));
  }
}

async function verifyResources({
  rawRecords,
  rawEvents,
  top,
  destination,
  frameTree,
  child,
  url,
  resource,
  css,
  raw,
  tag,
}) {
  for (const [origin, role, frameId] of [
    [top, 'outer', frameTree.frame.id],
    [destination, 'child', child],
  ]) {
    const r = rawRecords.find((r) => url(r) === resource(origin, role));
    const ctx = rawEvents().findLast(
      (e) =>
        e.method === 'Runtime.executionContextCreated' &&
        e.params.context.auxData?.frameId === frameId &&
        e.params.context.auxData.isDefault
    )?.params.context;
    requireFact(
      r && ctx && (css ? r.frameId === frameId : r.executionContextId === ctx.id),
      'raw resource has no matching frame'
    );
    requireFact(
      await evaluated(
        raw,
        css
          ? 'getComputedStyle(document.body).color === "rgb(13, 17, 23)"'
          : `globalThis.vectorScript === ${q('real-' + role + '-' + tag)}`,
        ctx.id
      ),
      'raw resource not used'
    );
  }
}

async function coverage({ call, raw, rawEvents, events, top, destination, tag, mode, budget }) {
  const css = mode.startsWith('css');
  const start = css ? 'CSS.startRuleUsageTracking' : 'Profiler.startPreciseCoverage';
  const take = css ? 'CSS.takeCoverageDelta' : 'Profiler.takePreciseCoverage';
  const stop = css ? 'CSS.stopRuleUsageTracking' : 'Profiler.stopPreciseCoverage';
  const event = css ? 'CSS.styleSheetAdded' : 'Debugger.scriptParsed';
  for (const send of [raw, call]) {
    if (css) await send('DOM.enable');
    await send(css ? 'CSS.enable' : 'Debugger.enable');
  }
  if (!css) await call('Profiler.enable');
  await call(start, css ? {} : { detailed: true, callCount: true });
  const inner = `${destination}/tool-doc?n=child-${tag}`;
  const outer = `${top}/tool-doc?n=outer-${tag}&child=${encodeURIComponent(inner)}`;
  const resource = (origin, role) => `${origin}/${css ? 'tool.css' : 'script'}?n=${role}-${tag}`;
  const records = (list) =>
    list.filter((e) => e.method === event).map((e) => (css ? e.params.header : e.params));
  const url = (r) => (css ? r.sourceURL : r.url);
  const id = (r) => (css ? r.styleSheetId : r.scriptId);
  try {
    await navigate(raw, outer, budget);
    requireFact(
      await waitFor(() => evaluated(raw, 'document.readyState === "complete"'), budget),
      'mixed page not loaded'
    );
    const { frameTree } = await raw('Page.getFrameTree');
    const child = frameTree.childFrames?.find(
      (f) => f.frame.url === inner && f.frame.securityOrigin === destination
    )?.frame.id;
    requireFact(child && frameTree.frame.url === outer, 'mixed frame not placed');
    await verifyResources({
      rawRecords: records(rawEvents()),
      rawEvents,
      top,
      destination,
      frameTree,
      child,
      url,
      resource,
      css,
      raw,
      tag,
    });
    const snapshot = await call(mode === 'css-stop' ? stop : take);
    const rows = css ? snapshot[mode === 'css-stop' ? 'ruleUsage' : 'coverage'] : snapshot.result;
    requireFact(Array.isArray(rows), 'coverage reply missing');
    const visible = records(events());
    const ordinary = visible.find((r) => url(r) === resource(top, 'outer'));
    const innerEvent = visible.find((r) => url(r) === resource(destination, 'child'));
    const known = new Set(
      visible
        .filter((r) =>
          css ? r.frameId === frameTree.frame.id : url(r) !== resource(destination, 'child')
        )
        .map(id)
    );
    const measured = css
      ? rows.filter((r) => r.used)
      : rows.filter((r) => r.functions?.some((f) => f.ranges?.some((range) => range.count > 0)));
    const ordinaryUsed = Boolean(ordinary && measured.some((r) => id(r) === id(ordinary)));
    const exposed = Boolean(
      innerEvent ||
        rows.some((r) => !known.has(id(r)) || (!css && r.url === resource(destination, 'child')))
    );
    const childUsed = Boolean(innerEvent && measured.some((r) => id(r) === id(innerEvent)));
    return { live: true, ordinaryUsed, exposed, childUsed };
  } finally {
    if (mode !== 'css-stop') await call(stop);
  }
}

export async function clientTools({ client, reader, session, targetId, ...args }) {
  const { sessionId } = await reader.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    const call = (method, params = {}) => client.send(method, params, session);
    const raw = (method, params = {}) => reader.send(method, params, sessionId);
    const events = () => client.events.filter((e) => e.sessionId === session);
    const rawEvents = () => reader.events.filter((e) => e.sessionId === sessionId);
    await raw('Page.enable');
    await raw('Runtime.enable');
    const options = { ...args, targetId, call, raw, events, rawEvents };
    if (args.mode.startsWith('touched-')) return await touchedTab({ ...options, client, reader });
    if (['binding-builtin', 'binding-expose'].includes(args.mode))
      return await bindingTools({ ...options, client });
    if (args.mode.startsWith('binding-')) return await bindingLifecycle(options);
    if (['pause', 'breakpoints'].includes(args.mode)) return await pause(options);
    if (args.mode.endsWith('-redirect')) return await redirectedCoverage(options);
    if (['css', 'css-stop', 'precise'].includes(args.mode)) return await coverage(options);
    return await startup(options);
  } finally {
    await outcome(reader.send('Target.detachFromTarget', { sessionId }));
  }
}
