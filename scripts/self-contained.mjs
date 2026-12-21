#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(readFileSync(join(root, 'catalog.json'), 'utf8'));

const exercises = {
  'protected.mjs': async ({ engine, loadEngine, protectedOrigins }) => {
    const asyncEngine = await loadEngine();
    for (const e of [engine(), asyncEngine]) {
      if (
        !e.foreignWorld('moz-extension://other') ||
        e.extensionFrame('moz-extension://other') ||
        e.urlClass('https://seven.sliccy.ai/').role !== 'seven' ||
        e.targetClass({ url: 'about:blank', contextOrigin: 'https://seven.sliccy.ai' }).role !==
          'seven' ||
        e.frameClass({ url: 'https://vault.sliccy.ai/doc' }).origin !== 'https://vault.sliccy.ai' ||
        e.refusal('url.invalid') !== catalog.refusals['url.invalid']
      )
        return false;
    }
    const p = protectedOrigins(catalog.protectedOrigins, ['http://127.0.0.1:5710']);
    const k = protectedOrigins({
      ...catalog.protectedOrigins,
      keptOrigins: ['https://seven.sliccy.ai'],
    });
    return (
      p.url('https://seven.sliccy.ai/') &&
      !p.url('https://example.com/') &&
      p.url('http://127.0.0.1:5710/') &&
      p.url('https://main--seven.sliccy.ai/') &&
      !p.url('https://get.sliccy.ai/') &&
      !p.url('https://sliccy.ai/') &&
      !p.url('https://a.b.sliccy.ai/') &&
      p.cookieDomain('.sliccy.ai') &&
      !p.cookieDomain('get.sliccy.ai') &&
      p.url('https://ntfy.sliccy.ai/') &&
      p.credentialHost('https://ntfy.sliccy.ai/') &&
      !p.credentialHost('http://ntfy.sliccy.ai/') &&
      !p.credentialHost('https://seven.sliccy.ai/') &&
      !p.kept('https://lease-pilot.sliccy.ai/') &&
      k.kept('https://seven.sliccy.ai/') &&
      !k.kept('https://main--seven.sliccy.ai/') &&
      k.keptTarget({ url: 'about:blank', contextOrigin: 'https://seven.sliccy.ai' }) &&
      !k.keptTarget({ url: 'about:blank' }) &&
      p.unparseable('http://exa%20mple.sliccy.ai/') &&
      !p.unparseable('https://example.com/') &&
      !p.target({
        url: 'https://seven.sliccy.ai/secret',
        documentURL: 'chrome-error://chromewebdata/',
        unreachableURL: 'https://seven.sliccy.ai/secret',
      }) &&
      !p.target({
        url: 'https://seven.sliccy.ai/secret',
        documentURL: 'chrome-error://chromewebdata/',
        unreachableURL: 'https://seven.sliccy.ai/secret',
        previous: true,
      })
    );
  },
  'seven.mjs': ({ isSevenLabel }) =>
    isSevenLabel(catalog.seven, 'seven') && !isSevenLabel(catalog.seven, 'vault'),
};

export async function check(path) {
  const name = basename(path);
  if (!vm.SourceTextModule)
    throw new Error('self-contained: run node with --experimental-vm-modules');
  const source = readFileSync(path, 'utf8');
  const problems = [];
  const fail = (message) => problems.push(`${name}: ${message}`);
  if (/^\s*import\b(?!\s*\()/m.test(source)) fail('has an import statement');
  if (/\bimport\s*\(/.test(source)) fail('has a dynamic import()');
  if (/\bimport\.meta\b/.test(source)) fail('uses import.meta');
  if (/^\s*export\b[^;]*\bfrom\s*['"]/m.test(source)) fail('has an export-from statement');
  const js = name === 'protected-js.mjs';
  const context = vm.createContext(name === 'seven.mjs' ? { URL: globalThis.URL } : {}, {
    codeGeneration: { strings: false, wasm: !js },
  });
  if (js) vm.runInContext('delete globalThis.WebAssembly', context);
  let module;
  try {
    module = new vm.SourceTextModule(source, { context, identifier: name });
  } catch (error) {
    fail(`does not compile as a module: ${error.message}`);
    return problems;
  }
  const requests = (module.moduleRequests ?? []).map((r) => r.specifier);
  if (requests.length > 0) fail(`imports ${requests.join(', ')}`);
  try {
    await module.link((specifier) => {
      throw new Error(`no linker resolution allowed (${specifier})`);
    });
    await module.evaluate();
  } catch (error) {
    fail(`does not load in isolation: ${error.message}`);
    return problems;
  }
  const exercise = exercises[js ? 'protected.mjs' : name];
  try {
    if (exercise && !(await exercise(module.namespace))) fail('gives wrong answers in isolation');
  } catch (error) {
    fail(`fails in isolation: ${error.message}`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  const problems = (await Promise.all(files.map((f) => check(resolve(f))))).flat();
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(`self-contained: PASS ${files.map((f) => basename(f)).join(', ')}\n`);
}
