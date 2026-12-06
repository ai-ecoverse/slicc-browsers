import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';

const [endpoint, url, which, title] = process.argv.slice(2);
assert.equal(new URL(endpoint).hostname, '127.0.0.1');
assert.equal(new URL(url).hostname, 'localhost');
const rows = () =>
  readFileSync(process.env.STOCK_TRACE, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const admits = (method, level) =>
  rows()
    .filter((r) => r.method === method && r.level === level && r.action === 'allow')
    .map((r) => r.params);
const browserCalls = (method) => admits('Browser.' + method, 'browser');
const query = (page, name) =>
  page.evaluate(async (name) => (await navigator.permissions.query({ name })).state, name);
const origin = new URL(url).origin;

async function permissions(context, page, pptr) {
  const original = await query(page, 'geolocation');
  assert.notEqual(original, 'granted');
  const grant = pptr
    ? () => context.overridePermissions(origin, ['geolocation'])
    : () => context.grantPermissions(['geolocation'], { origin });
  const reset = pptr ? () => context.clearPermissionOverrides() : () => context.clearPermissions();
  await grant();
  assert.equal(await query(page, 'geolocation'), 'granted');
  assert.ok(
    browserCalls('grantPermissions').some((p) => p.browserContextId && p.origin === origin)
  );
  if (pptr) {
    await context.setPermission(origin, { permission: { name: 'geolocation' }, state: 'denied' });
    assert.equal(await query(page, 'geolocation'), 'denied');
    assert.ok(
      browserCalls('setPermission').some((p) => p.browserContextId && p.setting === 'denied')
    );
  }
  await reset();
  assert.equal(await query(page, 'geolocation'), original);
  assert.ok(browserCalls('resetPermissions').some((p) => p.browserContextId));
}

async function download(page) {
  const slow = which === 'cancel-download',
    deny = which === 'deny-downloads';
  const settings = browserCalls('setDownloadBehavior');
  const setting = settings.findLast(
    (p) =>
      p.behavior === (deny ? 'deny' : 'allowAndName') &&
      p.eventsEnabled === true &&
      (which === 'default-connect'
        ? p.browserContextId === undefined
        : typeof p.browserContextId === 'string')
  );
  assert.ok(setting, 'expected browser-route setup');
  assert.ok(isAbsolute(setting.downloadPath));
  const dir = relative(tmpdir(), setting.downloadPath);
  assert.ok(dir && !dir.startsWith('..') && !isAbsolute(dir));
  if (slow) await page.goto(new URL('/download', url).href);
  else
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.id = 'dl';
      link.download = 'contract.txt';
      link.href = URL.createObjectURL(new Blob(['stock fixture bytes']));
      link.textContent = 'fixture';
      document.body.append(link);
    });
  const [item] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.click('#dl'),
  ]);
  if (slow) {
    await item.cancel();
    assert.equal(await item.failure(), 'canceled');
  } else if (!deny) {
    const stream = await item.createReadStream();
    let body = '';
    for await (const chunk of stream) body += chunk.toString();
    assert.equal(body, 'stock fixture bytes');
    assert.equal(await item.failure(), null);
  }
  const guid = rows().find((r) => r.event === 'Browser.downloadWillBegin')?.guid;
  assert.match(guid ?? '', /^[a-f\d-]{36}$/i);
  const terminal = slow || deny ? 'canceled' : 'completed';
  const deadline = Date.now() + 10000;
  while (
    !rows().some(
      (r) => r.guid === guid && r.event === 'Browser.downloadProgress' && r.state === terminal
    )
  ) {
    assert.ok(Date.now() < deadline, 'missing ' + terminal + ' on the client event path');
    await delay(25);
  }
  if (slow)
    assert.ok(
      browserCalls('cancelDownload').some(
        (p) => p.guid === guid && p.browserContextId === setting.browserContextId
      )
    );
  if (deny) assert.equal(existsSync(join(setting.downloadPath, guid)), false);
}

if (which === 'named-browser-session') {
  const { namedSession } = await import('./named.mjs');
  const observed = await namedSession(endpoint, rows, process.env.STOCK_NAMED_EXPECT);
  writeFileSync(process.env.STOCK_NAMED_RESULT, JSON.stringify(observed), {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(which + ' ok');
  process.exit(0);
}

async function cookieContext(browser, pptr) {
  const shared = pptr ? browser.defaultBrowserContext() : browser.contexts()[0];
  const name = 'stock-context-contract';
  const write = (context, value) =>
    pptr
      ? context.setCookie({ name, value, domain: new URL(url).hostname, path: '/' })
      : context.addCookies([{ name, value, url }]);
  const values = (cookies) => cookies.filter((cookie) => cookie.name === name).map((c) => c.value);
  const read = async (context) => values(await (pptr ? context.cookies() : context.cookies(url)));
  await write(shared, 'shared');
  assert.deepEqual(await read(shared), ['shared']);
  const own = pptr ? await browser.createBrowserContext() : await browser.newContext();
  let state;
  try {
    assert.deepEqual(await read(own), []);
    await write(own, 'owned');
    assert.deepEqual(await read(own), ['owned']);
    assert.deepEqual(await read(shared), ['shared']);
    if (pptr) {
      await own.deleteMatchingCookies({ name });
    } else {
      const page = await own.newPage();
      await page.goto(url);
      assert.equal(await page.title(), title);
      await page.evaluate(() => localStorage.setItem('stock-state', 'ordinary'));
      state = await own.storageState();
      assert.deepEqual(values(state.cookies), ['owned']);
      assert.ok(
        state.origins.some(
          (o) =>
            o.origin === origin &&
            o.localStorage.some((v) => v.name === 'stock-state' && v.value === 'ordinary')
        )
      );
      assert.deepEqual(values((await shared.storageState()).cookies), ['shared']);
      await assert.rejects(shared.clearCookies(), /slicc: refused/);
      assert.deepEqual(await read(own), ['owned']);
      await own.clearCookies();
    }
    assert.deepEqual(await read(own), []);
    assert.deepEqual(await read(shared), ['shared']);
  } finally {
    await own.close();
  }
  if (pptr) {
    await shared.deleteMatchingCookies({ name });
    assert.deepEqual(await read(shared), []);
  } else {
    const restored = await browser.newContext({
      storageState: { cookies: state.cookies, origins: [] },
    });
    try {
      assert.deepEqual(await read(restored), ['owned']);
      assert.deepEqual(await read(shared), ['shared']);
    } finally {
      await restored.close();
    }
  }
}

async function pageControl(browser, pptr) {
  const context = pptr
    ? await browser.createBrowserContext()
    : which === 'default-connect'
      ? browser.contexts()[0]
      : await browser.newContext(
          which === 'page-geometry' ? {} : { acceptDownloads: which !== 'deny-downloads' }
        );
  const page = await context.newPage();
  await page.goto(url);
  assert.equal(await page.title(), title);
  if (which.endsWith('permissions')) await permissions(context, page, pptr);
  else if (which === 'page-geometry') {
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [1280, 720]);
    const initial = rows().length;
    await page.setViewportSize({ width: 901, height: 667 });
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [901, 667]);
    const trace = rows();
    const resize = trace
      .slice(initial)
      .findLast(
        (r) =>
          r.method === 'Browser.setWindowBounds' &&
          r.level === 'page' &&
          r.action === 'allow' &&
          r.issuedPage
      );
    assert.ok(
      resize?.session && resize.params.bounds.width >= 901 && resize.params.bounds.height >= 667
    );
    assert.deepEqual(Object.keys(resize.params.bounds).sort(), ['height', 'width']);
    const lookup = trace.find(
      (r) =>
        r.reply === 'Browser.getWindowForTarget' &&
        r.windowId === resize.params.windowId &&
        r.session === resize.session &&
        r.issuedPage === resize.issuedPage &&
        r.query &&
        trace.indexOf(r) < trace.indexOf(resize)
    );
    assert.ok(
      lookup &&
        trace.some(
          (r) =>
            r.method === lookup.reply &&
            r.level === 'page' &&
            r.session === lookup.session &&
            r.id === lookup.id &&
            r.query === lookup.query &&
            r.issuedPage === lookup.issuedPage &&
            trace.indexOf(r) < trace.indexOf(lookup) &&
            r.action === 'allow'
        )
    );
    await page.waitForFunction(
      ({ width, height }) => outerWidth === width && outerHeight === height,
      resize.params.bounds,
      { timeout: 5000 }
    );
  } else await download(page);
  await page.close();
  if (which !== 'default-connect') await context.close();
}

const pptr = which === 'puppeteer-permissions' || which === 'puppeteer-context-cookies';
const browser = pptr
  ? await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null })
  : await chromium.connectOverCDP(endpoint);
try {
  if (which.endsWith('-context-cookies')) await cookieContext(browser, pptr);
  else await pageControl(browser, pptr);
} finally {
  if (pptr) await browser.disconnect();
  else await browser.close();
}
console.log(which + ' ok');
