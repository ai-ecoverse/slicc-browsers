import { outcome, waitFor } from './guard-driver.mjs';

export async function bindingTools({
  mode,
  call,
  raw,
  fixture,
  client,
  targetId,
  top,
  tag,
  control,
  budget = 3500,
}) {
  if (mode === 'binding-expose') {
    const connection = await fixture.connectPuppeteer({
      client,
      targetId,
      leg: control ? 'control' : 'guarded',
    });
    try {
      const name = 'sliccExpose' + tag.replaceAll('-', '');
      await connection.page.exposeFunction(name, (s) => s + '-received');
      await connection.page.goto(top + '/doc?n=expose-' + tag);
      const installed = await waitFor(
        () => connection.page.evaluate((key) => typeof globalThis[key] === 'function', name),
        budget
      );
      const roundTrip =
        installed &&
        (await connection.page.evaluate((key, arg) => globalThis[key](arg), name, tag)) ===
          tag + '-received';
      return { live: await connection.clean(), roundTrip };
    } finally {
      await connection.close();
    }
  }
  const native = async () => {
    const result = await raw('Runtime.evaluate', {
      expression:
        'Promise.resolve().then(()=>fetch("data:text/plain,fixture")).then(r=>r.text()).catch(()=>null)',
      returnByValue: true,
      awaitPromise: true,
    });
    return result.result?.value === 'fixture';
  };
  if (!(await native())) throw Error('no ordinary fetch premise');
  const answer = await outcome(call('Runtime.addBinding', { name: 'fetch' }));
  return {
    live: true,
    refused: !answer.ok && /^slicc: refused:/.test(answer.error.message),
    unchanged: await native(),
  };
}
