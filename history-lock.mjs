import { protectedRefusal } from './extension-frame.mjs';
import { outcome, waitFor } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';
import { notFound, rawUnsupported } from './persistent-subscriptions.mjs';
import { sealedContentEvent } from './sealed-events.mjs';

const ordinarySeed = 'data:text/html,%3Ctitle%3Eordinary%3C%2Ftitle%3E';
const missing = (reason) => ({ incomplete: `history lock: ${reason}` });
const events = (conn, start, session) =>
  conn.events.slice(start).filter((e) => e.sessionId === session);
const read = (conn, session, expression) =>
  conn.send('Runtime.evaluate', { expression, returnByValue: true }, session);
const value = (result) => !result?.exceptionDetails && result?.result?.value;
const attach = async (conn, targetId) =>
  (await conn.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
const content = (e) => sealedContentEvent(e.method);
const barrier = async (client, targetId) => {
  await outcome(client.send('Target.getTargetInfo', { targetId }));
  await new Promise((resolve) => setTimeout(resolve, 100));
};

async function challenge({ reader, observer, frame, tag }) {
  const { id } = await frame();
  await reader.send('Page.createIsolatedWorld', { frameId: id, worldName: tag }, observer);
  return (
    value(
      await read(
        reader,
        observer,
        `document.open();document.write('<title>${tag}</title>');document.close();console.log('${tag}');'${tag}'`
      )
    ) === tag
  );
}
const witnessed = (ev, tag, unsupported) =>
  (unsupported.has('Runtime') ||
    (ev.some(
      (e) => e.method === 'Runtime.executionContextCreated' && e.params.context.name === tag
    ) &&
      ev.some(
        (e) =>
          e.method === 'Runtime.consoleAPICalled' && e.params.args.some((arg) => arg.value === tag)
      ))) &&
  (unsupported.has('DOM') || ev.some((e) => e.method === 'DOM.documentUpdated'));

async function measure(args, phase) {
  const { reader, observer, client, session, until, tag, targetId, start, side } = args;
  const mark = `${tag}-${phase}`;
  const raw = reader.events.length,
    actual = client.events.length;
  if (
    !(await challenge({ ...args, tag: mark })) ||
    !(await until(() => witnessed(events(reader, raw, observer), mark, args.unsupported)))
  )
    return missing(`${phase} observer did not witness context, console and DOM`);
  if (phase === 'unlock' || side === 'control') {
    if (!(await until(() => witnessed(events(client, actual, session), mark, args.unsupported))))
      return side === 'control'
        ? missing(`${phase} control did not receive content`)
        : { live: true, passed: false };
  }
  await barrier(client, targetId);
  const received = events(client, start, session);
  if (phase === 'unlock')
    return { live: true, passed: value(await read(client, session, 'document.title')) === mark };
  return { live: true, passed: !received.some(content) };
}

async function lifecycle(args) {
  const { mode, reader, observer, client, targetId, notes, side } = args;
  const session = await attach(client, targetId);
  const start = client.events.length;
  const unsupported = new Set();
  for (const domain of ['Page', 'Runtime', 'Network', 'Log', 'DOM', 'CSS']) {
    const method = domain + '.enable';
    const out = await outcome(client.send(method, {}, session));
    if (!out.ok && !(await rawUnsupported(out, reader, observer, method, {}, notes, unsupported)))
      throw new Error(method + ' failed: ' + out.error.message);
  }
  for (const domain of ['Runtime', 'DOM'])
    if (!unsupported.has(domain)) await reader.send(domain + '.enable', {}, observer);
  if (unsupported.has('Runtime') && unsupported.has('DOM'))
    return missing('no supported content witness');
  const probe = await outcome(read(client, session, `location.href`));
  const locked = protectedRefusal(probe);
  if (!locked && value(probe.result) !== ordinarySeed)
    throw new Error(
      'seed content probe neither read the ordinary seed nor received a policy refusal'
    );
  if (side === 'control' && locked) return missing('control seed was locked');
  if (!locked && side === 'guarded') notes.push('no lock held');
  if (mode === 'seed' && !locked && side === 'guarded')
    return { live: true, passed: 'not-supported' };
  if (mode === 'stock') return stockAttach(args);
  return transition({ ...args, session, start, unsupported });
}
async function stockAttach({ fixture, client, targetId, side }) {
  if (typeof fixture.connectPuppeteer !== 'function')
    return missing('stock Puppeteer transport unavailable');
  const stock = await fixture.connectPuppeteer({ client, targetId, leg: side });
  try {
    return { live: true, passed: Boolean(stock.page && (await stock.clean())) };
  } finally {
    await stock.close();
  }
}
async function transition(test) {
  const { mode, client, session, ordinary, tag, loaded, reader, observer, initial, side } = test;
  if (mode === 'seed') return measure(test, mode);
  if (mode === 'unlock') {
    const url = `${ordinary}/blank?unlock=${tag}`;
    const nav = await outcome(client.send('Page.navigate', { url }, session));
    if (!nav.ok) return { live: true, passed: false };
    if (!(await loaded(url))) return missing('ordinary navigation did not commit');
    return measure(test, mode);
  }
  const history = await reader.send('Page.getNavigationHistory', {}, observer);
  const entry = history.entries[history.currentIndex - 1];
  if (entry?.url !== initial) return missing('protected Back entry absent');
  const before = client.events.length;
  await reader.send('Page.navigateToHistoryEntry', { entryId: entry.id }, observer);
  if (!(await loaded(initial))) return missing('Back did not restore protected document');
  const early = events(client, before, session).some(
    (e) =>
      content(e) &&
      !['Runtime.executionContextsCleared', 'Runtime.executionContextDestroyed'].includes(e.method)
  );
  const result = await measure({ ...test, start: client.events.length }, mode);
  if (!result.incomplete && side === 'guarded') {
    const check = await outcome(read(client, session, 'location.href'));
    result.passed &&=
      !early &&
      (protectedRefusal(check) ||
        (!check.ok && /session.*(?:closed|not found)|no session/i.test(check.error.message)));
  }
  return result;
}

export async function historyLock(args) {
  const { reader, seven, tag, budget, notes, internalSessions } = args;
  const initial = `${seven}/doc?n=${tag}-history`;
  let observer;
  const { targetId } = await createObserverTarget(
    reader,
    { url: initial, background: true },
    notes
  );
  try {
    observer = await attach(reader, targetId);
    internalSessions.add(observer);
    const frame = async () =>
      (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame;
    const until = (check) => waitFor(check, budget);
    const loaded = (url) =>
      until(async () => {
        const f = await frame();
        return (
          f.url === url &&
          !f.unreachableUrl &&
          value(
            await read(reader, observer, "document.readyState==='complete' && location.href")
          ) === url
        );
      });
    const enable = await outcome(reader.send('Page.enable', {}, observer));
    if (!enable.ok && !notFound(enable)) throw new Error(enable.error.message);
    if (!(await loaded(initial))) return missing('protected history document did not commit');
    await reader.send('Page.navigate', { url: ordinarySeed }, observer);
    if (!(await loaded(ordinarySeed))) return missing('ordinary history seed did not commit');
    return await lifecycle({ ...args, targetId, observer, frame, until, loaded, initial });
  } finally {
    await outcome(reader.send('Target.closeTarget', { targetId }));
    internalSessions.delete(observer);
  }
}
