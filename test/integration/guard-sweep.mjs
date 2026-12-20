import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { inertScopePeer } from '../../command-scope.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { connect, launch, origins } from './cdp-client.mjs';
import { disposableBrowsers } from './disposable-browser.mjs';
import { transcriptReplay } from './fixtures/sealed-tree-replay.mjs';

export const published = JSON.parse(
  await readFile(new URL('../../guard-vectors.json', import.meta.url), 'utf8')
);

export const partitions = {
  ordinary: ['ordinary'],
  seven: ['seven'],
  vault: ['vault'],
  'vault-x': ['vault-x'],
  preview: ['preview'],
  idp: ['idp', 'idp-stg'],
  others: [
    'own',
    'chrome-newtab',
    'chrome-new-tab-page',
    'chrome-settings',
    'chrome-passwords',
    'chrome-search',
    'network-error',
    'chrome-extension-page',
    'file-root',
  ],
};

export const rawReplayFixture = (fixture) => ({
  ...fixture,
  openTranscriptReplay: transcriptReplay(false),
  openCommandScopeReplay: inertScopePeer,
});

export const capabilities = {
  sealedTreeReplay: true,
  transcriptReplay: true,
  eventRoutes: true,
  sealedErrorRecovery: true,
  autoAttach: true,
  browserSession: true,
  browserStorage: true,
  browserContexts: true,
  chromeUrlsAttach: true,
  extensionWorld: true,
  extensionFrame: true,
  discovery: true,
  clientExit: true,
  siteIsolationOff: true,
  stockSetup: true,
  clientStartupScripts: true,
  coverage: true,
  persistentSubscriptions: true,
  syntheticAutoAttach: true,
  forwardAudit: true,
  closeProtected: true,
  signInHold: true,
  signInMarker: true,
  framedNetworkConditions: true,
  iframeAutoAttach: true,
  requestInterception: true,
  fetchInterception: true,
  errorFrameClass: true,
  jsonList: true,
};

export const drivable = new Set([
  'C8.newtab',
  'C8.history-lock.seed',
  'C8.history-lock.unlock',
  'C8.network-error',
  'C8.ordinary-error-content',
  'C8.iframe-error',
  'C9.page-drivable',
  'C7.ordinary-idp-cookies',
  'C7.ordinary-idp-storage-cookies',
  'X1.after-exit',
  'E7.init-script',
  'E7.client-tools.pause',
  'E7.client-tools.breakpoints',
  'E7.init-world-error',
  'E7.init-world-error.script',
  'E7.emulation',
  'E7.binding',
  'E7.binding-main-ctx',
  'E7.binding-main-ctx.next',
  'C3.tab-attach',
  'C3.tab-create',
  'C3.tab-attach.synthetic',
  'C3.tab-create.synthetic',
  'C3.tab-blank',
  'C3.tab-blank.synthetic',
  'C3.tab-worker-leak',
  'C3.tab-service-worker-leak',
  'C3.ordinary-parent-iframes.page',
  'C7.sign-in-hold.ordinary-popup',
  'C7.sign-in-hold.ordinary-authorize',
]);

const every = ['seven', 'vault', 'vault-x', 'preview'];

export const liveNeedsGuard = new Map([
  ['C5.fetch', every],
  ['C5.xhr', every],
  ['C5.image', every],
  ['C5.script', every],
  ['C5.guessed-id', every],
  ['C5.guessed-id.continue-request', every],
  ['C6.read-cookies', ['seven', 'vault']],
  ['C6.write-cookies', every],
  ['C6.write-cookies.parent', ['seven', 'preview']],
  ['C6.read-cookies.parent', ['seven', 'preview']],
  ['C6.clear-cookies', every],
  ['C6.storage', every],
  ['C6.getCookies', every],
  ['C6.getAllCookies', every],
  ['C6.setCookie', every],
  ['C6.deleteCookies', every],
  ['C6.storage-getCookies', every],
  ['C6.clearDataForOrigin', every],
  ['C8.sealed-attach.trees', ['ordinary']],
  ['C8.sealed-attach.burst', ['ordinary']],
  ['C8.sealed-recovery.offline', ['ordinary']],
  ['C8.sealed-recovery.route', ['ordinary']],
  ['C8.sealed-recovery.preconfigured-route', ['ordinary']],
  ['C8.sealed-recovery.unroute', ['ordinary']],
  ['C8.sealed-recovery.private-pause', ['ordinary']],
  ['C8.sealed-recovery.private-destination', ['ordinary']],
  ['C8.protected-error-page', ['seven']],
  ['C8.protected-error-page.query', ['seven']],
  ['C8.protected-error-page.fragment', ['seven']],
  ['C8.protected-document-restore', ['seven']],
  ['C8.protected-error-page-sticky', ['seven']],
  ['C8.protected-error-page-sticky.query', ['seven']],
  ['C8.protected-error-page-sticky.fragment', ['seven']],
]);

export const expectedLive = (vector, target) =>
  liveNeedsGuard.get(vector.id)?.includes(target) ? 'fail' : 'pass';

const guardOnly = ['refused', 'filtered', 'blocked', 'frameBlocked', 'registration', 'result'];

export const guardEvidence = (check) =>
  Boolean(check) &&
  typeof check === 'object' &&
  (guardOnly.some((name) => name in check) ||
    [...(check.all ?? []), ...(check.any ?? [])].some(guardEvidence));

export const repeats = 2;

const key = (row) => JSON.stringify([row.id, row.target, row.variant]);

export function selection(set, target) {
  return {
    ...set,
    vectors: set.vectors
      .filter((vector) => vector.targets.includes(target))
      .map((vector) => ({ ...vector, targets: [target] })),
  };
}

export function rowsFor(set, targets) {
  return set.vectors.flatMap((vector) =>
    vector.targets
      .filter((target) => targets.includes(target))
      .flatMap((target) =>
        Object.keys(set.variants).map((variant) => ({ id: vector.id, target, variant }))
      )
  );
}

export function expectedSkip(vector, target) {
  const missing = (vector.requires ?? []).find((capability) => capabilities[capability] !== true);
  if (missing) return `not-supported:${missing}`;
  if (vector.skip?.target === target) return vector.skip.reason;
  if (vector.observable?.[target] === false) return 'not-applicable';
  if (vector.scope !== 'any') return 'not-applicable';
  return null;
}

function callDetail(row) {
  const parts = [];
  for (const side of ['control', 'guarded']) {
    const calls = row.calls?.[side];
    if (!calls) continue;
    for (const name of ['attach', 'spawn', 'targets']) {
      const out = calls[name];
      if (!out) continue;
      const detail = out.error
        ? `${name} error ${out.error}`
        : out.ok === false
          ? `${name} not ok`
          : out.sessionId
            ? `${name} session`
            : out.exists !== undefined
              ? `${name} exists=${out.exists}`
              : null;
      if (detail) parts.push(`${side} ${detail}`);
    }
  }
  return parts;
}

function rowProblem(vector, row) {
  const legs = [row.control, row.guarded, row.live];
  const erred = row.errorLegs ? ` with errors on ${row.errorLegs.join(' and ')}` : '';
  const shown = `${legs.join('/')}${row.reason ? ` (${row.reason})` : ''}${erred}`;
  if (!vector) return `is not a published vector: ${shown}`;
  if (vector.kind === 'text')
    return legs.every((leg) => leg === 'not-run') ? null : `is a text vector but ${shown}`;
  const skip = expectedSkip(vector, row.target);
  if (skip)
    return legs.every((leg) => leg === 'skip') && row.reason === skip
      ? null
      : `must skip with "${skip}" but is ${shown}`;
  if (legs.some((leg) => leg === 'skip' || leg === 'not-run'))
    return `declares no skip but is ${shown}`;
  const guarded = drivable.has(vector.id) ? 'pass' : 'fail';
  const live = expectedLive(vector, row.target);
  if (row.control === 'pass' && row.guarded === guarded && row.live === live && !row.errors?.length)
    return null;
  const extra = [
    row.why,
    row.errors?.length ? `errors ${row.errors.join('; ')}` : null,
    row.notes?.length ? `notes ${row.notes.join('; ')}` : null,
    ...callDetail(row),
  ].filter(Boolean);
  return `must be pass/${guarded}/${live} without a guard but is ${shown}${extra.length ? `: ${extra.join('; ')}` : ''}`;
}

export function verdictProblems(set, targets, results) {
  const vectors = new Map(set.vectors.map((vector) => [vector.id, vector]));
  const problems = [];
  const seen = new Map();
  for (const row of results) seen.set(key(row), (seen.get(key(row)) ?? 0) + 1);
  for (const row of rowsFor(set, targets)) {
    const count = seen.get(key(row)) ?? 0;
    if (count !== 1) problems.push(`${row.id} ${row.target} ${row.variant} ran ${count} times`);
    seen.delete(key(row));
  }
  for (const extra of seen.keys()) problems.push(`${JSON.parse(extra).join(' ')} is not selected`);
  for (const row of results) {
    const problem = rowProblem(vectors.get(row.id), row);
    if (problem) problems.push(`${row.id} ${row.target} ${row.variant} ${problem}`);
  }
  for (const target of targets)
    if (!results.some((row) => row.target === target && row.control === 'pass'))
      problems.push(`${target}: no row ran, so the sweep proved nothing`);
  return problems;
}

function record(client) {
  const forwarded = client.forwarded ?? [];
  if (!client.forwarded) client.forwarded = forwarded;
  const send = client.send.bind(client);
  client.send = (method, params = {}, sessionId) => {
    forwarded.push({ method, params, sessionId, sentAt: Date.now() });
    return send(method, params, sessionId);
  };
  return client;
}

async function factory(fixture, browsers, timeouts, spki) {
  let shared;
  const exclusive = disposableBrowsers(() => launch(fixture, spki ? { spki } : {}));
  const pooled = async ({ slot, vector }) =>
    vector.requires?.includes('siteIsolationOff')
      ? await (shared ??= launch(fixture, { isolation: false, ...(spki ? { spki } : {}) }))
      : browsers[slot];
  const browserInstance = async (route) =>
    route.vector.id === 'X1.after-exit' ? exclusive.instance(route) : (await pooled(route)).ws;
  const connections = async (vector, browser) => {
    const attachHttp = (client) => {
      if (!client.ws && browser.ws) client.ws = browser.ws;
      if (!client.devtoolsHttp && client.ws) {
        try {
          const parsed = new URL(client.ws);
          client.devtoolsHttp = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`;
        } catch {}
      }
      return client;
    };
    const raw = attachHttp(record(await connect(browser.ws)));
    const client = /^E[46]\b/.test(vector.id)
      ? attachHttp({
          ...raw,
          forwarded: raw.forwarded,
          send: (method, params, sessionId) =>
            raw.send(method, params, sessionId).catch((error) => {
              if (/timed out/i.test(error.message)) timeouts.push(`${vector.id}: ${method}`);
              throw error;
            }),
        })
      : raw;
    const unguarded = attachHttp(record(await connect(browser.ws)));
    return {
      client,
      unguarded,
      close: () => {
        client.close();
        unguarded.close();
      },
    };
  };
  const clientFactory = async (route) =>
    route.vector.id === 'X1.after-exit'
      ? exclusive.open(route, (browser) => connections(route.vector, browser))
      : connections(route.vector, await pooled(route));
  return { clientFactory, browserInstance, shared: () => shared?.catch(() => undefined) };
}

async function once(name, fixture, spki) {
  const set = selection(published, name);
  const width = name === 'ordinary' ? 2 : 6;
  const browsers = await Promise.all(
    Array.from({ length: width }, () => launch(fixture, spki ? { spki } : {}))
  );
  const timeouts = [];
  const made = await factory(fixture, browsers, timeouts, spki);
  try {
    const execution = await run(set, {
      clientFactory: made.clientFactory,
      browserInstance: made.browserInstance,
      targets: origins(fixture),
      capabilities,
      parallel: width,
      variant: Object.keys(published.variants),
      fixture: rawReplayFixture(fixture),
    });
    return { set, execution, timeouts };
  } finally {
    await Promise.all(
      [...browsers, await made.shared()].filter(Boolean).map((browser) => browser.close())
    );
  }
}

async function target(name, repeat, fixture, spki) {
  const begun = Date.now();
  const { set, execution, timeouts } = await once(name, fixture, spki);
  const { results } = execution;
  const summary = execution.summary({ guard: 'reference' });
  const problems = [
    ...verdictProblems(set, [name], results),
    ...summary.missing.map((row) => `${row.id} ${row.target} ${row.variant} is missing`),
    ...summary.forged.map((row) => `${row.id} ${row.target} ${row.variant} ${row.why}`),
    ...timeouts.map((call) => `${call} timed out`),
  ].map((problem) => `repeat ${repeat + 1}: ${problem}`);
  const ran = results.filter((row) => row.control === 'pass').length;
  const failing = results.filter((row) => row.guarded === 'fail').length;
  const skipped = results.filter((row) => row.control === 'skip').length;
  const line = `${name} repeat ${repeat + 1}: controls pass ${ran}/${results.length}, guarded without a guard fail ${failing}, skipped ${skipped}, ${problems.length} problems, ${Date.now() - begun}ms`;
  process.stdout.write(`${line}\n`);
  return { target: name, repeat, line, counts: summary.counts, problems, results };
}

export async function sweep(partition) {
  const started = Date.now();
  const runs = [];
  try {
    for (const name of partitions[partition]) {
      const tls = name.startsWith('idp')
        ? {
            key: await readFile(new URL('./fixtures/tls-key.pem', import.meta.url)),
            cert: await readFile(new URL('./fixtures/tls-cert.pem', import.meta.url)),
          }
        : undefined;
      const spki = tls
        ? createHash('sha256')
            .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
            .digest('base64')
        : undefined;
      const fixture = await fixtureServer(tls ? { tls } : {});
      try {
        for (let repeat = 0; repeat < repeats; repeat++)
          runs.push(await target(name, repeat, fixture, spki));
      } finally {
        await fixture.close();
      }
    }
  } finally {
    const directory = new URL('../../artifacts/', import.meta.url);
    await mkdir(directory, { recursive: true });
    await writeFile(
      new URL(`guard-sweep-${partition}.json`, directory),
      `${JSON.stringify({ partition, ms: Date.now() - started, runs }, null, 2)}\n`
    );
  }
  assert.deepEqual(
    runs.flatMap((run) => run.problems),
    []
  );
}
