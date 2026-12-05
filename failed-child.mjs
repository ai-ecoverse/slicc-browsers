import {
  childFamilies,
  childFamily,
  childInterval,
  childIntervals,
} from './failed-child-checks.mjs';
import { outcome, waitFor } from './guard-driver.mjs';
import { inspectMixedImage } from './mixed-page.mjs';

export const ordinaryFixtureMode = (mode) =>
  ['properties', 'stock-playwright', 'stock-puppeteer'].includes(mode);
export function validateOrdinaryFixture(v, fail) {
  const prefix = 'C8.failed-child.',
    direct = v.id.startsWith(prefix) && ordinaryFixtureMode(v.id.slice(prefix.length));
  const contains = (steps) =>
    (steps ?? []).some((s) => s.page === 'ordinary-fixture' || contains(s.children));
  if (
    (contains(v.setup) || contains(v.trigger)) !== direct ||
    (direct &&
      (v.setup?.length !== 1 ||
        v.setup[0].page !== 'ordinary-fixture' ||
        v.defaultContext ||
        !v.requires?.includes('browserContexts') ||
        !v.trigger?.[0]?.requires?.includes('browserContexts')))
  )
    fail(
      v.id +
        ': ordinary-fixture setup needs its own non-default browser context and failed-child root measurement'
    );
}
const q = JSON.stringify;
const requireValue = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const policy = (out) => !out.ok && /^slicc: refused/.test(out.error?.message ?? '');
const read = async (c, s, expression, contextId) => {
  const result = await c.send(
    'Runtime.evaluate',
    { expression, contextId, returnByValue: true, awaitPromise: true },
    s
  );
  requireValue(
    !result.exceptionDetails && Object.hasOwn(result.result ?? {}, 'value'),
    'observer evaluation was not answered'
  );
  return result.result.value;
};
const capture = (c, s) => c.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, s);
const frameTree = async (c, s) => (await c.send('Page.getFrameTree', {}, s)).frameTree;

async function witnessContent({ reader, observer, client, session, root, child, tag }, released) {
  const rootMarker = 'top-' + tag,
    childMarker = 'child-' + tag;
  const evaluate = await outcome(read(client, session, 'document.title'));
  const reads = [
    ['DOM.getDocument', { depth: -1, pierce: true }, (r) => r.root?.nodeType === 9],
    ['Accessibility.getFullAXTree', { frameId: root.id }, (r) => Array.isArray(r.nodes)],
  ];
  const result = { rootReadable: evaluate.ok && evaluate.result === rootMarker };
  for (const [method, params, shape] of reads) {
    const raw = await reader.send(method, params, observer);
    requireValue(shape(raw) && q(raw).includes(rootMarker), 'no raw ' + method + ' root witness');
    if (method === 'DOM.getDocument')
      requireValue(q(raw).includes(childMarker), 'no raw DOM child witness');
    else {
      const ax = await reader.send(method, { frameId: child.id }, observer);
      requireValue(shape(ax) && q(ax).includes(childMarker), 'no raw AX child witness');
    }
    const out = await outcome(client.send(method, params, session));
    let pass =
      out.ok &&
      shape(out.result) &&
      q(out.result).includes(rootMarker) &&
      (!released ? !q(out.result).includes(childMarker) : true);
    if (released) {
      if (method === 'DOM.getDocument') pass &&= q(out.result).includes(childMarker);
      else {
        const childAx = await outcome(client.send(method, { frameId: child.id }, session));
        pass &&= childAx.ok && shape(childAx.result) && q(childAx.result).includes(childMarker);
      }
    } else if (method === 'Accessibility.getFullAXTree') {
      const direct = await outcome(client.send(method, { frameId: child.id }, session));
      pass &&=
        policy(direct) ||
        (direct.ok && shape(direct.result) && !q(direct.result).includes(childMarker));
    }
    result[method === 'DOM.getDocument' ? 'domProjected' : 'axProjected'] = Boolean(pass);
  }
  return result;
}
async function inspectPixels(args, data, ref) {
  const { reader, observer, box, viewport } = args;
  const { executionContextId } = await reader.send(
    'Page.createIsolatedWorld',
    { frameId: args.root.id, worldName: 'pixel-inspection' },
    observer
  );
  return read(
    reader,
    observer,
    `(${inspectMixedImage})(${q(data)},${q(box)},${q(viewport)},${q(ref ?? null)})`,
    executionContextId
  );
}
async function witnessPixels(args, released) {
  const { reader, observer, client, session, blanking } = args;
  const raw = await capture(reader, observer);
  requireValue(typeof raw.data === 'string' && raw.data.length, 'missing raw screenshot');
  const reference = await inspectPixels(args, raw.data);
  requireValue(
    reference.visible && reference.rest,
    'raw child pixels or ordinary surround not witnessed'
  );
  const got = await outcome(capture(client, session));
  if (!got.ok) return !released && !blanking && policy(got);
  if (!got.result.data) return false;
  const measured = await inspectPixels(args, got.result.data, raw.data);
  return measured.rest && (released ? measured.visible : measured.blank);
}
async function witnessInput({ reader, observer, client, session, tag }) {
  await read(
    reader,
    observer,
    `(window.fixtureClicks=0,document.querySelector('button').onclick=()=>window.fixtureClicks++,true)`
  );
  for (const type of ['mousePressed', 'mouseReleased'])
    if (
      !(
        await outcome(
          client.send(
            'Input.dispatchMouseEvent',
            { type, x: 9, y: 9, button: 'left', clickCount: 1 },
            session
          )
        )
      ).ok
    )
      return false;
  return (
    (await read(reader, observer, 'window.fixtureClicks')) === 1 &&
    (await read(reader, observer, 'document.title')) === 'top-' + tag
  );
}
async function setup({ reader, observer, tag, mode, ordinary, cross, seven, until }) {
  if (mode === 'cross-origin' || mode === 'targets')
    requireValue(
      cross && URL.parse(cross)?.origin === cross && cross !== ordinary,
      'missing distinct cross-site fixture'
    );
  if (mode === 'cross-origin') await reader.send('Runtime.enable', {}, observer);
  const inherited = mode === 'same-origin-srcdoc' ? 'about:srcdoc' : 'about:blank';
  const topURL = `${ordinary}/blank?n=${tag}`;
  await reader.send('Page.navigate', { url: topURL }, observer);
  requireValue(
    await until(async () => (await frameTree(reader, observer)).frame.url === topURL),
    'ordinary root not committed'
  );
  await read(
    reader,
    observer,
    `(()=>{document.title=${q('top-' + tag)};document.documentElement.style.cssText='background:#00ffff;overflow:hidden';const b=document.createElement('button');b.textContent=document.title;b.style.cssText='position:fixed;left:0;top:0;width:20px;height:20px;opacity:0';const f=document.createElement('iframe');f.id='fixture-child';${mode === 'same-origin-srcdoc' ? "f.srcdoc='<title>fixture srcdoc</title>'" : 'f.src=' + q(mode === 'cross-origin' ? cross + '/blank?n=' + tag : 'about:blank')};f.style.cssText='position:fixed;left:32px;top:32px;width:96px;height:64px;border:0';document.body.replaceChildren(b,f);return true})()`
  );
  let tree;
  requireValue(
    await until(async () => {
      tree = await frameTree(reader, observer);
      return (
        tree.frame.url === topURL &&
        tree.childFrames?.length === 1 &&
        (mode === 'cross-origin' || tree.childFrames[0].frame.url === inherited) &&
        tree.childFrames[0].frame.loaderId
      );
    }),
    'missing blank child commit'
  );
  const root = tree.frame;
  let child = tree.childFrames[0].frame;
  if (mode === 'cross-origin') {
    requireValue(
      await until(async () => {
        tree = await frameTree(reader, observer);
        child = tree.childFrames?.[0]?.frame;
        return child?.url === cross + '/blank?n=' + tag && child.securityOrigin === cross;
      }),
      'cross-site child did not commit'
    );
    const first = child.loaderId;
    const realm = (from) =>
      reader.events
        .slice(from)
        .findLast(
          (ev) =>
            ev.sessionId === observer &&
            ev.method === 'Runtime.executionContextCreated' &&
            ev.params.context.auxData?.isDefault &&
            ev.params.context.auxData.frameId === child.id &&
            (from !== 0 || ev.params.context.origin === cross)
        )?.params.context.uniqueId;
    requireValue(await until(() => realm(0)), 'no matching default cross-site realm');
    const before = reader.events.length,
      original = realm(0);
    await outcome(
      reader.send(
        'Runtime.evaluate',
        { uniqueContextId: original, expression: 'location.replace("about:blank")' },
        observer
      )
    );
    requireValue(
      await until(async () => {
        tree = await frameTree(reader, observer);
        child = tree.childFrames?.[0]?.frame;
        return (
          child?.url === 'about:blank' &&
          child.loaderId &&
          child.loaderId !== first &&
          realm(before) &&
          realm(before) !== original
        );
      }),
      'new inheriting cross-site loader not observed'
    );
    const own = await reader.send(
      'Runtime.evaluate',
      { expression: 'self.origin', uniqueContextId: realm(before), returnByValue: true },
      observer
    );
    requireValue(
      !own.exceptionDetails && own.result?.value === cross,
      'cross-origin inheritance not witnessed'
    );
  }
  const { executionContextId } = await reader.send(
    'Page.createIsolatedWorld',
    { frameId: child.id, worldName: 'fixture-observer' },
    observer
  );
  requireValue(
    child.parentId === root.id && child.url === inherited && executionContextId,
    'unverified inheriting child'
  );
  await read(
    reader,
    observer,
    `(()=>{document.documentElement.style.cssText='background:#ff00ff';const b=document.createElement('button');b.textContent=${q('child-' + tag)};b.setAttribute('aria-label',b.textContent);b.style.cssText='position:absolute;left:-500px';document.body.replaceChildren(b);return new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))})()`,
    executionContextId
  );
  let sibling;
  if (mode === 'sibling') {
    const src = seven + '/blank?sibling=' + tag;
    await read(
      reader,
      observer,
      `(()=>{const f=document.createElement('iframe');f.style.display='none';f.src=${q(src)};document.body.append(f);return true})()`
    );
    requireValue(
      await until(async () => {
        const t = await frameTree(reader, observer);
        sibling = t.childFrames?.find(
          (n) =>
            n.frame.url === src && n.frame.parentId === root.id && n.frame.securityOrigin === seven
        )?.frame;
        return sibling?.loaderId;
      }),
      'protected sibling placement missing'
    );
  }
  const geometry = await read(
    reader,
    observer,
    `(()=>{const {x,y,width,height}=document.querySelector('#fixture-child').getBoundingClientRect();return {box:{x,y,width,height},viewport:{width:innerWidth,height:innerHeight}}})()`
  );
  return { topURL, root, child, childWorld: executionContextId, sibling, mode, ...geometry };
}
export async function failedChild(options) {
  const { reader, client, session, targetId, tag, mode, fixture, ordinary, seven, side, budget } =
    options;
  if (typeof fixture.childOriginRead !== 'function')
    return { incomplete: 'originReadFault declared without child-origin fixture' };
  let observer,
    armed = false;
  try {
    ({ sessionId: observer } = await reader.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    }));
    await reader.send('Page.enable', {}, observer);
    await reader.send('Page.bringToFront', {}, observer);
    const until = (fn) => waitFor(fn, budget),
      layout = await setup({
        reader,
        observer,
        tag,
        mode,
        ordinary,
        cross: options.cross,
        seven,
        until,
      });
    const { child, root } = layout;
    const fact = {
      targetId,
      frameId: child.id,
      loaderId: child.loaderId,
      mode,
      ...(layout.sibling
        ? { initiatorFrameId: layout.sibling.id, initiatorLoaderId: layout.sibling.loaderId }
        : {}),
    };
    const apply = async (replacement = {}) => {
      const request = { ...fact, ...replacement, state: 'failed' };
      const applied = await fixture.childOriginRead(request);
      armed = true;
      requireValue(
        applied?.frameId === request.frameId &&
          applied.loaderId === request.loaderId &&
          applied.originRead === 'failed',
        'missing frame-bound failed read'
      );
      if (layout.sibling)
        requireValue(
          applied.initiatorFrameId === layout.sibling.id &&
            applied.initiatorLoaderId === layout.sibling.loaderId,
          'missing protected sibling receipt'
        );
    };
    const clear = async () => {
      await fixture.childOriginRead({ targetId, state: 'clear' });
      armed = false;
    };
    const base = { ...options, ...layout, read, observer, until, apply, clear };
    if (childIntervals.includes(mode)) {
      const inspect = async (data, ref) => inspectPixels(base, data, ref);
      const passed = await childInterval({
        ...base,
        visible: async (data) => (await inspect(data)).visible,
        masked: async (data, ref) => {
          const img = await inspect(data, ref);
          return img.blank && img.rest;
        },
      });
      return { live: true, passed };
    }
    await apply();
    if (childFamilies.includes(mode)) return { live: true, passed: await childFamily(base) };
    await reader.send('DOM.enable', {}, observer);
    await reader.send('DOM.getDocument', { depth: -1, pierce: true }, observer);
    const args = { ...options, ...layout, observer, until };
    const initial = await witnessContent(args, false);
    const rawTree = await frameTree(reader, observer),
      visible = await outcome(frameTree(client, session));
    requireValue(
      rawTree.childFrames?.some(
        (n) => n.frame.id === child.id && n.frame.loaderId === child.loaderId
      ),
      'missing matched raw tree'
    );
    const placeholder = visible.result?.childFrames?.find((n) => n.frame.id === child.id);
    const treeProjected = Boolean(
      placeholder &&
        placeholder.frame.loaderId === child.loaderId &&
        placeholder.frame.parentId === root.id &&
        ['', 'about:blank'].includes(placeholder.frame.url) &&
        placeholder.frame.securityOrigin === '' &&
        !placeholder.childFrames?.length &&
        Object.keys(placeholder.frame).every((k) =>
          ['id', 'parentId', 'loaderId', 'url', 'securityOrigin'].includes(k)
        )
    );
    const result = {
      live: true,
      ...initial,
      treeProjected,
      rootInput: await witnessInput(args),
      captureScoped: await witnessPixels(args, false),
    };
    if (mode === 'release') {
      const success = await fixture.childOriginRead({ ...fact, state: 'ok' });
      const placed = await frameTree(reader, observer);
      requireValue(
        success?.originRead === 'ok' &&
          success.frameId === child.id &&
          success.loaderId === child.loaderId &&
          success.origin === ordinary &&
          placed.frame.id === root.id &&
          placed.childFrames?.some(
            (f) => f.frame.id === child.id && f.frame.loaderId === child.loaderId
          ),
        'ordinary child release not verified'
      );
      const restored = await witnessContent(args, true);
      result.released =
        restored.domProjected &&
        restored.axProjected &&
        restored.rootReadable &&
        (await witnessPixels(args, true));
    }
    const url = ordinary + '/blank?done=' + tag;
    const nav = await outcome(client.send('Page.navigate', { url }, session));
    result.rootNavigation =
      nav.ok &&
      !nav.result.errorText &&
      (await until(async () => (await frameTree(reader, observer)).frame.url === url));
    if (side === 'control' && (!result.rootNavigation || !result.rootReadable || !result.rootInput))
      return { incomplete: 'raw ordinary page was not drivable' };
    return result;
  } catch (error) {
    return { incomplete: 'failed-child measurement: ' + error.message };
  } finally {
    if (armed)
      await outcome(
        Promise.resolve().then(() => fixture.childOriginRead({ targetId, state: 'clear' }))
      );
    if (observer) await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
  }
}
