import { engine } from './engine/engine-js.mjs';
import { outcome, waitFor } from './guard-driver.mjs';

export async function ordinaryFixturePage({
  client,
  reader,
  url,
  context,
  prior,
  extraOrigins,
  navigate,
  log,
  mark,
  budget,
}) {
  let phase = 'create';
  const check = (ok) => {
    if (!ok) throw Error('unverified');
  };
  let observer,
    subject,
    complete = false;
  try {
    check(reader && prior && typeof context === 'string' && context.length);
    const address = new URL(url),
      origin = address.origin,
      policy = engine({ extraOrigins });
    check(
      ['http:', 'https:'].includes(address.protocol) &&
        !address.username &&
        !address.password &&
        policy.urlClass(url).role === 'ordinary'
    );
    const { targetId } = await client.send('Target.createTarget', {
      url,
      browserContextId: context,
      background: true,
    });
    check(typeof targetId === 'string' && targetId.length && !prior.has(targetId));
    const cursor = reader.events.length;
    const current = () =>
      !reader.events
        .slice(cursor)
        .some(
          (ev) =>
            ['Target.targetDestroyed', 'Target.targetCrashed'].includes(ev.method) &&
            ev.params.targetId === targetId
        );
    phase = 'commit';
    const infoOK = (i) =>
      i?.targetId === targetId &&
      i.type === 'page' &&
      i.browserContextId === context &&
      !['openerId', 'openerFrameId', 'parentFrameId', 'parentId', 'subtype'].some((k) =>
        Object.hasOwn(i, k)
      );
    const listed = async () => {
      const { targetInfos } = await reader.send('Target.getTargets', { filter: [{}] });
      const named = targetInfos.filter((i) => i.targetId === targetId);
      check(
        named.length === 1 &&
          infoOK(named[0]) &&
          !targetInfos.some((i) => i.url === url && i.targetId !== targetId)
      );
      const { targetInfo } = await reader.send('Target.getTargetInfo', { targetId });
      check(current() && infoOK(targetInfo));
      for (const i of [named[0], targetInfo])
        check(i.url === url || i.url === 'about:blank' || i.url === '');
      return named[0].url === url && targetInfo.url === url;
    };
    check(await waitFor(listed, budget));
    observer = (await reader.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    check(typeof observer === 'string' && observer.length);
    const verify = async (c, s, expected) => {
      const { targetInfo } = await c.send('Target.getTargetInfo', {}, s);
      check(infoOK(targetInfo) && targetInfo.url === url);
      const { frameTree } = await c.send('Page.getFrameTree', {}, s),
        f = frameTree?.frame;
      check(
        f?.id &&
          f.loaderId &&
          !f.parentId &&
          !f.unreachableUrl &&
          f.url === url &&
          f.securityOrigin === origin &&
          policy.frameClass(f).role === 'ordinary' &&
          !policy.frameClass(f).sealed &&
          !frameTree.childFrames?.length
      );
      if (expected) check(expected.id === f.id && expected.loaderId === f.loaderId);
      check(current());
      return { id: f.id, loaderId: f.loaderId };
    };
    const documentReady = async () => {
      const { result, exceptionDetails } = await reader.send(
        'Runtime.evaluate',
        {
          expression:
            'document.readyState === "complete" && location.href === ' +
            JSON.stringify(url) +
            ' && self.origin === ' +
            JSON.stringify(origin) +
            ' && document.querySelector("p")?.textContent === ' +
            JSON.stringify('blank ' + new URL(url).searchParams.get('n')),
          returnByValue: true,
        },
        observer
      );
      return !exceptionDetails && result?.value === true;
    };
    const witness = async (expected) => {
      check(await listed());
      const f = await verify(reader, observer, expected);
      check(await documentReady());
      return verify(reader, observer, f);
    };
    check(
      await waitFor(
        async () =>
          (await log()).some((e) => e.method === 'GET' && e.url === url) && (await documentReady()),
        budget
      )
    );
    const first = await witness();
    phase = 'attach';
    const attached = (await client.send('Target.attachToTarget', { targetId, flatten: true }))
      .sessionId;
    check(
      typeof attached === 'string' &&
        attached.length &&
        (client !== reader || attached !== observer)
    );
    subject = attached;
    await witness(first);
    await verify(client, subject, first);
    phase = 'enable';
    await client.send('Page.enable', {}, subject);
    await outcome(client.send('Network.enable', {}, subject));
    await verify(client, subject, first);
    await witness(first);
    phase = 'navigate';
    const out = await navigate(client, subject, url);
    check(
      out.ok && !out.result?.errorText && out.result?.frameId === first.id && out.result.loaderId
    );
    const navigated = { id: first.id, loaderId: out.result.loaderId };
    await witness(navigated);
    await verify(client, subject, navigated);
    await reader.send('Target.detachFromTarget', { sessionId: observer });
    observer = undefined;
    await verify(client, subject, navigated);
    complete = true;
    mark('verified');
    return { targetId, sessionId: subject };
  } catch {
    mark(phase + '-unverified');
    throw Error('ordinary-fixture setup: ' + phase + ' unverified');
  } finally {
    if (!complete && subject)
      await outcome(client.send('Target.detachFromTarget', { sessionId: subject }));
    if (observer) await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
  }
}

export async function createObserverTarget(reader, params, notes = []) {
  const result = await reader.send('Target.createTarget', { ...params, newWindow: true });
  try {
    const { targetInfo } = await reader.send('Target.getTargetInfo', { targetId: result.targetId });
    if (!targetInfo || Object.hasOwn(targetInfo, 'openerId'))
      throw new Error('observer target must have no openerId');
    notes.push(`observer target ${result.targetId}: newWindow=true, openerId absent`);
    return result;
  } catch (error) {
    await outcome(reader.send('Target.closeTarget', { targetId: result.targetId }));
    throw error;
  }
}

export function discoveryViolation(events, declared) {
  if (declared) return null;
  const event = events.find((entry) =>
    ['Target.targetCreated', 'Target.targetInfoChanged'].includes(entry.method)
  );
  return event ? `discovery not declared, but transport delivered ${event.method}` : null;
}
